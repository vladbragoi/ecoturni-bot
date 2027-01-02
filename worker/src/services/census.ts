/**
 * Hybrid Zero-Admin Census & Household Grouping Service.
 *
 * When the bot joins a group:
 * 1. Fetches participants automatically via ChannelAdapter.
 * 2. Announces the census in the group (allowing immediate in-group replies).
 * 3. Sends staggered anti-spam DMs to pending members (e.g. 3 per cron tick).
 * 4. Groups couples/families into a single Household so each unit receives ONE rotation slot.
 */

import type { ChannelAdapter, GroupParticipant, MediaAttachment } from "../types/channel.js";
import type { CondoGroup, GroupMember, Household } from "../types/domain.js";
import type { CondoRepository } from "../db/repository.js";
import type { LLMClient, ParsedCensusReply } from "../llm/router.js";

function normalizeName(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

/** Deterministic fast-path for trivial replies (avoids wasting LLM tokens). */
function tryDeterministicCensusParse(text: string): ParsedCensusReply | null {
  const cleaned = normalizeName(text);
  if (!cleaned) return null;

  if (
    /^(?:no|non partecipo(?:\s+piu)?|esentat[oa]|esente|non ci abito|escludimi|salta)$/.test(
      cleaned
    ) ||
    /\b(?:rimoss[oa]|rimuovimi|toglimi|togliti|escludimi|cancellami)\b.*\b(?:calendario|turni|rotazione)\b/.test(
      cleaned
    ) ||
    /\bnon\s+voglio\s+(?:piu\s+)?partecipare\b/.test(cleaned)
  ) {
    return {
      understood: true,
      participates: false,
      householdLabel: null,
      sharedWithNames: [],
      isPrimaryContact: false,
      notifyAllMembers: false,
      clarificationQuestion: null,
    };
  }

  if (
    /^(?:si|sì|partecipo(?:\s+di\s+nuovo)?|ci sono|ok|presente|da solo|partecipo da solo|aggiungimi(?:\s+al\s+calendario|\s+ai\s+turni)?)$/.test(
      cleaned
    )
  ) {
    return {
      understood: true,
      participates: true,
      householdLabel: null,
      sharedWithNames: [],
      isPrimaryContact: true,
      notifyAllMembers: false,
      clarificationQuestion: null,
    };
  }

  const trimmed = text.trim();
  const hasSwapOrNegation =
    /\b(scambi\w*|al\s+posto\s+di|sostitu\w*|tocca|toccher[aà]|non|vacanza|anzian\w*|esent\w*|posso|esclud\w*|togl\w*|rimuov\w*)\b/i.test(
      trimmed
    );
  if (!hasSwapOrNegation) {
    const claimMatch =
      trimmed.match(/^partecipo\s+come\s+(.+)$/i) ??
      trimmed.match(/^(?:io\s+sono|sono\s+io)\s+(.+)$/i) ??
      trimmed.match(/^(.+?)\s+sono\s+io$/i);
    const claimedLabel = claimMatch?.[1]?.replace(/[.!]+$/, "").trim();
    const wordCount = claimedLabel ? claimedLabel.split(/\s+/).length : 0;
    if (claimedLabel && claimedLabel.length <= 40 && wordCount >= 1 && wordCount <= 4) {
      return {
        understood: true,
        participates: true,
        householdLabel: claimedLabel,
        sharedWithNames: [],
        isPrimaryContact: true,
        notifyAllMembers: false,
        clarificationQuestion: null,
      };
    }
  }

  return null;
}

export class CensusService {
  constructor(
    private readonly repo: CondoRepository,
    private readonly llm: LLMClient
  ) {}

  async startGroupCensus(params: {
    group: CondoGroup;
    adapter: ChannelAdapter;
    initialParticipants?: GroupParticipant[];
    botName?: string;
  }): Promise<{ totalMembers: number; addedCount: number }> {
    const brand = params.botName?.trim() || "EcoTurni";
    const groupBrand = brand === "EcoTurni" ? "EcoTurni AI" : brand;
    let participants = params.initialParticipants ?? [];
    if (participants.length === 0) {
      participants = await params.adapter.fetchGroupParticipants(
        params.group.externalChatId
      );
    }

    const addedCount = await this.repo.upsertParticipants(params.group.id, participants);
    const allMembers = await this.repo.listMembers(params.group.id);

    await this.repo.updateGroupOnboarding(params.group.id, {
      onboardingState: "census_in_progress",
    });

    const memberCountLabel =
      allMembers.length === 1
        ? "1 membro rilevato"
        : `${allMembers.length} membri rilevati`;
    const introLine =
      params.group.channel === "telegram"
        ? `Su Telegram ogni condomino può rispondere *direttamente qui* citandomi (per privacy non posso scrivere in privato a chi non mi ha ancora avviato) per indicare:`
        : `Sto contattando in privato ciascun membro (in modo graduale) per chiedere:`;

    const welcomeMessage =
      `♻️ *Ciao ${params.group.name}! Sono ${groupBrand}.*\n\n` +
      `Gestisco in automatico i turni dei bidoni e i dubbi sulla differenziata senza bisogno di fogli Excel o configurazioni manuali.\n\n` +
      `📋 *Step 1 — Censimento rapido (${memberCountLabel})*\n` +
      `${introLine}\n` +
      `1️⃣ Se partecipa ai turni di esposizione\n` +
      `2️⃣ Se condivide l'appartamento con qualcuno nel gruppo (coppie/famiglie fanno *un solo turno* in due!)\n\n` +
      `💬 Esempi rapidi citandomi:\n` +
      `• _"Partecipo da solo"_\n` +
      `• _"Io e Giulia siamo insieme (Int. 4), i turni li faccio io"_\n` +
      `• _"Non partecipo / esentato"_\n\n` +
      `📅 Appena volete, potete già inviarmi la *foto o il PDF del calendario del Comune* (o scrivere giorni e bidoni) citandomi!`;

    await params.adapter.sendMessage({
      chatId: params.group.externalChatId,
      text: welcomeMessage,
    });

    return { totalMembers: allMembers.length, addedCount };
  }

  /**
   * Anti-spam paced DM dispatcher: contacts at most `maxPerTick` pending members per cron run.
   */
  async dispatchStaggeredDms(
    group: CondoGroup,
    adapter: ChannelAdapter,
    maxPerTick: number,
    botName?: string
  ): Promise<number> {
    if (group.onboardingState !== "census_in_progress") {
      return 0;
    }
    const brand = botName?.trim() || "EcoTurni";

    const pending = await this.repo.listPendingCensusMembers(group.id, maxPerTick);
    let sent = 0;

    for (const member of pending) {
      const dmText =
        `👋 Ciao *${member.displayName}*! Sono *${brand}*, il bot del gruppo *${group.name}*.\n\n` +
        `Per organizzare i turni dei bidoni in modo equo, rispondimi pure a parole tue:\n` +
        `1️⃣ Partecipi ai turni di esposizione? _(Sì / No)_\n` +
        `2️⃣ Condividi l'appartamento con qualcun altro nel gruppo? Se sì, dimmi con chi (es. *"Io e Marco siamo nello stesso appartamento, i turni li seguo io"*) così vi assegno *un unico turno* come famiglia!`;

      const ok = await adapter.sendDirectMessage(member.externalUserId, dmText);
      if (ok) {
        await this.repo.markMemberDmSent(member.id);
        sent++;
      } else {
        await this.repo.markMemberDmFailed(member.id);
      }
    }

    return sent;
  }

  /**
   * Parse a resident's participation / household message without mutating D1.
   */
  async parseCensusReplyInput(params: {
    group: CondoGroup;
    member: GroupMember;
    text: string;
    media?: MediaAttachment;
    botName?: string;
  }): Promise<{ parsed: ParsedCensusReply | null; errorReply?: string }> {
    const allMembers = await this.repo.listMembers(params.group.id);
    const otherMembers = allMembers.filter((m) => m.id !== params.member.id);

    let parsed = tryDeterministicCensusParse(params.text);
    if (!parsed) {
      if (!this.llm.isConfigured) {
        return {
          parsed: null,
          errorReply:
            "❓ Non ho capito bene. Rispondi semplicemente *Sì* (partecipo da solo) oppure *No* (esentato). L'assistente AI è momentaneamente non disponibile.",
        };
      }
      parsed = await this.llm.parseCensusReply({
        senderName: params.member.displayName,
        messageText: params.text,
        otherMemberNames: otherMembers.map((m) => m.displayName),
        media: params.media,
        botName: params.botName,
      });
    }

    if (!parsed.understood || parsed.participates === null) {
      return {
        parsed: null,
        errorReply:
          parsed.clarificationQuestion ??
          "❓ Scusami, non sono sicuro di aver capito: partecipi ai turni dei bidoni? Se condividi l'appartamento con qualcuno nel gruppo dimmi pure il nome!",
      };
    }

    return { parsed };
  }

  /**
   * Apply a previously parsed participation / household update to D1.
   * Deactivates (never deletes) households that have no remaining active members so shift history stays intact.
   */
  async applyParsedCensusReply(params: {
    group: CondoGroup;
    member: GroupMember;
    parsed: ParsedCensusReply;
    mentionedUserIds?: string[];
  }): Promise<{
    replyText: string;
    censusCompleted: boolean;
    householdDeactivated: boolean;
    householdLabel: string | null;
  }> {
    const allMembers = await this.repo.listMembers(params.group.id);
    const otherMembers = allMembers.filter((m) => m.id !== params.member.id);
    const previousHouseholdId = params.member.householdId;
    const { parsed } = params;

    // Case 1: Resident is exempt / opts out from the calendar
    if (!parsed.participates) {
      await this.repo.assignMemberToHousehold({
        memberId: params.member.id,
        householdId: null,
        participates: false,
        isPrimaryContact: false,
        censusStatus: "exempt",
      });

      let householdDeactivated = false;
      let previousLabel: string | null = null;
      if (previousHouseholdId) {
        const existingHouseholds = await this.repo.listHouseholds(params.group.id);
        previousLabel =
          existingHouseholds.find((h) => h.id === previousHouseholdId)?.label ?? null;
        const remaining = (
          await this.repo.getHouseholdContacts(previousHouseholdId, params.group.id)
        ).filter(
          (m) =>
            m.id !== params.member.id &&
            m.participates !== false &&
            m.censusStatus !== "exempt"
        );
        if (remaining.length === 0) {
          await this.repo.setHouseholdParticipates(previousHouseholdId, false, params.group.id);
          householdDeactivated = true;
        }
      }

      const completion = await this.checkAndAdvanceCensus(params.group);
      const householdNote =
        householdDeactivated && previousLabel
          ? `\n🏠 Il nucleo *${previousLabel}* è stato rimosso dalla rotazione.`
          : "";
      const suffix =
        params.group.onboardingState === "active" ? "" : completion.summarySuffix;

      return {
        replyText:
          `✅ Perfetto *${params.member.displayName}*, ti ho segnato come *esentato* dai turni di *${params.group.name}*.` +
          householdNote +
          suffix,
        censusCompleted: completion.completed,
        householdDeactivated,
        householdLabel: previousLabel,
      };
    }

    // Case 2: Resident participates — detect cohabitants via mentions or LLM-extracted names
    const matchedCohabitants = this.findMatchingCohabitants(
      otherMembers,
      params.mentionedUserIds ?? [],
      parsed.sharedWithNames
    );

    const existingHouseholds = await this.repo.listHouseholds(params.group.id);
    let targetHousehold: Household | null = null;

    // 2a. If any matched cohabitant already belongs to a household, join that household!
    for (const coh of matchedCohabitants) {
      if (coh.householdId) {
        targetHousehold =
          existingHouseholds.find((h) => h.id === coh.householdId) ?? null;
        if (targetHousehold) break;
      }
    }

    // 2b. Check explicit householdLabel FIRST (only unlinked/external or own household to prevent hijacking)
    if (!targetHousehold && parsed.householdLabel) {
      const normLabel = normalizeName(parsed.householdLabel);
      if (normLabel.length >= 2) {
        const candidates = existingHouseholds.filter((h) => {
          const normExisting = normalizeName(h.label);
          return (
            normExisting === normLabel ||
            (h.participates &&
              (normExisting.includes(normLabel) || normLabel.includes(normExisting)))
          );
        });
        const exactMatch = candidates.find((h) => normalizeName(h.label) === normLabel);
        const picked = exactMatch ?? (candidates.length === 1 ? candidates[0] : undefined);
        if (picked) {
          const existingContacts = await this.repo.getHouseholdContacts(
            picked.id,
            params.group.id
          );
          const otherActiveContacts = existingContacts.filter(
            (m) =>
              m.id !== params.member.id &&
              m.participates !== false &&
              m.censusStatus !== "exempt"
          );
          if (otherActiveContacts.length === 0) {
            targetHousehold = picked;
          }
        }
      }
    }

    // 2c. Or if user already had a household
    if (!targetHousehold && params.member.householdId) {
      targetHousehold =
        existingHouseholds.find((h) => h.id === params.member.householdId) ?? null;
    }

    // 2d. Reuse member's previously deactivated solo household or unlinked external household when joining
    if (!targetHousehold && matchedCohabitants.length === 0) {
      const normDisplay = normalizeName(params.member.displayName);
      targetHousehold =
        existingHouseholds.find(
          (h) => !h.participates && normalizeName(h.label) === normDisplay
        ) ?? null;
      if (!targetHousehold) {
        for (const h of existingHouseholds) {
          if (!h.participates || normalizeName(h.label) !== normDisplay) continue;
          const contacts = await this.repo.getHouseholdContacts(h.id, params.group.id);
          if (contacts.length === 0) {
            targetHousehold = h;
            break;
          }
        }
      }
    }

    // 2e. Otherwise create a brand new Household
    if (!targetHousehold) {
      const label =
        parsed.householdLabel?.trim() ||
        (matchedCohabitants.length > 0
          ? [params.member.displayName, ...matchedCohabitants.map((c) => c.displayName)].join(
              " & "
            )
          : params.member.displayName);

      targetHousehold = await this.repo.createHousehold({
        groupId: params.group.id,
        label,
        participates: true,
        notifyAllMembers: parsed.notifyAllMembers,
      });
    } else if (!targetHousehold.participates) {
      await this.repo.setHouseholdParticipates(targetHousehold.id, true, params.group.id);
      targetHousehold = { ...targetHousehold, participates: true };
    }

    // Assign sender to the household
    await this.repo.assignMemberToHousehold({
      memberId: params.member.id,
      householdId: targetHousehold.id,
      participates: true,
      isPrimaryContact: parsed.isPrimaryContact,
      censusStatus: "confirmed",
    });

    // Auto-link any matched cohabitants who aren't yet assigned, avoiding duplicate turns!
    for (const coh of matchedCohabitants) {
      if (coh.householdId !== targetHousehold.id) {
        await this.repo.assignMemberToHousehold({
          memberId: coh.id,
          householdId: targetHousehold.id,
          participates: true,
          isPrimaryContact: !parsed.isPrimaryContact,
          censusStatus: "confirmed",
        });
      }
    }

    // Deactivate previous household if the member moved out and nobody active remains
    let householdDeactivated = false;
    if (previousHouseholdId && previousHouseholdId !== targetHousehold.id) {
      const remaining = (
        await this.repo.getHouseholdContacts(previousHouseholdId, params.group.id)
      ).filter(
        (m) =>
          m.id !== params.member.id &&
          m.participates !== false &&
          m.censusStatus !== "exempt"
      );
      if (remaining.length === 0) {
        await this.repo.setHouseholdParticipates(previousHouseholdId, false, params.group.id);
        householdDeactivated = true;
      }
    }

    const completion = await this.checkAndAdvanceCensus(params.group);
    const sharedNote =
      matchedCohabitants.length > 0
        ? `\n👥 Nucleo unico condiviso con: *${matchedCohabitants.map((c) => c.displayName).join(", ")}* (1 solo turno a rotazione).`
        : "";
    const suffix =
      params.group.onboardingState === "active" ? "" : completion.summarySuffix;

    return {
      replyText:
        `✅ Registrato nel nucleo *${targetHousehold.label}* per *${params.group.name}*!` +
        sharedNote +
        suffix,
      censusCompleted: completion.completed,
      householdDeactivated,
      householdLabel: targetHousehold.label,
    };
  }

  /**
   * Process a resident's census response (either from private DM or @mention in group).
   * Supports automatic couple/family household merging.
   */
  async handleCensusReply(params: {
    group: CondoGroup;
    member: GroupMember;
    text: string;
    mentionedUserIds?: string[];
    media?: MediaAttachment;
  }): Promise<{ replyText: string; censusCompleted: boolean }> {
    const { parsed, errorReply } = await this.parseCensusReplyInput({
      group: params.group,
      member: params.member,
      text: params.text,
      media: params.media,
    });
    if (!parsed) {
      return {
        replyText:
          errorReply ??
          "❓ Scusami, non sono sicuro di aver capito: partecipi ai turni dei bidoni?",
        censusCompleted: false,
      };
    }

    const result = await this.applyParsedCensusReply({
      group: params.group,
      member: params.member,
      parsed,
      mentionedUserIds: params.mentionedUserIds,
    });
    return {
      replyText: result.replyText,
      censusCompleted: result.censusCompleted,
    };
  }

  private findMatchingCohabitants(
    candidates: GroupMember[],
    mentionedUserIds: string[],
    sharedNames: string[]
  ): GroupMember[] {
    const matched = new Map<string, GroupMember>();

    for (const uid of mentionedUserIds) {
      const hit = candidates.find((c) => c.externalUserId === uid);
      if (hit) matched.set(hit.id, hit);
    }

    for (const rawName of sharedNames) {
      const needle = normalizeName(rawName);
      if (needle.length < 3) continue;
      const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const tokenRe = new RegExp(`(?:^|\\s)${escaped}(?:$|\\s)`);
      const matches = candidates.filter((c) => {
        const hay = normalizeName(c.displayName);
        return hay === needle || tokenRe.test(hay);
      });
      if (matches.length === 1) {
        matched.set(matches[0]!.id, matches[0]!);
      }
    }

    return Array.from(matched.values());
  }

  async getCensusSummary(groupId: string): Promise<{
    total: number;
    confirmed: number;
    exempt: number;
    pending: number;
    activeHouseholds: Household[];
  }> {
    const members = await this.repo.listMembers(groupId);
    const households = await this.repo.listHouseholds(groupId);
    const activeHouseholds = households.filter((h) => h.participates);

    let confirmed = 0;
    let exempt = 0;
    let pending = 0;
    for (const m of members) {
      if (m.censusStatus === "confirmed") confirmed++;
      else if (m.censusStatus === "exempt") exempt++;
      else pending++;
    }

    return {
      total: members.length,
      confirmed,
      exempt,
      pending,
      activeHouseholds,
    };
  }

  private async checkAndAdvanceCensus(
    group: CondoGroup
  ): Promise<{ completed: boolean; summarySuffix: string }> {
    const summary = await this.getCensusSummary(group.id);
    const minHouseholdsToAutoComplete = group.channel === "telegram" ? 2 : 1;
    if (
      summary.total > 0 &&
      summary.pending === 0 &&
      summary.activeHouseholds.length >= minHouseholdsToAutoComplete &&
      group.onboardingState === "census_in_progress"
    ) {
      await this.repo.updateGroupOnboarding(group.id, {
        onboardingState: "awaiting_schedule",
      });
      return {
        completed: true,
        summarySuffix:
          `\n\n🎉 *Censimento completato!* (${summary.activeHouseholds.length} nuclei attivi).\n` +
          `Ora invia nel gruppo la *foto o il PDF del calendario comunale* (o scrivi giorni e bidoni) citandomi!`,
      };
    }

    return {
      completed: false,
      summarySuffix: `\n📊 Avanzamento censimento: ${summary.confirmed + summary.exempt}/${summary.total} (${summary.activeHouseholds.length} nuclei attivi).`,
    };
  }
}
