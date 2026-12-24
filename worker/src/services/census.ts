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
    /^(no|non partecipo|esentato|esente|non ci abito|escludimi|salta)$/.test(cleaned)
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

  if (/^(si|sì|partecipo|ci sono|ok|presente|da solo|partecipo da solo)$/.test(cleaned)) {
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
  }): Promise<{ totalMembers: number; addedCount: number }> {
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

    const welcomeMessage =
      `♻️ *Ciao ${params.group.name}! Sono EcoTurni AI.*\n\n` +
      `Gestisco in automatico i turni dei bidoni e i dubbi sulla differenziata senza bisogno di fogli Excel o configurazioni manuali.\n\n` +
      `📋 *Step 1 — Censimento rapido (${allMembers.length} membri rilevati)*\n` +
      `Sto contattando in privato ciascun membro (in modo graduale) per chiedere:\n` +
      `1️⃣ Se partecipa ai turni di esposizione\n` +
      `2️⃣ Se condivide l'appartamento con qualcuno nel gruppo (coppie/famiglie fanno *un solo turno* in due!)\n\n` +
      `💬 Puoi anche rispondere *subito qui* citandomi, es:\n` +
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
    maxPerTick: number
  ): Promise<number> {
    if (group.onboardingState !== "census_in_progress") {
      return 0;
    }

    const pending = await this.repo.listPendingCensusMembers(group.id, maxPerTick);
    let sent = 0;

    for (const member of pending) {
      const dmText =
        `👋 Ciao *${member.displayName}*! Sono *EcoTurni*, il bot del gruppo *${group.name}*.\n\n` +
        `Per organizzare i turni dei bidoni in modo equo, rispondimi pure a parole tue:\n` +
        `1️⃣ Partecipi ai turni di esposizione? _(Sì / No)_\n` +
        `2️⃣ Condividi l'appartamento con qualcun altro nel gruppo? Se sì, dimmi con chi (es. *"Io e Marco siamo nello stesso appartamento, i turni li seguo io"*) così vi assegno *un unico turno* come famiglia!`;

      const ok = await adapter.sendDirectMessage(member.externalUserId, dmText);
      if (ok) {
        await this.repo.markMemberDmSent(member.id);
        sent++;
      }
    }

    return sent;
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
    const allMembers = await this.repo.listMembers(params.group.id);
    const otherMembers = allMembers.filter((m) => m.id !== params.member.id);

    let parsed = tryDeterministicCensusParse(params.text);
    if (!parsed) {
      if (!this.llm.isConfigured) {
        return {
          replyText:
            "❓ Non ho capito bene. Rispondi semplicemente *Sì* (partecipo da solo), *No* (esentato), oppure attiva una chiave LLM gratuita per risposte in linguaggio naturale.",
          censusCompleted: false,
        };
      }
      parsed = await this.llm.parseCensusReply({
        senderName: params.member.displayName,
        messageText: params.text,
        otherMemberNames: otherMembers.map((m) => m.displayName),
        media: params.media,
      });
    }

    if (!parsed.understood || parsed.participates === null) {
      return {
        replyText:
          parsed.clarificationQuestion ??
          "❓ Scusami, non sono sicuro di aver capito: partecipi ai turni dei bidoni? Se condividi l'appartamento con qualcuno nel gruppo dimmi pure il nome!",
        censusCompleted: false,
      };
    }

    // Case 1: Resident is exempt / does not participate
    if (!parsed.participates) {
      await this.repo.assignMemberToHousehold({
        memberId: params.member.id,
        householdId: null,
        participates: false,
        isPrimaryContact: false,
        censusStatus: "exempt",
      });

      const completion = await this.checkAndAdvanceCensus(params.group);
      return {
        replyText:
          `✅ Perfetto *${params.member.displayName}*, ti ho segnato come *esentato* dai turni di *${params.group.name}*.` +
          completion.summarySuffix,
        censusCompleted: completion.completed,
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

    // 2b. Or if user already had a household
    if (!targetHousehold && params.member.householdId) {
      targetHousehold =
        existingHouseholds.find((h) => h.id === params.member.householdId) ?? null;
    }

    // 2c. Or match by explicit householdLabel (e.g., "Int. 4" or "Famiglia Rossi")
    if (!targetHousehold && parsed.householdLabel) {
      const normLabel = normalizeName(parsed.householdLabel);
      targetHousehold =
        existingHouseholds.find((h) => normalizeName(h.label) === normLabel) ?? null;
    }

    // 2d. Otherwise create a brand new Household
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

    const completion = await this.checkAndAdvanceCensus(params.group);
    const sharedNote =
      matchedCohabitants.length > 0
        ? `\n👥 Nucleo unico condiviso con: *${matchedCohabitants.map((c) => c.displayName).join(", ")}* (1 solo turno a rotazione).`
        : "";

    return {
      replyText:
        `✅ Registrato nel nucleo *${targetHousehold.label}* per *${params.group.name}*!` +
        sharedNote +
        completion.summarySuffix,
      censusCompleted: completion.completed,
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
      if (needle.length < 2) continue;
      const hit = candidates.find((c) => {
        const hay = normalizeName(c.displayName);
        return hay === needle || hay.includes(needle) || needle.includes(hay);
      });
      if (hit) matched.set(hit.id, hit);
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
    if (
      summary.total > 0 &&
      summary.pending === 0 &&
      summary.activeHouseholds.length > 0 &&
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
