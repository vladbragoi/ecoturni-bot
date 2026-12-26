/**
 * Main Bot Orchestrator — Channel-agnostic event handling, strict AI activation gating,
 * and Cron scheduled jobs (daily reminders, staggered census DMs, auto-cycle extension).
 */

import {
  formatItalianDate,
  generateDeterministicShifts,
  getLocalDateTime,
  getNextMonday,
} from "../calendar/engine.js";
import type { CondoRepository } from "../db/repository.js";
import type { LLMClient } from "../llm/router.js";
import type {
  ChannelAdapter,
  ChannelWebhookEvent,
  IncomingMessageEvent,
  MediaAttachment,
} from "../types/channel.js";
import type { CondoGroup } from "../types/domain.js";
import { CensusService } from "./census.js";
import { OnboardingService } from "./onboarding.js";
import { SwapService } from "./swaps.js";

export interface OrchestratorConfig {
  defaultTimezone: string;
  defaultReminderTime: string;
  publicBaseUrl: string;
  censusDmsPerTick: number;
}

const SCHEDULE_WEEKDAY_RE =
  /\b(luned[iì]|marted[iì]|mercoled[iì]|gioved[iì]|venerd[iì]|sabat[oi]|domenic[ae])\b/i;
const SCHEDULE_BIN_RE =
  /\b(umido|organico|plastica|carta|cartone|vetro|metalli|lattine|indifferenziat[ao]|secco|residuo|multimateriale|bidon[ei]|raccolta|calendario)\b/i;
const WASTE_QUESTION_RE =
  /\b(dove\s+(si\s+|posso\s+|lo\s+|la\s+|li\s+|le\s+)?(butt|gett|mett)|dove\s+va\b|che\s+bidone|quale\s+bidone|come\s+(si\s+)?(smalt|differenzi)|cos['’]?è\b)/i;
const REGULATION_KEYWORD_RE =
  /\b(regolamento|dizionario|guida\s+(alla\s+)?differenziata|dove\s+lo\s+butto|regole\s+(di\s+)?conferimento)\b/i;
const REGULATION_FULL_REQUEST_RE =
  /\b(tutto\s+il|complet[oa]|integrale|estes[oa]|per\s+intero|leggi\s+tutto)\b.*\b(regolamento|regole|differenziata|dizionario)\b|\b(regolamento|regole|differenziata|dizionario)\b.*\b(tutto|complet[oa]|integrale|estes[oa]|per\s+intero)\b/i;
const REGULATION_SUMMARY_REQUEST_RE =
  /\b(riassum\w*|sintes[ii]|sintetic\w*|breve|in\s+breve|schema|leggi|mostra|elenca|scrivi|dammi|ved(?:ere|iamo)|qual\s*[eè])\b.*\b(regolamento|regole\s+(?:dei\s+|di\s+)?(?:rifiuti|conferimento|differenziata)|dizionario)\b|\b(regolamento|regole\s+(?:dei\s+|di\s+)?(?:rifiuti|conferimento|differenziata)|dizionario)\b.*\b(riassum\w*|sintes[ii]|sintetic\w*|breve|in\s+breve|schema)\b|^(?:il\s+)?regolamento\s*\??$/i;

function shouldExtractScheduleDirectly(
  group: CondoGroup,
  event: IncomingMessageEvent,
  trimmed: string
): boolean {
  if (event.media?.kind === "document") {
    return !REGULATION_KEYWORD_RE.test(trimmed);
  }
  if (group.onboardingState !== "awaiting_schedule") return false;
  if (event.media?.kind === "image") {
    return !WASTE_QUESTION_RE.test(trimmed) && !REGULATION_KEYWORD_RE.test(trimmed);
  }
  return (
    !WASTE_QUESTION_RE.test(trimmed) &&
    !REGULATION_KEYWORD_RE.test(trimmed) &&
    SCHEDULE_WEEKDAY_RE.test(trimmed) &&
    SCHEDULE_BIN_RE.test(trimmed)
  );
}

export class BotOrchestrator {
  readonly census: CensusService;
  readonly onboarding: OnboardingService;
  readonly swaps: SwapService;

  constructor(
    private readonly repo: CondoRepository,
    private readonly llm: LLMClient,
    private readonly cfg: OrchestratorConfig
  ) {
    this.census = new CensusService(repo, llm);
    this.onboarding = new OnboardingService(repo, llm);
    this.swaps = new SwapService(repo);
  }

  async handleEvent(
    event: ChannelWebhookEvent,
    adapter: ChannelAdapter,
    now: Date = new Date()
  ): Promise<void> {
    if (event.type === "chat_migrated") {
      await this.repo.migrateGroupChatId(
        event.channel,
        event.oldChatId,
        event.newChatId
      );
      return;
    }

    if (event.type === "group_joined") {
      const { group, created } = await this.repo.findOrCreateGroup({
        channel: event.channel,
        externalChatId: event.chatId,
        name: event.chatName,
        timezone: this.cfg.defaultTimezone,
        reminderTime: this.cfg.defaultReminderTime,
      });
      if (!created) {
        return;
      }
      await this.census.startGroupCensus({
        group,
        adapter,
        initialParticipants: event.participants,
      });
      return;
    }

    if (!event.isGroup) {
      await this.handleDirectMessage(event, adapter, now);
      return;
    }

    await this.handleGroupMessage(event, adapter, now);
  }

  /**
   * Private 1-on-1 DM handler (census replies, swap confirmations, personal queries).
   */
  private async handleDirectMessage(
    event: IncomingMessageEvent,
    adapter: ChannelAdapter,
    now: Date
  ): Promise<void> {
    const memberships = await this.repo.findMembersByExternalUserAcrossGroups(
      event.senderId
    );
    if (memberships.length === 0) {
      await adapter.sendDirectMessage(
        event.senderId,
        "👋 Ciao! Per iniziare, aggiungimi al gruppo del tuo condominio e scrivi */inizia* (oppure citami nel gruppo)."
      );
      return;
    }

    // Prioritize membership awaiting census confirmation
    const target = memberships[0]!;
    const { member, group } = target;

    if (
      member.censusStatus === "pending" ||
      member.censusStatus === "dm_sent" ||
      group.onboardingState === "census_in_progress"
    ) {
      const { replyText, censusCompleted } = await this.census.handleCensusReply({
        group,
        member,
        text: event.text,
        mentionedUserIds: event.mentionedUserIds,
        media: event.media,
      });
      await adapter.sendDirectMessage(event.senderId, replyText);

      if (censusCompleted) {
        const summary = await this.census.getCensusSummary(group.id);
        await adapter.sendMessage({
          chatId: group.externalChatId,
          text:
            `🎉 *Censimento completato per ${group.name}!*\n` +
            `🏠 Nuclei attivi (${summary.activeHouseholds.length}): ${summary.activeHouseholds.map((h) => h.label).join(", ")}\n\n` +
            `📅 Ora invia qui la *foto o il PDF del calendario comunale* (o scrivi giorni e bidoni) citandomi!`,
        });
      }
      return;
    }

    // Handle schedule confirmation or municipal calendar upload sent directly in DM
    const trimmedDm = event.text.trim();
    if (
      group.onboardingState === "awaiting_schedule_confirm" &&
      /^(?:\/confermo|confermo|si confermo|ok confermo)$/i.test(trimmedDm)
    ) {
      const confirmReply = await this.onboarding.confirmAndGenerateCalendar({
        group,
        publicBaseUrl: this.cfg.publicBaseUrl,
        now,
      });
      await adapter.sendDirectMessage(event.senderId, confirmReply);
      await adapter.sendMessage({
        chatId: group.externalChatId,
        text: confirmReply,
      });
      return;
    }
    const dmFirstWs = trimmedDm.search(/\s/);
    const dmCmdToken = dmFirstWs === -1 ? trimmedDm : trimmedDm.slice(0, dmFirstWs);
    const dmCmd = dmCmdToken.toLowerCase().split("@")[0] ?? "";
    const dmRest = dmFirstWs === -1 ? "" : trimmedDm.slice(dmFirstWs).trim();
    if (dmCmd === "/comune") {
      await adapter.sendDirectMessage(
        event.senderId,
        await this.handleUpdateMunicipality(group, dmRest)
      );
      return;
    }
    if (dmCmd === "/regolamento") {
      await adapter.sendDirectMessage(
        event.senderId,
        await this.handleUpdateWasteRegulation(group, dmRest, event.media)
      );
      return;
    }
    if (
      (event.media?.kind === "document" || event.media?.kind === "image") &&
      REGULATION_KEYWORD_RE.test(trimmedDm)
    ) {
      await adapter.sendDirectMessage(
        event.senderId,
        await this.handleUpdateWasteRegulation(group, trimmedDm, event.media)
      );
      return;
    }
    if (shouldExtractScheduleDirectly(group, event, trimmedDm)) {
      const preview = await this.onboarding.extractAndStageMunicipalSchedule({
        group,
        text: trimmedDm,
        media: event.media,
        now,
      });
      await adapter.sendDirectMessage(event.senderId, preview);
      return;
    }

    // Active member messaging in DM: handle swaps, personal shifts, or waste queries
    const reply = await this.dispatchActiveIntent(group, event, now);
    if (reply) {
      await adapter.sendDirectMessage(event.senderId, reply);
    }
  }

  /**
   * Group message handler with strict activation gating:
   * NEVER processes normal group chatter unless explicitly addressed via @mention, reply, or `/command`
   * (or when uploading the requested calendar PDF / confirming it during onboarding).
   */
  private async handleGroupMessage(
    event: IncomingMessageEvent,
    adapter: ChannelAdapter,
    now: Date
  ): Promise<void> {
    const trimmed = event.text.trim();
    const isCommand = trimmed.startsWith("/");

    if (!isCommand && !event.isMentioningBot && !event.isReplyToBot) {
      const existing = await this.repo.getGroupByExternalChat(
        event.channel,
        event.chatId
      );
      const isExpectedScheduleUpload =
        existing?.onboardingState === "awaiting_schedule" &&
        (event.media?.kind === "document" ||
          (event.media?.kind === "image" &&
            /calendario|raccolta|comune|volantino|bidon/i.test(trimmed)));
      const isExpectedScheduleConfirm =
        existing?.onboardingState === "awaiting_schedule_confirm" &&
        /^(confermo|si confermo|ok confermo)$/i.test(trimmed);
      if (!isExpectedScheduleUpload && !isExpectedScheduleConfirm) {
        return;
      }
    }

    const { group } = await this.repo.findOrCreateGroup({
      channel: event.channel,
      externalChatId: event.chatId,
      name: event.chatName ?? "Condominio",
      timezone: this.cfg.defaultTimezone,
      reminderTime: this.cfg.defaultReminderTime,
    });

    // Ensure sender exists in members table
    await this.repo.upsertParticipants(group.id, [
      {
        externalUserId: event.senderId,
        displayName: event.senderName,
        phoneOrHandle: event.senderHandle,
      },
    ]);

    const reply = await this.routeGroupCommandOrAi(group, event, adapter, now);
    if (reply) {
      await adapter.sendMessage({
        chatId: group.externalChatId,
        text: reply,
        replyToEventId: event.eventId,
      });
    }
  }

  private async routeGroupCommandOrAi(
    group: CondoGroup,
    event: IncomingMessageEvent,
    adapter: ChannelAdapter,
    now: Date
  ): Promise<string | null> {
    const trimmed = event.text.trim();
    const firstWs = trimmed.search(/\s/);
    const cmdToken = firstWs === -1 ? trimmed : trimmed.slice(0, firstWs);
    const cmd = cmdToken.toLowerCase().split("@")[0] ?? "";
    const restText = firstWs === -1 ? "" : trimmed.slice(firstWs).trim();

    // --- EXPLICIT DETERMINISTIC COMMANDS ---
    if (cmd === "/inizia" || cmd === "/start") {
      await this.census.startGroupCensus({ group, adapter });
      return null;
    }

    if (cmd === "/censimento" || cmd === "/nuclei") {
      return this.formatCensusStatus(group);
    }

    if (cmd === "/confermo" || /^(confermo|si confermo|ok confermo)$/i.test(trimmed)) {
      return this.onboarding.confirmAndGenerateCalendar({
        group,
        publicBaseUrl: this.cfg.publicBaseUrl,
        now,
      });
    }

    if (cmd === "/oggi") {
      return this.formatTodayShifts(group, now);
    }

    if (cmd === "/prossimi") {
      return this.formatUpcomingShifts(group, now);
    }

    if (cmd === "/calendario") {
      return this.formatCalendarLinks(group);
    }

    if (cmd === "/dove") {
      if (!this.llm.isConfigured) {
        return "⚠️ Funzione AI `/dove` non attiva: configura `GEMINI_API_KEY` o `OPENROUTER_API_KEY`.";
      }
      return this.llm.classifyWasteItem({
        queryText: restText,
        municipality: group.municipality,
        wasteRulesText: group.wasteRulesText,
        media: event.media,
      });
    }

    if (cmd === "/scambio") {
      const member = await this.repo.getMemberByExternalUser(group.id, event.senderId);
      if (!member) return null;
      return this.swaps.proposeSwap({
        group,
        requester: member,
        targetHouseholdHint: restText || null,
        now,
      });
    }

    if (cmd === "/fatto") {
      return this.handleMarkDone(group, event.senderId, now);
    }

    if (cmd === "/comune") {
      return this.handleUpdateMunicipality(group, restText);
    }

    if (cmd === "/regolamento") {
      return this.handleUpdateWasteRegulation(group, restText, event.media);
    }

    if (cmd === "/aiuto" || cmd === "/help" || cmd === "/info") {
      return this.formatHelpText(group);
    }

    // --- CONTEXTUAL ONBOARDING & AI NATURAL LANGUAGE ---
    if (shouldExtractScheduleDirectly(group, event, trimmed)) {
      return this.onboarding.extractAndStageMunicipalSchedule({
        group,
        text: trimmed,
        media: event.media,
        now,
      });
    }

    if (
      (event.media?.kind === "document" || event.media?.kind === "image") &&
      REGULATION_KEYWORD_RE.test(trimmed)
    ) {
      return this.handleUpdateWasteRegulation(group, trimmed, event.media);
    }

    if (group.onboardingState === "census_in_progress") {
      // Check if someone is already uploading the municipal calendar during census
      if (
        event.media?.kind === "image" &&
        /calendario|raccolta|comune|volantino|bidon/i.test(trimmed)
      ) {
        return this.onboarding.extractAndStageMunicipalSchedule({
          group,
          text: trimmed,
          media: event.media,
          now,
        });
      }

      const member = await this.repo.getMemberByExternalUser(group.id, event.senderId);
      if (member) {
        const { replyText } = await this.census.handleCensusReply({
          group,
          member,
          text: trimmed,
          mentionedUserIds: event.mentionedUserIds,
          media: event.media,
        });
        return replyText;
      }
    }

    return this.dispatchActiveIntent(group, event, now);
  }

  private async dispatchActiveIntent(
    group: CondoGroup,
    event: IncomingMessageEvent,
    now: Date
  ): Promise<string> {
    const trimmed = event.text.trim();
    const member = await this.repo.getMemberByExternalUser(group.id, event.senderId);

    // Deterministic fast-paths for swap acceptance/rejection
    if (member?.householdId) {
      const pendingSwap = await this.repo.findPendingSwapForTarget(
        group.id,
        member.householdId
      );
      if (pendingSwap) {
        if (/^(accetto|ok accetto|va bene|si|sì|confermo scambio)$/i.test(trimmed)) {
          return this.swaps.resolveSwap({ group, responder: member, accept: true });
        }
        if (/^(rifiuto|no|non posso|rifiuto scambio)$/i.test(trimmed)) {
          return this.swaps.resolveSwap({ group, responder: member, accept: false });
        }
      }
    }

    if (!event.media) {
      if (REGULATION_FULL_REQUEST_RE.test(trimmed)) {
        return this.formatFullWasteRegulation(group);
      }
      if (REGULATION_SUMMARY_REQUEST_RE.test(trimmed)) {
        return this.handleSummarizeWasteRegulation(group);
      }
    }

    if (!this.llm.isConfigured) {
      return this.formatHelpText(group);
    }

    const isDirectImageWasteQuery =
      event.media?.kind === "image" &&
      (!trimmed || /^(?:e\s+)?(?:quest[oaie]|dove)\s*\??$/i.test(trimmed));
    if (WASTE_QUESTION_RE.test(trimmed) || isDirectImageWasteQuery) {
      return this.llm.classifyWasteItem({
        queryText: trimmed,
        municipality: group.municipality,
        wasteRulesText: group.wasteRulesText,
        media: event.media,
      });
    }

    const hasPendingSwap = member?.householdId
      ? Boolean(await this.repo.findPendingSwapForTarget(group.id, member.householdId))
      : false;

    const intent = await this.llm.parseUserIntent({
      messageText: trimmed,
      hasMedia: Boolean(event.media),
      mediaKind: event.media?.kind,
      hasPendingSwapForUser: hasPendingSwap,
    });

    switch (intent.intent) {
      case "today_shift":
        return this.formatTodayShifts(group, now);
      case "my_next_shift":
        return this.formatPersonalNextShift(group, event.senderId, now);
      case "upcoming_shifts":
        return this.formatUpcomingShifts(group, now);
      case "show_calendar_link":
        return this.formatCalendarLinks(group);
      case "mark_done":
        return this.handleMarkDone(group, event.senderId, now);
      case "request_swap":
        if (!member) return "⚠️ Non sei ancora registrato nel censimento.";
        return this.swaps.proposeSwap({
          group,
          requester: member,
          targetHouseholdHint: intent.targetHouseholdHint,
          now,
        });
      case "accept_swap":
        if (!member) return "ℹ️ Nessuno scambio in attesa.";
        return this.swaps.resolveSwap({ group, responder: member, accept: true });
      case "reject_swap":
        if (!member) return "ℹ️ Nessuno scambio in attesa.";
        return this.swaps.resolveSwap({ group, responder: member, accept: false });
      case "waste_question":
        return this.llm.classifyWasteItem({
          queryText: intent.wasteItemQuery ?? trimmed,
          municipality: group.municipality,
          wasteRulesText: group.wasteRulesText,
          media: event.media,
        });
      case "municipal_schedule":
        return this.onboarding.extractAndStageMunicipalSchedule({
          group,
          text: trimmed,
          media: event.media,
          now,
        });
      case "census_update":
        if (!member) return "⚠️ Non trovato nel censimento.";
        return (
          await this.census.handleCensusReply({
            group,
            member,
            text: trimmed,
            mentionedUserIds: event.mentionedUserIds,
            media: event.media,
          })
        ).replyText;
      case "help":
        return this.formatHelpText(group);
      default:
        return (
          intent.conversationalReply ??
          "👋 Ciao! Citami per chiedere i turni, scambiare una settimana, o mandami una foto per sapere dove buttare un rifiuto. Scrivi */aiuto* per tutti i comandi."
        );
    }
  }

  // --- DETERMINISTIC FORMATTING HELPERS ---

  private async formatTodayShifts(group: CondoGroup, now: Date): Promise<string> {
    const { isoDate } = getLocalDateTime(now, group.timezone);
    const shifts = await this.repo.getShiftsOnDate(group.id, isoDate);
    if (shifts.length === 0) {
      return `ℹ️ Nessuna esposizione prevista per oggi (${formatItalianDate(isoDate)}).`;
    }

    const lines = [`📅 *Turni di oggi (${formatItalianDate(isoDate)}):*`];
    for (const s of shifts) {
      const badge =
        s.status === "completed" ? "✅ " : s.status === "skipped" ? "🚫 " : "🗑️ ";
      const note = s.note ? ` _(${s.note})_` : "";
      lines.push(`• ${badge}*${s.binName}* — 🏠 ${s.householdLabel}${note}`);
    }
    return lines.join("\n");
  }

  private async formatPersonalNextShift(
    group: CondoGroup,
    externalUserId: string,
    now: Date
  ): Promise<string> {
    const member = await this.repo.getMemberByExternalUser(group.id, externalUserId);
    if (!member?.householdId) {
      return "ℹ️ Non risulti in un nucleo familiare attivo. Rispondi al censimento citandomi con *\"partecipo\"*!";
    }
    const { isoDate } = getLocalDateTime(now, group.timezone);
    const next = await this.repo.getNextShiftForHousehold(
      group.id,
      member.householdId,
      isoDate
    );
    if (!next) {
      return "ℹ️ Non risultano ancora turni futuri assegnati al tuo nucleo.";
    }
    return (
      `📅 *Prossimo turno per ${next.householdLabel}:*\n` +
      `• Data: *${formatItalianDate(next.shiftDate)}*\n` +
      `• Bidone: *${next.binName}*` +
      (next.note ? `\n• Nota: _${next.note}_` : "")
    );
  }

  private async formatUpcomingShifts(group: CondoGroup, now: Date): Promise<string> {
    const { isoDate } = getLocalDateTime(now, group.timezone);
    const shifts = await this.repo.listUpcomingShifts(group.id, isoDate, 10);
    if (shifts.length === 0) {
      return "ℹ️ Calendario non ancora generato. Invia la foto/PDF del calendario comunale citandomi!";
    }
    const lines = ["📆 *Prossimi turni:*"];
    for (const s of shifts) {
      const icon = s.status === "completed" ? "✅" : s.status === "skipped" ? "🚫" : "•";
      lines.push(
        `${icon} ${formatItalianDate(s.shiftDate).slice(0, 5)} — *${s.binName}*: ${s.householdLabel}`
      );
    }
    return lines.join("\n");
  }

  private async formatCensusStatus(group: CondoGroup): Promise<string> {
    const summary = await this.census.getCensusSummary(group.id);
    const householdList =
      summary.activeHouseholds.length > 0
        ? summary.activeHouseholds.map((h, i) => `${i + 1}. 🏠 *${h.label}*`).join("\n")
        : "_Nessun nucleo confermato ancora._";

    return (
      `📋 *Stato Censimento — ${group.name}*\n` +
      `• Confermati: *${summary.confirmed}* | Esentati: *${summary.exempt}* | In attesa: *${summary.pending}*\n\n` +
      `*Nuclei in rotazione (${summary.activeHouseholds.length}):*\n${householdList}`
    );
  }

  private formatCalendarLinks(group: CondoGroup): string {
    const base = this.cfg.publicBaseUrl.replace(/\/+$/, "");
    return (
      `📅 *Calendario Completo — ${group.name}*\n\n` +
      `🌐 Vista Web & Stampa PDF:\n${base}/c/${group.publicToken}\n\n` +
      `📲 Abbonamento Google / Apple Calendar (.ics):\n${base}/c/${group.publicToken}.ics`
    );
  }

  private async handleMarkDone(
    group: CondoGroup,
    externalUserId: string,
    now: Date
  ): Promise<string> {
    const member = await this.repo.getMemberByExternalUser(group.id, externalUserId);
    if (!member?.householdId) {
      return "ℹ️ Non risulti associato a un nucleo attivo.";
    }
    const { isoDate } = getLocalDateTime(now, group.timezone);
    const updated = await this.repo.markHouseholdShiftsCompleted(
      group.id,
      member.householdId,
      isoDate
    );
    if (updated === 0) {
      return "ℹ️ Non ci sono turni in sospeso oggi per il tuo nucleo.";
    }
    return "✅ Ottimo lavoro! Ho segnato il turno di oggi come *completato*. Grazie!";
  }

  private async handleUpdateMunicipality(
    group: CondoGroup,
    rawName: string
  ): Promise<string> {
    const cleaned = rawName.trim();
    if (!cleaned) {
      return (
        `🏛️ Comune attuale: *${group.municipality ?? "Non specificato"}*\n` +
        `Per aggiornarlo scrivi: */comune Verona (AMIA)*`
      );
    }
    const municipality = cleaned.slice(0, 120);
    await this.repo.updateGroupOnboarding(group.id, { municipality });
    return `✅ Comune aggiornato a *${municipality}*!`;
  }

  private formatFullWasteRegulation(group: CondoGroup): string {
    if (!group.wasteRulesText) {
      return (
        "ℹ️ Nessun regolamento rifiuti caricato.\n" +
        "Invia */regolamento <testo>* oppure allega o rispondi a un PDF/foto della guida comunale scrivendo */regolamento*."
      );
    }
    const base = this.cfg.publicBaseUrl.replace(/\/+$/, "");
    const webUrl = `${base}/c/${group.publicToken}`;
    return (
      `📘 *Regolamento rifiuti completo (${group.municipality ?? "Non specificato"})*\n\n` +
      `${group.wasteRulesText}\n\n` +
      `📋 Per la scheda sintetica scrivi */regolamento*.\n` +
      `📄 Versione web/stampabile: ${webUrl}\n` +
      `Per aggiornarlo invia */regolamento aggiorna <testo>* oppure allega/cita un PDF o una foto con */regolamento*.`
    );
  }

  private async handleSummarizeWasteRegulation(group: CondoGroup): Promise<string> {
    if (!group.wasteRulesText) {
      return (
        "ℹ️ Nessun regolamento rifiuti caricato.\n" +
        "Invia */regolamento <testo>* oppure allega o rispondi a un PDF/foto della guida comunale scrivendo */regolamento*."
      );
    }

    let summary = group.wasteRulesSummary?.trim() ?? "";
    if (!summary && this.llm.isConfigured) {
      try {
        summary = (
          await this.llm.summarizeWasteRegulation({
            municipality: group.municipality,
            wasteRulesText: group.wasteRulesText,
          })
        ).trim();
        if (summary) {
          await this.repo.updateGroupOnboarding(group.id, {
            wasteRulesSummary: summary,
          });
        }
      } catch (err) {
        console.warn(
          JSON.stringify({
            message: "regulation_summary_llm_failed",
            error: err instanceof Error ? err.message : String(err),
          })
        );
      }
    }

    if (!summary) {
      const compactLines: string[] = [];
      let total = 0;
      for (const rawLine of group.wasteRulesText.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const snippet = line.length > 160 ? `${line.slice(0, 157)}...` : line;
        const nextLen = total + snippet.length + (compactLines.length > 0 ? 1 : 0);
        if (nextLen > 1400) break;
        compactLines.push(snippet);
        total = nextLen;
      }
      summary = compactLines.join("\n");
    }

    const base = this.cfg.publicBaseUrl.replace(/\/+$/, "");
    const webUrl = `${base}/c/${group.publicToken}`;
    return (
      `📋 *Regolamento rifiuti — Sintesi (${group.municipality ?? "Non specificato"})*\n\n` +
      `${summary}\n\n` +
      `📘 Per il testo completo scrivi */regolamento completo*\n` +
      `📄 Versione web/stampabile: ${webUrl}`
    );
  }

  private async handleUpdateWasteRegulation(
    group: CondoGroup,
    text: string,
    media?: MediaAttachment
  ): Promise<string> {
    const cleaned = text.trim();
    if (!media) {
      const modeToken = cleaned
        .replace(/@[a-z0-9_]+/gi, "")
        .replace(/\s+/g, " ")
        .trim();
      if (
        !modeToken ||
        (cleaned.length < 80 &&
          /^(?:sintesi|breve|riassunto|schema|sintetic[oa])(?:\s+.*)?$/i.test(modeToken))
      ) {
        return this.handleSummarizeWasteRegulation(group);
      }
      if (
        cleaned.length < 80 &&
        /^(?:tutto|complet[oa]|integrale|estes[oa]|full|leggi|mostra)(?:\s+.*)?$/i.test(
          modeToken
        )
      ) {
        return this.formatFullWasteRegulation(group);
      }
    }

    if (media) {
      if (!this.llm.isConfigured) {
        return "⚠️ Funzione AI non attiva: configura `GEMINI_API_KEY` o `OPENROUTER_API_KEY`.";
      }
      const parsed = await this.llm.extractWasteRegulation({
        messageText: cleaned,
        media,
      });
      const nextMunicipality = parsed.municipality ?? group.municipality;
      await this.repo.updateGroupOnboarding(group.id, {
        municipality: nextMunicipality,
        wasteRulesText: parsed.wasteRulesSummary,
      });
      return (
        `✅ *Regolamento rifiuti salvato!*\n` +
        `🏛️ Comune: *${nextMunicipality ?? "Non specificato"}*\n` +
        `📄 Lunghezza sintesi: *${parsed.wasteRulesSummary.length}* caratteri\n\n` +
        `Ora puoi chiedere dove buttare un rifiuto con */dove <oggetto>* o citandomi (il calendario turni non è stato modificato).`
      );
    }

    const explicitUpdate = cleaned.match(/^(?:aggiorna|imposta|carica|salva)\s+([\s\S]+)$/i);
    if (!explicitUpdate && group.wasteRulesText && cleaned.length < 80) {
      return (
        `ℹ️ Per evitare di sovrascrivere accidentalmente il regolamento salvato, non ho modificato nulla.\n\n` +
        `• */regolamento* — Mostra la sintesi\n` +
        `• */regolamento completo* — Mostra il testo completo\n` +
        `• */regolamento aggiorna <testo>* (oppure allega/cita un PDF) — Aggiorna il regolamento`
      );
    }

    const summary = (explicitUpdate ? explicitUpdate[1]!.trim() : cleaned).slice(0, 6000);
    await this.repo.updateGroupOnboarding(group.id, {
      wasteRulesText: summary,
    });
    return (
      `✅ *Regolamento rifiuti aggiornato!* (${summary.length} caratteri salvati)\n` +
      `Ora userò queste regole per rispondere alle domande su */dove* e in chat.`
    );
  }

  private formatHelpText(group: CondoGroup): string {
    return (
      `♻️ *EcoTurni AI — Assistente Condominiale*\n` +
      (group.municipality ? `🏛️ Comune configurato: *${group.municipality}*\n\n` : "\n") +
      `Puoi scrivermi in *linguaggio naturale* (anche vocali o foto!) citandomi, oppure usare:\n` +
      `• */oggi* — Chi espone oggi\n` +
      `• */prossimi* — Prossimi 10 turni\n` +
      `• */calendario* — Link Web, stampa PDF e feed .ics\n` +
      `• */dove* \`<oggetto>\` — Chiedi dove buttare un rifiuto (anche con foto!)\n` +
      `• */regolamento* \`[completo|aggiorna <testo>|PDF]\` — Mostra la sintesi (o il testo completo) del regolamento rifiuti\n` +
      `• */comune* \`<nome>\` — Imposta il Comune del condominio\n` +
      `• */scambio* \`[nucleo]\` — Proponi uno scambio turno\n` +
      `• */fatto* — Segna il tuo turno di oggi come completato\n` +
      `• */nuclei* — Stato censimento e nuclei familiari\n` +
      `• */inizia* — Avvia/riprende il censimento automatico`
    );
  }

  // --- CLOUDFLARE CRON SCHEDULER TICK (runs every 15 minutes) ---

  async runScheduledTick(
    adapterResolver: (channel: string) => ChannelAdapter | null,
    now: Date = new Date()
  ): Promise<{ remindersSent: number; censusDmsSent: number; extendedGroups: number }> {
    const groups = await this.repo.listAllGroups();
    let remindersSent = 0;
    let censusDmsSent = 0;
    let extendedGroups = 0;

    for (const group of groups) {
      const adapter = adapterResolver(group.channel);
      if (!adapter) continue;

      // 1. Paced anti-spam census DM dispatch
      if (group.onboardingState === "census_in_progress") {
        censusDmsSent += await this.census.dispatchStaggeredDms(
          group,
          adapter,
          this.cfg.censusDmsPerTick
        );
      }

      if (group.onboardingState !== "active") continue;

      const { isoDate: todayIso, hhmm } = getLocalDateTime(now, group.timezone);

      // 2. Daily reminder dispatch with persistent deduplication
      if (hhmm >= group.reminderTime && group.lastReminderDate !== todayIso) {
        const shiftsToday = (await this.repo.getShiftsOnDate(group.id, todayIso)).filter(
          (s) => s.status === "scheduled"
        );

        if (shiftsToday.length > 0) {
          const mentionIds = new Set<string>();
          const lines = [`🔔 *Promemoria Esposizione — ${formatItalianDate(todayIso)}*`];

          for (const s of shiftsToday) {
            const contacts = await this.repo.getHouseholdContacts(s.householdId);
            const notifyTargets = contacts.filter((c) => c.isPrimaryContact);
            for (const c of notifyTargets.length > 0 ? notifyTargets : contacts.slice(0, 1)) {
              mentionIds.add(c.externalUserId);
            }
            const note = s.note ? ` _(${s.note})_` : "";
            lines.push(`• 🗑️ *${s.binName}* — 🏠 *${s.householdLabel}*${note}`);
          }

          lines.push("\n_Rispondi con `/fatto` (o citami dicendo \"fatto\") quando hai esposto!_");

          const ok = await adapter.sendMessage({
            chatId: group.externalChatId,
            text: lines.join("\n"),
            mentionUserIds: Array.from(mentionIds),
          });
          if (ok) {
            remindersSent++;
          }
        }

        await this.repo.updateGroupOnboarding(group.id, {
          lastReminderDate: todayIso,
        });
      }

      // 3. Auto-extend calendar deterministically when < 21 days of upcoming shifts remain
      const upcoming = await this.repo.listUpcomingShifts(group.id, todayIso, 100);
      const lastShift = upcoming[upcoming.length - 1];
      const daysRemaining = lastShift
        ? Math.floor(
            (Date.parse(lastShift.shiftDate) - Date.parse(todayIso)) / 86400000
          )
        : -1;

      if (daysRemaining < 21) {
        const households = (await this.repo.listHouseholds(group.id)).filter(
          (h) => h.participates
        );
        const rules = await this.repo.listCollectionRules(group.id);
        const holidays = await this.repo.listHolidayOverrides(group.id);

        if (households.length > 0 && rules.length > 0) {
          const nextStartMonday = lastShift
            ? getNextMonday(lastShift.shiftDate, false)
            : getNextMonday(todayIso, true);
          const lastIdx = lastShift
            ? households.findIndex((h) => h.id === lastShift.householdId)
            : -1;
          const nextIdx = lastIdx >= 0 ? (lastIdx + 1) % households.length : 0;

          const newShifts = generateDeterministicShifts({
            groupId: group.id,
            households,
            rules,
            holidays,
            startMondayIso: nextStartMonday,
            weeksCount: Math.max(12, households.length * 2),
            startHouseholdIndex: nextIdx,
          });

          await this.repo.replaceFutureShifts(group.id, nextStartMonday, newShifts);
          extendedGroups++;
        }
      }
    }

    return { remindersSent, censusDmsSent, extendedGroups };
  }
}
