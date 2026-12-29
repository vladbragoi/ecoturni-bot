/**
 * Natural-Language Shift Swap Service.
 * Allows residents to request a week swap with another household;
 * updates shifts atomically in D1 once the target household accepts.
 */

import {
  formatItalianDate,
  getLocalDateTime,
  getMondayOfWeek,
} from "../calendar/engine.js";
import type { CondoRepository } from "../db/repository.js";
import type { CondoGroup, GroupMember } from "../types/domain.js";

export function formatInGroupMention(channel: string, member: GroupMember): string {
  if (channel === "telegram") {
    if (member.phoneOrHandle && member.phoneOrHandle.trim()) {
      return `@${member.phoneOrHandle.trim().replace(/^@/, "")}`;
    }
    if (/^\d+$/.test(member.externalUserId)) {
      const safeName =
        member.displayName.replace(/[\[\]()*_`]/g, "").trim() || "Condomino";
      return `[${safeName}](tg://user?id=${member.externalUserId})`;
    }
  }
  if (channel === "whatsapp") {
    const rawId = (member.phoneOrHandle || member.externalUserId).split("@")[0] ?? "";
    const digits = rawId.replace(/\D/g, "");
    if (digits.length >= 7) {
      return `@${digits}`;
    }
  }
  return `*${member.displayName}*`;
}

export class SwapService {
  constructor(private readonly repo: CondoRepository) {}

  async proposeSwap(params: {
    group: CondoGroup;
    requester: GroupMember;
    targetHouseholdHint?: string | null;
    now?: Date;
  }): Promise<string> {
    if (!params.requester.householdId) {
      return "⚠️ Non risulti ancora assegnato a un nucleo familiare attivo. Rispondi prima al censimento (es. *\"partecipo\"*).";
    }

    const { isoDate: todayIso } = getLocalDateTime(
      params.now ?? new Date(),
      params.group.timezone
    );

    const upcoming = await this.repo.listUpcomingShifts(params.group.id, todayIso, 60);
    const reqNext = upcoming.find(
      (s) => s.householdId === params.requester.householdId && s.status === "scheduled"
    );

    if (!reqNext) {
      return "ℹ️ Non hai turni programmati nei prossimi mesi da poter scambiare.";
    }

    const reqWeekStart = getMondayOfWeek(reqNext.shiftDate);
    const hint = (params.targetHouseholdHint ?? "").trim().toLowerCase();

    const allMembers = await this.repo.listMembers(params.group.id);
    const inGroupHouseholdIds = new Set(
      allMembers
        .filter(
          (m) =>
            Boolean(m.householdId) &&
            m.participates !== false &&
            m.censusStatus !== "exempt"
        )
        .map((m) => m.householdId!)
    );

    // Find candidate shift of another household (matching hint if provided, else next distinct in-group household)
    let targetShift = hint
      ? upcoming.find(
          (s) =>
            s.householdId !== params.requester.householdId &&
            s.status === "scheduled" &&
            s.householdLabel.toLowerCase().includes(hint) &&
            getMondayOfWeek(s.shiftDate) !== reqWeekStart
        )
      : undefined;

    if (hint && !targetShift) {
      const sameWeekHit = upcoming.find(
        (s) =>
          s.householdId !== params.requester.householdId &&
          s.status === "scheduled" &&
          s.householdLabel.toLowerCase().includes(hint)
      );
      if (sameWeekHit) {
        return `ℹ️ *${sameWeekHit.householdLabel}* risulta già assegnato nella tua stessa settimana (${formatItalianDate(reqWeekStart)}): non è possibile scambiare due turni della stessa settimana.`;
      }
      return `ℹ️ Non ho trovato nessun turno futuro per il nucleo *"${params.targetHouseholdHint?.trim()}"*. Verifica il nome con */nuclei*.`;
    }

    if (targetShift && !inGroupHouseholdIds.has(targetShift.householdId)) {
      return `ℹ️ *${targetShift.householdLabel}* è un nucleo esterno non presente nel gruppo e non può confermare uno scambio qui in chat.`;
    }

    if (!targetShift) {
      targetShift = upcoming.find(
        (s) =>
          s.householdId !== params.requester.householdId &&
          s.status === "scheduled" &&
          inGroupHouseholdIds.has(s.householdId) &&
          getMondayOfWeek(s.shiftDate) !== reqWeekStart
      );
    }

    if (!targetShift) {
      const hasExternalCandidate = upcoming.some(
        (s) =>
          s.householdId !== params.requester.householdId &&
          s.status === "scheduled" &&
          !inGroupHouseholdIds.has(s.householdId)
      );
      if (hasExternalCandidate) {
        return "ℹ️ Gli altri nuclei attivi in calendario sono esterni al gruppo e non possono confermare uno scambio qui in chat.";
      }
      return "ℹ️ Non ho trovato un altro nucleo con un turno disponibile per lo scambio.";
    }

    const targetWeekStart = getMondayOfWeek(targetShift.shiftDate);

    await this.repo.createShiftSwap({
      groupId: params.group.id,
      requesterHouseholdId: params.requester.householdId,
      targetHouseholdId: targetShift.householdId,
      requesterWeekStart: reqWeekStart,
      targetWeekStart,
    });

    const targetContacts = await this.repo.getHouseholdContacts(
      targetShift.householdId,
      params.group.id
    );
    const primaryTargets = targetContacts.filter(
      (c) => c.isPrimaryContact && c.participates !== false && c.censusStatus !== "exempt"
    );
    const citeList =
      primaryTargets.length > 0
        ? primaryTargets
        : targetContacts.filter(
            (c) => c.participates !== false && c.censusStatus !== "exempt"
          ).slice(0, 1);
    const targetCallout =
      citeList.length > 0
        ? `${citeList.map((c) => formatInGroupMention(params.group.channel, c)).join(", ")} (*${targetShift.householdLabel}*)`
        : `*${targetShift.householdLabel}*`;

    return (
      `🔄 *Proposta di Scambio Turno*\n\n` +
      `• *${reqNext.householdLabel}* (settimana del *${formatItalianDate(reqWeekStart)}*)\n` +
      `⇄\n` +
      `• *${targetShift.householdLabel}* (settimana del *${formatItalianDate(targetWeekStart)}*)\n\n` +
      `👉 ${targetCallout}, rispondi citandomi con *"accetto"* o *"rifiuto"* per confermare lo scambio!`
    );
  }

  async resolveSwap(params: {
    group: CondoGroup;
    responder: GroupMember;
    accept: boolean;
  }): Promise<string> {
    if (!params.responder.householdId) {
      return "ℹ️ Non hai proposte di scambio in attesa.";
    }

    const pending = await this.repo.findPendingSwapForTarget(
      params.group.id,
      params.responder.householdId
    );
    if (!pending) {
      return "ℹ️ Non risultano proposte di scambio in attesa per il tuo nucleo.";
    }

    if (!params.accept) {
      await this.repo.rejectSwap(pending.id, params.group.id);
      return "❌ Proposta di scambio rifiutata. Il calendario resta invariato.";
    }

    const applied = await this.repo.applySwap(pending);
    if (!applied) {
      return "ℹ️ Questa proposta di scambio è già stata gestita in precedenza.";
    }
    return (
      `✅ *Scambio Confermato!*\n` +
      `Le settimane del *${formatItalianDate(pending.requesterWeekStart)}* e del *${formatItalianDate(pending.targetWeekStart)}* sono state scambiate e i promemoria aggiornati automaticamente.`
    );
  }
}
