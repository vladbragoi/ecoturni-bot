/**
 * Zero-Admin Municipal Calendar Onboarding Service.
 * Extracts municipal waste rules + holidays from photo/PDF/text via LLM,
 * asks the group to confirm, and invokes the deterministic calendar engine.
 */

import {
  ITALIAN_WEEKDAYS,
  formatItalianDate,
  generateDeterministicShifts,
  getLocalDateTime,
  getNextMonday,
} from "../calendar/engine.js";
import type { CondoRepository } from "../db/repository.js";
import { MunicipalScheduleSchema, type LLMClient } from "../llm/router.js";
import type { MediaAttachment } from "../types/channel.js";
import type { CondoGroup, ExtractedMunicipalSchedule } from "../types/domain.js";
import { buildSignedCalendarUrls } from "../web/calendarAuth.js";

const FREQ_LABELS: Record<string, string> = {
  weekly: "ogni settimana",
  biweekly_even: "settimane pari",
  biweekly_odd: "settimane dispari",
};

export class OnboardingService {
  constructor(
    private readonly repo: CondoRepository,
    private readonly llm: LLMClient
  ) {}

  async extractAndStageMunicipalSchedule(params: {
    group: CondoGroup;
    text: string;
    media?: MediaAttachment;
    now?: Date;
  }): Promise<string> {
    if (!this.llm.isConfigured) {
      return "⚠️ Assistente AI temporaneamente non disponibile. Contatta l'amministratore del bot o riprova più tardi.";
    }

    const now = params.now ?? new Date();
    const currentYear = now.getUTCFullYear();
    const extracted = await this.llm.extractMunicipalSchedule({
      messageText: params.text,
      currentYear,
      media: params.media,
    });

    const isReconfiguration = params.group.onboardingState === "active";
    await this.repo.updateGroupOnboarding(params.group.id, {
      ...(isReconfiguration ? {} : { onboardingState: "awaiting_schedule_confirm" }),
      pendingScheduleJson: JSON.stringify(extracted),
    });

    return this.formatSchedulePreview(extracted, isReconfiguration, params.group.timezone, now);
  }

  formatSchedulePreview(
    schedule: ExtractedMunicipalSchedule,
    isReconfiguration = false,
    timezone = "Europe/Rome",
    now: Date = new Date()
  ): string {
    const { isoDate: todayIso } = getLocalDateTime(now, timezone);
    const previewStart = getNextMonday(todayIso, true);
    const dummyHouseholds = [
      { id: "p", groupId: "p", label: "Preview", participates: true, rotationOrder: 0, notifyAllMembers: false },
    ];
    const sampleShifts = generateDeterministicShifts({
      groupId: "p",
      households: dummyHouseholds,
      rules: schedule.rules.map((r, i) => ({
        ...r,
        id: String(i),
        groupId: "p",
        notes: r.notes ?? null,
      })),
      holidays: schedule.holidays.map((h, i) => ({
        ...h,
        id: String(i),
        groupId: "p",
        binName: h.binName ?? null,
      })),
      startMondayIso: previewStart,
      weeksCount: 3,
    });

    const ruleLines = [...schedule.rules]
      .sort((a, b) => a.weekday - b.weekday)
      .map((r) => {
        const day = ITALIAN_WEEKDAYS[r.weekday] ?? `Giorno ${r.weekday}`;
        const freq = FREQ_LABELS[r.frequency] ?? r.frequency;
        const firstHit =
          r.frequency !== "weekly"
            ? sampleShifts.find((s) => s.binName === r.binName && s.status === "scheduled")
            : undefined;
        const firstDateHint = firstHit ? ` — es. dal ${formatItalianDate(firstHit.shiftDate)}` : "";
        const note = r.notes ? ` _(${r.notes})_` : "";
        return `• *${day}*: ${r.binName} (${freq}${firstDateHint})${note}`;
      });

    const holidayBlock =
      schedule.holidays.length > 0
        ? "\n\n🗓️ *Eccezioni/Festività rilevate:*\n" +
          schedule.holidays
            .slice(0, 8)
            .map((h) => {
              const target = h.movedToDate
                ? `spostato al ${formatItalianDate(h.movedToDate)}`
                : "sospeso";
              return `• ${formatItalianDate(h.originalDate)}: ${target} — ${h.note}`;
            })
            .join("\n")
        : "";

    const header = isReconfiguration
      ? `⚠️ *Richiesta conferma — Riconfigurazione Calendario (${schedule.municipality})*\n\n` +
        `_Confermando verranno sostituite le regole attuali e rigenerati i turni futuri (il calendario attuale resta attivo finché non confermi)._\n\n`
      : `🏛️ *Calendario Comunale Rilevato — ${schedule.municipality}*\n\n`;

    return (
      header +
      ruleLines.join("\n") +
      holidayBlock +
      `\n\n_I nuovi turni partiranno da lunedì ${formatItalianDate(previewStart)}._\n` +
      `✅ Rispondi *"confermo"* (o */confermo*) per applicare, oppure *"annulla"* (o */annulla*) per annullare.`
    );
  }

  async confirmAndGenerateCalendar(params: {
    group: CondoGroup;
    publicBaseUrl: string;
    calendarSigningSecret?: string;
    weeksCount?: number;
    now?: Date;
  }): Promise<string> {
    if (!params.group.pendingScheduleJson) {
      return "ℹ️ Non c'è nessun calendario comunale in attesa di conferma. Inviami la foto/PDF del volantino del Comune oppure scrivimi giorni e bidoni!";
    }

    const households = (await this.repo.listHouseholds(params.group.id)).filter(
      (h) => h.participates
    );
    if (households.length === 0) {
      return (
        "⚠️ Non ci sono ancora nuclei familiari partecipanti registrati!\n" +
        "Chiedi ai condomini di confermare la partecipazione (es. citandomi con *\"partecipo\"*) e poi invia di nuovo */confermo*."
      );
    }

    let extracted: ExtractedMunicipalSchedule;
    try {
      extracted = MunicipalScheduleSchema.parse(
        JSON.parse(params.group.pendingScheduleJson)
      );
    } catch {
      await this.repo.updateGroupOnboarding(params.group.id, {
        pendingScheduleJson: null,
        onboardingState:
          params.group.onboardingState === "awaiting_schedule_confirm"
            ? "awaiting_schedule"
            : params.group.onboardingState,
      });
      return "⚠️ Il calendario in attesa risultava corrotto o scaduto ed è stato rimosso. Invia di nuovo foto/PDF o giorni e bidoni!";
    }

    await this.repo.replaceMunicipalSchedule(
      params.group.id,
      extracted.rules,
      extracted.holidays
    );

    const rules = await this.repo.listCollectionRules(params.group.id);
    const holidays = await this.repo.listHolidayOverrides(params.group.id);

    const now = params.now ?? new Date();
    const { isoDate: todayIso } = getLocalDateTime(now, params.group.timezone);
    const startMondayIso = getNextMonday(todayIso, true);
    const weeks = params.weeksCount ?? Math.max(16, households.length * 2);

    const shifts = generateDeterministicShifts({
      groupId: params.group.id,
      households,
      rules,
      holidays,
      startMondayIso,
      weeksCount: weeks,
    });

    const isGenericMunicipality = (val: string | null | undefined): boolean =>
      !val || /^(non specificato|comune|sconosciuto)$/i.test(val.trim());
    const nextMunicipality =
      !isGenericMunicipality(extracted.municipality) ||
      isGenericMunicipality(params.group.municipality)
        ? extracted.municipality
        : params.group.municipality;
    const nextWasteRules =
      extracted.wasteRulesSummary &&
      (!params.group.wasteRulesText ||
        extracted.wasteRulesSummary.length > params.group.wasteRulesText.length)
        ? extracted.wasteRulesSummary
        : params.group.wasteRulesText;

    await this.repo.replaceFutureShifts(params.group.id, startMondayIso, shifts);
    await this.repo.updateGroupOnboarding(params.group.id, {
      onboardingState: "active",
      municipality: nextMunicipality,
      pendingScheduleJson: null,
      wasteRulesText: nextWasteRules,
    });

    const { webUrl, icsUrl } = await buildSignedCalendarUrls({
      baseUrl: params.publicBaseUrl,
      group: params.group,
      signingSecret: params.calendarSigningSecret,
      nowMs: now.getTime(),
    });

    return (
      `🎉 *Calendario Attivato per ${params.group.name}!*\n\n` +
      `🏛️ Comune: *${nextMunicipality ?? extracted.municipality}*\n` +
      `🏠 Nuclei in rotazione: *${households.length}* (${households.map((h) => h.label).join(", ")})\n` +
      `📅 Turni generati: *${shifts.length}* a partire dal *${formatItalianDate(startMondayIso)}*\n\n` +
      `🌐 *Calendario Web / Stampa PDF:* ${webUrl}\n` +
      `📲 *Abbonamento Google/Apple Calendar (.ics):* ${icsUrl}\n\n` +
      `Da ora invierò i promemoria automatici alle *${params.group.reminderTime}*. Citami in qualsiasi momento per chiedere turni, scambi o dove buttare un rifiuto!`
    );
  }
}
