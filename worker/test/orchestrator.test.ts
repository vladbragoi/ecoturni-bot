import { beforeEach, describe, expect, it } from "vitest";
import { signHmacSha256, verifyHmacSha256 } from "../src/adapters/crypto.js";
import {
  CondoRepository,
  extractLocalitySearchTerms,
  extractStreetSearchTerms,
} from "../src/db/repository.js";
import type { LLMClient } from "../src/llm/router.js";
import type { HttpBridgeAdapter } from "../src/adapters/bridge.js";
import { AdminAuthService } from "../src/services/adminAuth.js";
import { AnalyticsService } from "../src/services/analytics.js";
import {
  BotOrchestrator,
  extractHouseholdMemberLinksFromText,
} from "../src/services/orchestrator.js";
import type { ChannelAdapter, GroupParticipant, OutgoingMessage } from "../src/types/channel.js";
import { renderCalendarHtml } from "../src/web/calendarPage.js";
import { createTestD1 } from "./helpers/d1.js";

function createInMemoryD1(): D1Database {
  return createTestD1().db;
}

class MockAdapter implements ChannelAdapter {
  readonly channel = "whatsapp" as const;
  groupMessages: OutgoingMessage[] = [];
  directMessages: Array<{ userId: string; text: string }> = [];
  participants: GroupParticipant[] = [];

  async sendMessage(msg: OutgoingMessage): Promise<boolean> {
    this.groupMessages.push(msg);
    return true;
  }

  async sendDirectMessage(externalUserId: string, text: string): Promise<boolean> {
    this.directMessages.push({ userId: externalUserId, text });
    return true;
  }

  async fetchGroupParticipants(): Promise<GroupParticipant[]> {
    return this.participants;
  }
}

function createMockLLM(): LLMClient {
  return {
    isConfigured: true,
    async parseCensusReply({ messageText }) {
      if (messageText.toLowerCase().includes("giulia")) {
        return {
          understood: true,
          participates: true,
          householdLabel: "Int. 4 (Marco & Giulia)",
          sharedWithNames: ["Giulia Bianchi"],
          isPrimaryContact: true,
          notifyAllMembers: false,
          clarificationQuestion: null,
        };
      }
      return {
        understood: true,
        participates: true,
        householdLabel: null,
        sharedWithNames: [],
        isPrimaryContact: true,
        notifyAllMembers: false,
        clarificationQuestion: null,
      };
    },
    async extractMunicipalSchedule() {
      return {
        municipality: "Milano",
        rules: [
          { weekday: 0, binName: "Plastica", frequency: "weekly" },
          { weekday: 3, binName: "Carta", frequency: "weekly" },
        ],
        holidays: [],
        wasteRulesSummary: "A Milano il Tetra Pak va nella Carta.",
      };
    },
    async extractExistingCalendar({ messageText }) {
      if (messageText.toLowerCase().includes("settiman")) {
        return {
          municipality: "Verona",
          households: ["Famiglia Verde", "Anna Verdi"],
          rules: [],
          holidays: [],
          explicitShifts: [],
          weeklyAssignments: [
            { weekStartDate: "2026-12-28", householdLabel: "Famiglia Verde", note: null },
            { weekStartDate: "2027-01-04", householdLabel: "Anna Verdi", note: null },
          ],
        };
      }
      return {
        municipality: "Verona",
        households: ["Sig. Bianchi", "Famiglia Rossi"],
        rules: [],
        holidays: [],
        explicitShifts: [
          {
            shiftDate: "2026-12-28",
            binName: "Umido",
            householdLabel: "Famiglia Rossi",
            note: "Copia esatta",
          },
          {
            shiftDate: "2026-12-30",
            binName: "Plastica",
            householdLabel: "Sig. Bianchi",
            note: null,
          },
        ],
        weeklyAssignments: [],
      };
    },
    async extractWasteRegulation() {
      return {
        municipality: "Verona (AMIA)",
        wasteRulesSummary:
          "Tubetto dentifricio vuoto: Multi Plastica e Metalli. Bicchieri di vetro: Secco.",
      };
    },
    async summarizeWasteRegulation({ municipality }) {
      return `Sintesi compatta per ${municipality ?? "Comune"}:\n- Carta: scatole e Tetra Pak\n- Plastica/Metalli: tubetto dentifricio vuoto`;
    },
    async classifyWasteItem({ wasteRulesText }) {
      return `♻️ In base alle regole locali: ${wasteRulesText ?? "Carta"}`;
    },
    async parseUserIntent({ messageText, hasPendingSwapForUser, context }) {
      const lower = messageText.toLowerCase();
      const base = {
        targetHouseholdHint: null,
        senderHouseholdHint: null,
        swapMode: null as "swap" | "takeover" | null,
        wasteItemQuery: null,
        binFilter: null,
        targetDateIso: null,
        municipalityName: null,
        regulationText: null,
        conversationalReply: null,
      };
      if (hasPendingSwapForUser && /^(accetto|ok accetto|va bene|si|sì)$/.test(lower.trim())) {
        return { ...base, intent: "accept_swap" };
      }
      if (
        context?.pendingActionSummary &&
        /\b(confermo|procedi|ok salva)\b/i.test(lower)
      ) {
        return { ...base, intent: "confirm_action" };
      }
      if (
        context?.pendingActionSummary &&
        /\b(annulla|lascia stare|non modificare)\b/i.test(lower)
      ) {
        return { ...base, intent: "cancel_action" };
      }
      if (lower.includes("importa") || lower.includes("copia questo calendario")) {
        return { ...base, intent: "import_calendar" };
      }
      if (lower.includes("al posto di") || lower.includes("scambi")) {
        const swapTarget = messageText.match(/(?:scambi\w*\s+con|al\s+posto\s+di)\s+([^.,!?]+)/i)?.[1]?.trim() ?? null;
        const senderClaim =
          messageText.match(/([A-Za-zÀ-ÿ ]+?)\s+sono\s+io/i)?.[1]?.trim() ??
          messageText.match(/\(([^)]+)\)/)?.[1]?.trim() ??
          null;
        return {
          ...base,
          intent: "request_swap",
          targetHouseholdHint: swapTarget,
          senderHouseholdHint: senderClaim,
          swapMode: lower.includes("al posto di") ? "takeover" : "swap",
        };
      }
      if (lower.includes("partecipo come") || /\bsono\s+io\b/.test(lower)) {
        const senderClaim =
          messageText.match(/partecipo\s+come\s+([^.,!?]+)/i)?.[1]?.trim() ??
          messageText.match(/([A-Za-zÀ-ÿ ]+?)\s+sono\s+io/i)?.[1]?.trim() ??
          null;
        return { ...base, intent: "census_update", senderHouseholdHint: senderClaim };
      }
      if (lower.includes("tetrapak") || lower.includes("dove")) {
        return { ...base, intent: "waste_question", wasteItemQuery: messageText };
      }
      if (lower.includes("aggiorna il regolamento")) {
        return {
          ...base,
          intent: "update_regulation",
          regulationText: messageText,
        };
      }
      if (lower.includes("tutto il regolamento") || lower.includes("regolamento completo")) {
        return { ...base, intent: "regulation_full" };
      }
      if (lower.includes("mostra il regolamento") || lower.includes("riassumi il regolamento")) {
        return { ...base, intent: "regulation_summary" };
      }
      if (lower.includes("imposta il comune")) {
        return { ...base, intent: "update_municipality", municipalityName: "Verona (AMIA)" };
      }
      if (lower.includes("quanti nuclei") || lower.includes("stato censimento")) {
        return { ...base, intent: "census_status" };
      }
      if (lower.includes("avvia il censimento")) {
        return { ...base, intent: "start_census" };
      }
      if (lower.includes("quando passa la carta")) {
        return { ...base, intent: "next_shift", binFilter: "carta" };
      }
      if (lower.includes("prossimo turno")) {
        return { ...base, intent: "next_shift" };
      }
      const addExtMatch = messageText.match(
        /(?:aggiungi|inserisci)\s+(.+?)\s+al calendario/i
      );
      if (addExtMatch && !lower.includes("aggiungimi")) {
        return {
          ...base,
          intent: "add_external_household",
          targetHouseholdHint: addExtMatch[1]!.trim(),
        };
      }
      const remExtMatch = messageText.match(
        /(?:rimuovi|togli)\s+(.+?)\s+(?:dal calendario|dai turni)/i
      );
      if (remExtMatch && !lower.includes("toglimi")) {
        return {
          ...base,
          intent: "remove_household",
          targetHouseholdHint: remExtMatch[1]!.trim(),
        };
      }
      if (
        lower.includes("rimosso dal calendario") ||
        lower.includes("toglimi dai turni") ||
        lower.includes("non partecipo più") ||
        lower.includes("aggiungimi al calendario") ||
        lower.includes("partecipo di nuovo") ||
        lower.includes("partecipo") ||
        context?.onboardingState === "census_in_progress"
      ) {
        return { ...base, intent: "census_update" };
      }
      if (lower.includes("comune di milano") && lower.includes("plastica")) {
        return { ...base, intent: "municipal_schedule" };
      }
      if (lower.includes("confermo") && context?.onboardingState === "awaiting_schedule_confirm") {
        return { ...base, intent: "confirm_schedule" };
      }
      if (lower.includes("ciao")) {
        return {
          ...base,
          intent: "chat",
          conversationalReply: `Ciao! Sono attivo per ${context?.groupName ?? "il condominio"}.`,
        };
      }
      return { ...base, intent: "today_shift" };
    },
  };
}

describe("EcoTurni Zero-Admin End-to-End Flow", () => {
  let repo: CondoRepository;
  let adapter: MockAdapter;
  let orchestrator: BotOrchestrator;

  beforeEach(() => {
    repo = new CondoRepository(createInMemoryD1());
    adapter = new MockAdapter();
    orchestrator = new BotOrchestrator(repo, createMockLLM(), {
      defaultTimezone: "Europe/Rome",
      defaultReminderTime: "09:00",
      publicBaseUrl: "https://ecoturni.example.com",
      censusDmsPerTick: 2,
    });
  });

  it("runs automatic census, merges couples into ONE household, excludes exempt members, generates calendar & supports swaps", async () => {
    const fixedNow = new Date("2026-01-05T09:15:00Z"); // Monday 10:15 Europe/Rome

    // 1. Bot joins WhatsApp group with 4 humans + 1 bot
    await orchestrator.handleEvent(
      {
        type: "group_joined",
        channel: "whatsapp",
        eventId: "evt-join-1",
        chatId: "120363001@g.us",
        chatName: "Condominio Via Roma",
        participants: [
          { externalUserId: "393330001@s.whatsapp.net", displayName: "Marco Rossi" },
          { externalUserId: "393330002@s.whatsapp.net", displayName: "Giulia Bianchi" },
          { externalUserId: "393330003@s.whatsapp.net", displayName: "Anna Verdi" },
          { externalUserId: "393330004@s.whatsapp.net", displayName: "Carlo Proprietario" },
          { externalUserId: "393000999@s.whatsapp.net", displayName: "EcoTurni", isBot: true },
        ],
        timestampIso: fixedNow.toISOString(),
      },
      adapter,
      fixedNow
    );

    expect(adapter.groupMessages).toHaveLength(1);
    expect(adapter.groupMessages[0]?.text).toContain("4 membri rilevati");

    // 2. Normal unmentioned group chatter MUST be ignored (zero spam / zero LLM cost)
    await orchestrator.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "evt-chatter",
        chatId: "120363001@g.us",
        isGroup: true,
        senderId: "393330001@s.whatsapp.net",
        senderName: "Marco Rossi",
        text: "Buongiorno vicini!",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: fixedNow.toISOString(),
      },
      adapter,
      fixedNow
    );
    expect(adapter.groupMessages).toHaveLength(1);

    // 3. Cron tick sends staggered anti-spam DMs (max 2 per tick!)
    const tick1 = await orchestrator.runScheduledTick(() => adapter, fixedNow);
    expect(tick1.censusDmsSent).toBe(2);
    expect(adapter.directMessages).toHaveLength(2);

    // 4. Marco replies in DM saying he & Giulia share Int. 4 -> merges BOTH into 1 household!
    await orchestrator.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "evt-dm-marco",
        chatId: "393330001@s.whatsapp.net",
        isGroup: false,
        senderId: "393330001@s.whatsapp.net",
        senderName: "Marco Rossi",
        text: "Io e Giulia Bianchi stiamo insieme all'interno 4, i turni li faccio io",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: fixedNow.toISOString(),
      },
      adapter,
      fixedNow
    );

    // 5. Carlo replies in DM that he is exempt
    await orchestrator.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "evt-dm-carlo",
        chatId: "393330004@s.whatsapp.net",
        isGroup: false,
        senderId: "393330004@s.whatsapp.net",
        senderName: "Carlo Proprietario",
        text: "non partecipo",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: fixedNow.toISOString(),
      },
      adapter,
      fixedNow
    );

    // 6. Anna replies directly in the group via @mention (hybrid flow!) -> completes census!
    await orchestrator.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "evt-grp-anna",
        chatId: "120363001@g.us",
        isGroup: true,
        senderId: "393330003@s.whatsapp.net",
        senderName: "Anna Verdi",
        text: "partecipo",
        isMentioningBot: true,
        isReplyToBot: false,
        timestampIso: fixedNow.toISOString(),
      },
      adapter,
      fixedNow
    );

    const group = await repo.getGroupByExternalChat("whatsapp", "120363001@g.us");
    expect(group?.onboardingState).toBe("awaiting_schedule");

    const households = await repo.listHouseholds(group!.id);
    // 4 residents -> 2 active households (Marco&Giulia merged into 1, Anna solo; Carlo exempt)
    expect(households.filter((h) => h.participates)).toHaveLength(2);

    // 7. Anna uploads municipal calendar text/flyer -> bot previews -> group sends /confermo
    await orchestrator.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "evt-sched",
        chatId: "120363001@g.us",
        isGroup: true,
        senderId: "393330003@s.whatsapp.net",
        senderName: "Anna Verdi",
        text: "Comune di Milano: plastica lunedi, carta giovedi",
        isMentioningBot: true,
        isReplyToBot: false,
        timestampIso: fixedNow.toISOString(),
      },
      adapter,
      fixedNow
    );

    await orchestrator.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "evt-confirm",
        chatId: "120363001@g.us",
        isGroup: true,
        senderId: "393330003@s.whatsapp.net",
        senderName: "Anna Verdi",
        text: "/confermo",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: fixedNow.toISOString(),
      },
      adapter,
      fixedNow
    );

    const activeGroup = await repo.getGroupByExternalChat("whatsapp", "120363001@g.us");
    expect(activeGroup?.onboardingState).toBe("active");
    expect(activeGroup?.municipality).toBe("Milano");

    // 8. Cron tick sends today's reminder ONCE (deduplicated on second tick!)
    const tick2 = await orchestrator.runScheduledTick(() => adapter, fixedNow);
    expect(tick2.remindersSent).toBe(1);
    const tick3 = await orchestrator.runScheduledTick(() => adapter, fixedNow);
    expect(tick3.remindersSent).toBe(0);

    // 9. Natural-language swap request by Marco -> accepted by Anna -> shifts swapped atomically!
    const beforeShifts = await repo.listUpcomingShifts(activeGroup!.id, "2026-01-05", 4);
    const week1OwnerBefore = beforeShifts[0]!.householdId;
    const week2OwnerBefore = beforeShifts[2]!.householdId;
    expect(week1OwnerBefore).not.toBe(week2OwnerBefore);

    await orchestrator.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "evt-swap-req",
        chatId: "120363001@g.us",
        isGroup: true,
        senderId: "393330001@s.whatsapp.net",
        senderName: "Marco Rossi",
        text: "Questa settimana sono via, posso scambiare turno?",
        isMentioningBot: true,
        isReplyToBot: false,
        timestampIso: fixedNow.toISOString(),
      },
      adapter,
      fixedNow
    );

    await orchestrator.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "evt-swap-acc",
        chatId: "120363001@g.us",
        isGroup: true,
        senderId: "393330003@s.whatsapp.net",
        senderName: "Anna Verdi",
        text: "accetto",
        isMentioningBot: true,
        isReplyToBot: false,
        timestampIso: fixedNow.toISOString(),
      },
      adapter,
      fixedNow
    );

    const afterShifts = await repo.listUpcomingShifts(activeGroup!.id, "2026-01-05", 4);
    expect(afterShifts[0]!.householdId).toBe(week2OwnerBefore);
    expect(afterShifts[2]!.householdId).toBe(week1OwnerBefore);

    // 10. AI Waste classification grounded in local municipal rules
    await orchestrator.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "evt-dove",
        chatId: "120363001@g.us",
        isGroup: true,
        senderId: "393330001@s.whatsapp.net",
        senderName: "Marco Rossi",
        text: "/dove tetrapak",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: fixedNow.toISOString(),
      },
      adapter,
      fixedNow
    );
    expect(adapter.groupMessages[adapter.groupMessages.length - 1]?.text).toContain("Tetra Pak");
  });

  it("signs and verifies HMAC-SHA256 bridge payloads and escapes HTML on public web calendar", async () => {
    const payload = JSON.stringify({ type: "message", channel: "whatsapp" });
    const sig = await signHmacSha256("super-secret", payload);
    expect(await verifyHmacSha256("super-secret", payload, sig)).toBe(true);
    expect(await verifyHmacSha256("super-secret", payload, "sha256=bad")).toBe(false);

    const html = renderCalendarHtml({
      group: {
        id: "g-1",
        channel: "whatsapp",
        externalChatId: "123@g.us",
        name: "Condo <script>alert(1)</script>",
        publicToken: "abc",
        municipality: "Milano",
        timezone: "Europe/Rome",
        reminderTime: "09:00",
        onboardingState: "active",
        pendingScheduleJson: null,
        pendingActionJson: null,
        wasteRulesText: null,
        wasteRulesSummary: null,
        lastReminderDate: null,
      },
      households: [],
      shifts: [],
      icsUrl: "https://example.com/c/abc.ics",
    });
    const scripts = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) ?? [];
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain("document.getElementById('print-btn')?.addEventListener('click'");
    expect(html).not.toContain('onclick="window.print()"');
    expect(html).toContain("&lt;script&gt;");
  });

  it("auto-accepts an unmentioned group PDF in awaiting_schedule while ignoring normal chatter", async () => {
    const adapter = new MockAdapter();
    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100999",
      name: "EcoTurni Test",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    await repo.updateGroupOnboarding(group.id, { onboardingState: "awaiting_schedule" });

    // Normal unmentioned chatter must stay ignored
    await orchestrator.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "evt-chat",
        chatId: "-100999",
        chatName: "EcoTurni Test",
        isGroup: true,
        senderId: "1001",
        senderName: "Mario",
        text: "buongiorno a tutti come va",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: "2026-01-05T08:00:00.000Z",
      },
      adapter
    );
    expect(adapter.groupMessages).toHaveLength(0);
    expect((await repo.getGroupById(group.id))?.onboardingState).toBe("awaiting_schedule");

    // Unmentioned PDF upload in awaiting_schedule must be extracted and staged
    await orchestrator.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "evt-pdf",
        chatId: "-100999",
        chatName: "EcoTurni Test",
        isGroup: true,
        senderId: "1001",
        senderName: "Mario",
        text: "Calendario attuale",
        isMentioningBot: false,
        isReplyToBot: false,
        media: {
          kind: "document",
          mimeType: "application/pdf",
          dataBase64: "JVBERi0xLjQK",
          filename: "calendario.pdf",
        },
        timestampIso: "2026-01-05T08:01:00.000Z",
      },
      adapter
    );
    expect((await repo.getGroupById(group.id))?.onboardingState).toBe(
      "awaiting_schedule_confirm"
    );
    expect(adapter.groupMessages).toHaveLength(1);
    expect(adapter.groupMessages[0]?.text).toContain("Milano");
  });

  it("blocks a PDF sent in DM for privacy during awaiting_schedule without modifying group state", async () => {
    const adapter = new MockAdapter();
    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100888",
      name: "EcoTurni DM",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    await repo.upsertParticipants(group.id, [
      { externalUserId: "2001", displayName: "Giulia" },
    ]);
    await repo.updateGroupOnboarding(group.id, { onboardingState: "awaiting_schedule" });
    const member = await repo.getMemberByExternalUser(group.id, "2001");
    const hh = await repo.createHousehold({
      groupId: group.id,
      label: "Giulia",
      participates: true,
    });
    await repo.assignMemberToHousehold({
      memberId: member!.id,
      householdId: hh.id,
      participates: true,
      isPrimaryContact: true,
      censusStatus: "confirmed",
    });

    await orchestrator.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "evt-dm-pdf",
        chatId: "2001",
        isGroup: false,
        senderId: "2001",
        senderName: "Giulia",
        text: "Calendario attuale",
        isMentioningBot: false,
        isReplyToBot: false,
        media: {
          kind: "document",
          mimeType: "application/pdf",
          dataBase64: "JVBERi0xLjQK",
          filename: "calendario.pdf",
        },
        timestampIso: "2026-01-05T08:02:00.000Z",
      },
      adapter
    );

    expect((await repo.getGroupById(group.id))?.onboardingState).toBe(
      "awaiting_schedule"
    );
    expect(adapter.directMessages).toHaveLength(1);
    expect(adapter.directMessages[0]?.text).toContain("chat privata");
    expect(adapter.directMessages[0]?.text).toContain("privacy");
    expect(adapter.directMessages[0]?.text).not.toContain("Milano");
    expect(adapter.directMessages[0]?.text).not.toContain("EcoTurni DM");
  });

  it("routes waste questions during awaiting_schedule to classifyWasteItem instead of extractMunicipalSchedule", async () => {
    const adapter = new MockAdapter();
    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100777",
      name: "EcoTurni Waste Q&A",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    await repo.updateGroupOnboarding(group.id, { onboardingState: "awaiting_schedule" });

    await orchestrator.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "evt-waste-q",
        chatId: "-100777",
        chatName: "EcoTurni Waste Q&A",
        isGroup: true,
        senderId: "3001",
        senderName: "Luca",
        text: "Dove posso buttare il bicchiere di carta?",
        isMentioningBot: true,
        isReplyToBot: false,
        timestampIso: "2026-01-05T08:03:00.000Z",
      },
      adapter
    );

    expect((await repo.getGroupById(group.id))?.onboardingState).toBe(
      "awaiting_schedule"
    );
    expect(adapter.groupMessages).toHaveLength(1);
    expect(adapter.groupMessages[0]?.text).toContain("regole locali");
  });

  it("supports /comune and /regolamento text updates only after explicit confirmation without altering active onboarding state", async () => {
    const adapter = new MockAdapter();
    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100666",
      name: "EcoTurni Regolamento",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    await repo.updateGroupOnboarding(group.id, { onboardingState: "active" });

    // 1. /comune stages confirmation without mutating D1 yet
    await orchestrator.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "evt-comune",
        chatId: "-100666",
        isGroup: true,
        senderId: "4001",
        senderName: "Elena",
        text: "/comune Verona (AMIA)",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: "2026-01-05T08:04:00.000Z",
      },
      adapter
    );

    const stagedMuni = await repo.getGroupById(group.id);
    expect(stagedMuni?.municipality).toBeNull();
    expect(stagedMuni?.pendingActionJson).toContain("update_municipality");
    expect(adapter.groupMessages[0]?.text).toContain("Conferma cambio comune");

    // Confirm /comune
    await orchestrator.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "evt-comune-confirm",
        chatId: "-100666",
        isGroup: true,
        senderId: "4001",
        senderName: "Elena",
        text: "/confermo",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: "2026-01-05T08:04:30.000Z",
      },
      adapter
    );
    expect((await repo.getGroupById(group.id))?.municipality).toBe("Verona (AMIA)");
    expect((await repo.getGroupById(group.id))?.pendingActionJson).toBeNull();

    // 2. /regolamento stages confirmation without mutating D1 yet
    await orchestrator.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "evt-reg-text",
        chatId: "-100666",
        isGroup: true,
        senderId: "4001",
        senderName: "Elena",
        text: "/regolamento Tubetto dentifricio vuoto va nella plastica/metalli.",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: "2026-01-05T08:05:00.000Z",
      },
      adapter
    );

    const stagedReg = await repo.getGroupById(group.id);
    expect(stagedReg?.wasteRulesText).toBeNull();
    expect(stagedReg?.pendingActionJson).toContain("update_regulation");
    expect(adapter.groupMessages[2]?.text).toContain("Conferma aggiornamento regolamento");

    // Confirm /regolamento
    await orchestrator.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "evt-reg-confirm",
        chatId: "-100666",
        isGroup: true,
        senderId: "4001",
        senderName: "Elena",
        text: "/confermo",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: "2026-01-05T08:05:30.000Z",
      },
      adapter
    );

    const updated = await repo.getGroupById(group.id);
    expect(updated?.onboardingState).toBe("active");
    expect(updated?.municipality).toBe("Verona (AMIA)");
    expect(updated?.wasteRulesText).toContain("Tubetto dentifricio vuoto");
    expect(updated?.pendingActionJson).toBeNull();
    expect(adapter.groupMessages).toHaveLength(4);
  });

  it("stages a PDF with regulation caption for confirmation before saving without overwriting active schedule", async () => {
    const adapter = new MockAdapter();
    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100555",
      name: "EcoTurni Reg PDF",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    await repo.updateGroupOnboarding(group.id, { onboardingState: "active" });

    await orchestrator.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "evt-reg-pdf",
        chatId: "-100555",
        isGroup: true,
        senderId: "4002",
        senderName: "Marco",
        text: "Dizionario rifiuti AMIA Verona",
        isMentioningBot: true,
        isReplyToBot: false,
        media: {
          kind: "document",
          mimeType: "application/pdf",
          dataBase64: "JVBERi0xLjQK",
          filename: "Dizionario_AMIA_2025_V1.pdf",
        },
        timestampIso: "2026-01-05T08:06:00.000Z",
      },
      adapter
    );

    const staged = await repo.getGroupById(group.id);
    expect(staged?.onboardingState).toBe("active");
    expect(staged?.municipality).toBeNull();
    expect(staged?.wasteRulesText).toBeNull();
    expect(staged?.pendingScheduleJson).toBeNull();
    expect(staged?.pendingActionJson).toContain("update_regulation");
    expect(adapter.groupMessages[0]?.text).toContain("Conferma aggiornamento regolamento");
    expect(adapter.groupMessages[0]?.text).toContain("Verona (AMIA)");

    // Confirm via natural language
    await orchestrator.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "evt-reg-pdf-confirm",
        chatId: "-100555",
        isGroup: true,
        senderId: "4002",
        senderName: "Marco",
        text: "Sì, confermo",
        isMentioningBot: true,
        isReplyToBot: false,
        timestampIso: "2026-01-05T08:06:30.000Z",
      },
      adapter
    );

    const updated = await repo.getGroupById(group.id);
    expect(updated?.onboardingState).toBe("active");
    expect(updated?.municipality).toBe("Verona (AMIA)");
    expect(updated?.wasteRulesText).toContain("Multi Plastica e Metalli");
    expect(updated?.pendingScheduleJson).toBeNull();
    expect(updated?.pendingActionJson).toBeNull();
    expect(adapter.groupMessages[1]?.text).toContain("Verona (AMIA)");
  });

  it("calls classifyWasteItem directly without parseUserIntent when replying to a photo with 'dove posso buttarlo?'", async () => {
    const adapter = new MockAdapter();
    let parseIntentCalls = 0;
    let classifyCalls = 0;
    let capturedMediaKind: string | undefined;
    const baseLlm = createMockLLM();
    const spyLlm: LLMClient = {
      ...baseLlm,
      async parseUserIntent(params) {
        parseIntentCalls += 1;
        return baseLlm.parseUserIntent(params);
      },
      async classifyWasteItem(params) {
        classifyCalls += 1;
        capturedMediaKind = params.media?.kind;
        return "Multi Plastica e Metalli (AMIA Verona 2025).";
      },
    };
    const spyOrchestrator = new BotOrchestrator(repo, spyLlm, {
      defaultTimezone: "Europe/Rome",
      defaultReminderTime: "09:00",
      publicBaseUrl: "https://ecoturni.example.com",
      censusDmsPerTick: 2,
    });

    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100777",
      name: "EcoTurni Foto Test",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    await repo.updateGroupOnboarding(group.id, {
      onboardingState: "active",
      municipality: "Verona (AMIA)",
    });

    await spyOrchestrator.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "evt-waste-photo",
        chatId: "-100777",
        isGroup: true,
        senderId: "5001",
        senderName: "V",
        text: "dove posso buttarlo?",
        isMentioningBot: true,
        isReplyToBot: false,
        media: {
          kind: "image",
          mimeType: "image/jpeg",
          dataBase64: "AQID",
          filename: "photo.jpg",
        },
        timestampIso: "2026-12-25T22:42:37.000Z",
      },
      adapter
    );

    expect(parseIntentCalls).toBe(0);
    expect(classifyCalls).toBe(1);
    expect(capturedMediaKind).toBe("image");
    expect(adapter.groupMessages[0]?.text).toContain("Multi Plastica e Metalli");
  });

  it("keeps parseUserIntent text-only when an active user sends an image with non-waste text", async () => {
    const adapter = new MockAdapter();
    const capturedIntentCalls: Array<Parameters<LLMClient["parseUserIntent"]>[0]> = [];
    const baseLlm = createMockLLM();
    const spyLlm: LLMClient = {
      ...baseLlm,
      async parseUserIntent(params) {
        capturedIntentCalls.push(params);
        return {
          intent: "help",
          targetHouseholdHint: null,
          wasteItemQuery: null,
          binFilter: null,
          targetDateIso: null,
          municipalityName: null,
          regulationText: null,
          conversationalReply: null,
        };
      },
    };
    const spyOrchestrator = new BotOrchestrator(repo, spyLlm, {
      defaultTimezone: "Europe/Rome",
      defaultReminderTime: "09:00",
      publicBaseUrl: "https://ecoturni.example.com",
      censusDmsPerTick: 2,
    });

    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100888",
      name: "EcoTurni Intent Text Only",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    await repo.updateGroupOnboarding(group.id, { onboardingState: "active" });

    await spyOrchestrator.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "evt-non-waste-photo",
        chatId: "-100888",
        isGroup: true,
        senderId: "5002",
        senderName: "Marco",
        text: "scambio il mio turno",
        isMentioningBot: true,
        isReplyToBot: false,
        media: {
          kind: "image",
          mimeType: "image/jpeg",
          dataBase64: "AQID",
          filename: "photo.jpg",
        },
        timestampIso: "2026-12-25T22:45:00.000Z",
      },
      adapter
    );

    expect(capturedIntentCalls).toHaveLength(1);
    expect(capturedIntentCalls[0]?.hasMedia).toBe(true);
    expect(capturedIntentCalls[0]?.mediaKind).toBe("image");
    expect(capturedIntentCalls[0]?.media).toBeUndefined();
  });

  it("returns full untruncated regulation for /regolamento completo, /regolamento tutto, and 'leggi tutto il regolamento' without calling LLM or overwriting D1", async () => {
    const adapter = new MockAdapter();
    let parseIntentCalls = 0;
    let summarizeCalls = 0;
    const baseLlm = createMockLLM();
    const spyLlm: LLMClient = {
      ...baseLlm,
      async parseUserIntent(params) {
        parseIntentCalls += 1;
        return baseLlm.parseUserIntent(params);
      },
      async summarizeWasteRegulation(params) {
        summarizeCalls += 1;
        return baseLlm.summarizeWasteRegulation(params);
      },
    };
    const spyOrchestrator = new BotOrchestrator(repo, spyLlm, {
      defaultTimezone: "Europe/Rome",
      defaultReminderTime: "09:00",
      publicBaseUrl: "https://ecoturni.example.com",
      censusDmsPerTick: 2,
    });

    const longRules = [
      "- CARTA: " + "giornali, riviste, scatole di cartone, ".repeat(15),
      "- PLASTICA: " + "bottiglie, flaconi, tubetto dentifricio vuoto, ".repeat(15),
      "- SECCO_FINALE: bicchieri di vetro e scontrini termici.",
    ].join("\n");
    expect(longRules.length).toBeGreaterThan(1200);

    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100991",
      name: "EcoTurni Full Reg",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    await repo.updateGroupOnboarding(group.id, {
      onboardingState: "active",
      municipality: "Verona (AMIA)",
      wasteRulesText: longRules,
    });

    for (const [idx, text] of [
      "/regolamento completo",
      "/regolamento tutto",
      "leggi tutto il regolamento",
    ].entries()) {
      await spyOrchestrator.handleEvent(
        {
          type: "message",
          channel: "telegram",
          eventId: `evt-full-reg-${idx}`,
          chatId: "-100991",
          isGroup: true,
          senderId: "6001",
          senderName: "V",
          text,
          isMentioningBot: idx === 2,
          isReplyToBot: false,
          timestampIso: "2026-12-26T07:40:00.000Z",
        },
        adapter
      );
    }

    expect(parseIntentCalls).toBe(1);
    expect(summarizeCalls).toBe(0);
    expect(adapter.groupMessages).toHaveLength(3);
    for (const msg of adapter.groupMessages) {
      expect(msg.text).toContain("SECCO_FINALE: bicchieri di vetro e scontrini termici.");
      expect(msg.text).toContain("*/regolamento*");
      expect(msg.text).toContain(`https://ecoturni.example.com/c/${group.publicToken}`);
    }
    const stored = await repo.getGroupById(group.id);
    expect(stored?.wasteRulesText).toBe(longRules);
  });

  it("defaults /regolamento to cached summary, guards accidental overwrites, and invalidates cache on /regolamento aggiorna", async () => {
    const adapter = new MockAdapter();
    let summarizeCalls = 0;
    const baseLlm = createMockLLM();
    const spyLlm: LLMClient = {
      ...baseLlm,
      async summarizeWasteRegulation(params) {
        summarizeCalls += 1;
        return baseLlm.summarizeWasteRegulation(params);
      },
    };
    const spyOrchestrator = new BotOrchestrator(repo, spyLlm, {
      defaultTimezone: "Europe/Rome",
      defaultReminderTime: "09:00",
      publicBaseUrl: "https://ecoturni.example.com",
      censusDmsPerTick: 2,
    });

    const originalRules = "CARTA: scatole.\nPLASTICA: tubetto dentifricio vuoto.\nSECCO: scontrini.";
    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100992",
      name: "EcoTurni Summary Reg",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    await repo.updateGroupOnboarding(group.id, {
      onboardingState: "active",
      municipality: "Verona (AMIA)",
      wasteRulesText: originalRules,
    });

    for (const [idx, text] of [
      "/regolamento",
      "/regolamento sintesi",
      "mostra il regolamento",
      "riassumi il regolamento",
    ].entries()) {
      await spyOrchestrator.handleEvent(
        {
          type: "message",
          channel: "telegram",
          eventId: `evt-sum-${idx}`,
          chatId: "-100992",
          isGroup: true,
          senderId: "6002",
          senderName: "V",
          text,
          isMentioningBot: idx >= 2,
          isReplyToBot: false,
          timestampIso: `2026-12-26T07:4${idx}:00.000Z`,
        },
        adapter
      );
    }

    expect(summarizeCalls).toBe(1);
    expect(adapter.groupMessages).toHaveLength(4);
    for (const msg of adapter.groupMessages) {
      expect(msg.text).toContain("Sintesi compatta per Verona (AMIA)");
      expect(msg.text).toContain("/regolamento completo");
    }

    // Accidental short text or leftover @botUsername must NOT overwrite D1
    await spyOrchestrator.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "evt-sum-mention",
        chatId: "-100992",
        isGroup: true,
        senderId: "6002",
        senderName: "V",
        text: "/regolamento sintesi @ecoturni_bot",
        isMentioningBot: true,
        isReplyToBot: false,
        timestampIso: "2026-12-26T07:46:00.000Z",
      },
      adapter
    );
    await spyOrchestrator.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "evt-guard-short",
        chatId: "-100992",
        isGroup: true,
        senderId: "6002",
        senderName: "V",
        text: "/regolamento prova breve",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: "2026-12-26T07:46:30.000Z",
      },
      adapter
    );

    expect(summarizeCalls).toBe(1);
    expect((await repo.getGroupById(group.id))?.wasteRulesText).toBe(originalRules);
    expect(adapter.groupMessages[5]?.text).toContain("/regolamento aggiorna");

    // Explicit aggiorna MUST stage pendingActionJson first without overwriting D1 or clearing cache
    const updatedRules = "CARTA: solo cartone pulito.\nPLASTICA: solo bottiglie.";
    await spyOrchestrator.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "evt-explicit-update",
        chatId: "-100992",
        isGroup: true,
        senderId: "6002",
        senderName: "V",
        text: `/regolamento aggiorna ${updatedRules}`,
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: "2026-12-26T07:47:00.000Z",
      },
      adapter
    );

    const stagedUpdate = await repo.getGroupById(group.id);
    expect(stagedUpdate?.wasteRulesText).toBe(originalRules);
    expect(stagedUpdate?.wasteRulesSummary).not.toBeNull();
    expect(stagedUpdate?.pendingActionJson).toContain("update_regulation");
    expect(adapter.groupMessages.at(-1)?.text).toContain("Conferma aggiornamento regolamento");

    await spyOrchestrator.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "evt-explicit-update-confirm",
        chatId: "-100992",
        isGroup: true,
        senderId: "6002",
        senderName: "V",
        text: "/confermo",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: "2026-12-26T07:47:30.000Z",
      },
      adapter
    );

    const afterUpdate = await repo.getGroupById(group.id);
    expect(afterUpdate?.wasteRulesText).toBe(updatedRules);
    expect(afterUpdate?.wasteRulesSummary).toBeNull();
    expect(afterUpdate?.pendingActionJson).toBeNull();
  });

  it("routes all natural-language actions via parseUserIntent with real context while executing slash commands deterministically in group and DM", async () => {
    const adapter = new MockAdapter();
    let parseIntentCalls = 0;
    let lastContext: Parameters<LLMClient["parseUserIntent"]>[0]["context"];
    const baseLlm = createMockLLM();
    const spyLlm: LLMClient = {
      ...baseLlm,
      async parseUserIntent(params) {
        parseIntentCalls += 1;
        lastContext = params.context;
        return baseLlm.parseUserIntent(params);
      },
    };
    const spyOrchestrator = new BotOrchestrator(repo, spyLlm, {
      defaultTimezone: "Europe/Rome",
      defaultReminderTime: "09:00",
      publicBaseUrl: "https://ecoturni.example.com",
      censusDmsPerTick: 2,
    });

    const fixedNow = new Date("2026-12-26T12:00:00Z"); // Saturday
    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100993",
      name: "EcoTurni NLU",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    await repo.updateGroupOnboarding(group.id, { onboardingState: "active" });
    await repo.upsertParticipants(group.id, [
      { externalUserId: "7001", displayName: "Marco" },
    ]);
    const member = await repo.getMemberByExternalUser(group.id, "7001");
    const hh = await repo.createHousehold({
      groupId: group.id,
      label: "Famiglia Rossi",
      participates: true,
    });
    await repo.assignMemberToHousehold({
      memberId: member!.id,
      householdId: hh.id,
      participates: true,
      isPrimaryContact: true,
      censusStatus: "confirmed",
    });
    await repo.replaceFutureShifts(group.id, "2026-12-28", [
      {
        groupId: group.id,
        shiftDate: "2026-12-28",
        binName: "plastica",
        householdId: hh.id,
        status: "scheduled",
        note: null,
      },
      {
        groupId: group.id,
        shiftDate: "2026-12-29",
        binName: "carta",
        householdId: hh.id,
        status: "scheduled",
        note: null,
      },
    ]);

    const sendGroup = (id: string, text: string, isMentioningBot = false) =>
      spyOrchestrator.handleEvent(
        {
          type: "message",
          channel: "telegram",
          eventId: id,
          chatId: "-100993",
          chatName: "EcoTurni NLU",
          isGroup: true,
          senderId: "7001",
          senderName: "Marco",
          text,
          isMentioningBot,
          isReplyToBot: false,
          timestampIso: fixedNow.toISOString(),
        },
        adapter,
        fixedNow
      );

    // 1. Slash commands in group MUST execute deterministically with zero parseUserIntent calls
    for (const cmd of ["/oggi", "/prossimi", "/calendario", "/nuclei"]) {
      await sendGroup(`cmd-${cmd}`, cmd);
    }
    // 2. Group slash commands in DM MUST be deterministically blocked for privacy with zero parseUserIntent calls
    await spyOrchestrator.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "dm-oggi",
        chatId: "7001",
        isGroup: false,
        senderId: "7001",
        senderName: "Marco",
        text: "/oggi",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: fixedNow.toISOString(),
      },
      adapter,
      fixedNow
    );
    expect(parseIntentCalls).toBe(0);
    expect(adapter.groupMessages[0]?.text).toContain("Lunedì 28/12/2026");
    expect(adapter.directMessages[0]?.text).toContain("chat privata");
    expect(adapter.directMessages[0]?.text).not.toContain("Lunedì 28/12/2026");
    expect(adapter.directMessages[0]?.text).not.toContain("Famiglia Rossi");

    // 3. Natural language: next shift
    await sendGroup("nl-next", "A chi tocca il prossimo turno?", true);
    expect(parseIntentCalls).toBe(1);
    expect(lastContext?.activeHouseholds).toEqual(["Famiglia Rossi"]);
    expect(lastContext?.upcomingShiftsSummary[0]).toContain("Lunedì 28/12/2026: plastica (Famiglia Rossi)");
    expect(adapter.groupMessages.at(-1)?.text).toContain("Lunedì 28/12/2026");
    expect(adapter.groupMessages.at(-1)?.text).toContain("plastica");
    expect(adapter.groupMessages.at(-1)?.text).toContain("Famiglia Rossi");

    // 4. Natural language: next shift filtered by bin
    await sendGroup("nl-carta", "Quando passa la carta?", true);
    expect(parseIntentCalls).toBe(2);
    expect(adapter.groupMessages.at(-1)?.text).toContain("Martedì 29/12/2026");
    expect(adapter.groupMessages.at(-1)?.text).toContain("carta");

    // 5. Natural language: update municipality MUST stage first, then confirm
    await sendGroup("nl-comune", "Imposta il comune a Verona (AMIA)", true);
    expect((await repo.getGroupById(group.id))?.municipality).toBeNull();
    expect((await repo.getGroupById(group.id))?.pendingActionJson).toContain("update_municipality");
    expect(adapter.groupMessages.at(-1)?.text).toContain("Conferma cambio comune");

    await sendGroup("nl-comune-confirm", "Sì, confermo", true);
    expect(lastContext?.pendingActionSummary).toContain("Verona (AMIA)");
    expect((await repo.getGroupById(group.id))?.municipality).toBe("Verona (AMIA)");
    expect((await repo.getGroupById(group.id))?.pendingActionJson).toBeNull();
    expect(adapter.groupMessages.at(-1)?.text).toContain("Verona (AMIA)");

    // 6. Natural language: census status
    await sendGroup("nl-nuclei", "Quanti nuclei siamo?", true);
    expect(adapter.groupMessages.at(-1)?.text).toContain("Famiglia Rossi");

    // 7. Natural language: casual chat (must NOT spam /aiuto menu)
    await sendGroup("nl-chat", "Ciao!", true);
    expect(adapter.groupMessages.at(-1)?.text).toContain("Ciao! Sono attivo per EcoTurni NLU.");
    expect(adapter.groupMessages.at(-1)?.text).not.toContain("/inizia");

    // 8. Bare empty mention (must respond warmly without /aiuto wall)
    const callsBeforeBare = parseIntentCalls;
    await sendGroup("nl-bare", "", true);
    expect(parseIntentCalls).toBe(callsBeforeBare);
    expect(adapter.groupMessages.at(-1)?.text).toContain("Dimmi pure");
    expect(adapter.groupMessages.at(-1)?.text).not.toContain("/prossimi");

    // 9. Natural language: start census on active group MUST stage first, then confirm
    await sendGroup("nl-census", "Avvia il censimento", true);
    expect((await repo.getGroupById(group.id))?.onboardingState).toBe("active");
    expect((await repo.getGroupById(group.id))?.pendingActionJson).toContain("restart_census");
    expect(adapter.groupMessages.at(-1)?.text).toContain("Conferma riavvio censimento");

    await sendGroup("nl-census-confirm", "Sì, procedi", true);
    expect((await repo.getGroupById(group.id))?.onboardingState).toBe("census_in_progress");
    expect((await repo.getGroupById(group.id))?.pendingActionJson).toBeNull();
  });

  it("cancels staged regulation, municipality, census restart, and active schedule reconfiguration leaving D1 unchanged", async () => {
    const adapter = new MockAdapter();
    const fixedNow = new Date("2026-12-26T12:00:00Z");
    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100994",
      name: "EcoTurni Cancel",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    const originalRules = "CARTA: scatole.\nUMIDO: scarti alimentari.";
    await repo.updateGroupOnboarding(group.id, {
      onboardingState: "active",
      municipality: "Verona (AMIA)",
      wasteRulesText: originalRules,
    });
    const hh = await repo.createHousehold({
      groupId: group.id,
      label: "Famiglia Verdi",
      participates: true,
    });
    await repo.replaceFutureShifts(group.id, "2026-12-28", [
      {
        groupId: group.id,
        shiftDate: "2026-12-28",
        binName: "Organico",
        householdId: hh.id,
        status: "scheduled",
        note: null,
      },
    ]);

    const sendGroup = (id: string, text: string, isMentioningBot = false) =>
      orchestrator.handleEvent(
        {
          type: "message",
          channel: "telegram",
          eventId: id,
          chatId: "-100994",
          chatName: "EcoTurni Cancel",
          isGroup: true,
          senderId: "8001",
          senderName: "Giulia",
          text,
          isMentioningBot,
          isReplyToBot: false,
          timestampIso: fixedNow.toISOString(),
        },
        adapter,
        fixedNow
      );

    // 1. Regulation update -> cancel via /annulla
    await sendGroup("c-reg", "/regolamento aggiorna SOLO SECCO E BASTA");
    expect((await repo.getGroupById(group.id))?.pendingActionJson).toContain("update_regulation");
    await sendGroup("c-reg-no", "/annulla");
    expect((await repo.getGroupById(group.id))?.pendingActionJson).toBeNull();
    expect((await repo.getGroupById(group.id))?.wasteRulesText).toBe(originalRules);

    // 2. Municipality change -> cancel via natural language "no, lascia stare"
    await sendGroup("c-muni", "/comune Roma (AMA)");
    expect((await repo.getGroupById(group.id))?.pendingActionJson).toContain("update_municipality");
    await sendGroup("c-muni-no", "no, lascia stare", true);
    expect((await repo.getGroupById(group.id))?.pendingActionJson).toBeNull();
    expect((await repo.getGroupById(group.id))?.municipality).toBe("Verona (AMIA)");

    // 3. Restart census on active group -> cancel via unmentioned "annulla"
    await sendGroup("c-census", "/inizia");
    expect((await repo.getGroupById(group.id))?.pendingActionJson).toContain("restart_census");
    // Unrelated unmentioned chatter stays ignored
    const countBeforeChatter = adapter.groupMessages.length;
    await sendGroup("c-chatter", "ciao a tutti ci vediamo stasera", false);
    expect(adapter.groupMessages).toHaveLength(countBeforeChatter);
    // Unmentioned "annulla" passes gating and cancels safely
    await sendGroup("c-census-no", "annulla", false);
    expect((await repo.getGroupById(group.id))?.pendingActionJson).toBeNull();
    expect((await repo.getGroupById(group.id))?.onboardingState).toBe("active");

    // 4. Calendar reconfiguration on active group keeps onboardingState='active' while pending
    await sendGroup("c-sched", "Comune di Milano: plastica lunedi, carta giovedi", true);
    const pendingSchedGroup = await repo.getGroupById(group.id);
    expect(pendingSchedGroup?.onboardingState).toBe("active");
    expect(pendingSchedGroup?.pendingScheduleJson).not.toBeNull();
    expect(adapter.groupMessages.at(-1)?.text).toContain("Riconfigurazione Calendario");
    expect(adapter.groupMessages.at(-1)?.text).toContain("/annulla");

    // Cancel preserves original shifts and active state
    await sendGroup("c-sched-no", "/annulla");
    const afterCancel = await repo.getGroupById(group.id);
    expect(afterCancel?.onboardingState).toBe("active");
    expect(afterCancel?.pendingScheduleJson).toBeNull();
    const shiftsAfterCancel = await repo.listUpcomingShifts(group.id, "2026-12-28", 5);
    expect(shiftsAfterCancel).toHaveLength(1);
    expect(shiftsAfterCancel[0]?.binName).toBe("Organico");

    // Re-stage and confirm via unmentioned "confermo" replaces schedule cleanly
    await sendGroup("c-sched-2", "Comune di Milano: plastica lunedi, carta giovedi", true);
    expect((await repo.getGroupById(group.id))?.onboardingState).toBe("active");
    await sendGroup("c-sched-yes", "confermo", false);
    const afterConfirm = await repo.getGroupById(group.id);
    expect(afterConfirm?.onboardingState).toBe("active");
    expect(afterConfirm?.pendingScheduleJson).toBeNull();
    expect(afterConfirm?.municipality).toBe("Milano");
    const shiftsAfterConfirm = await repo.listUpcomingShifts(group.id, "2026-12-28", 5);
    expect(shiftsAfterConfirm.some((s) => s.binName === "Plastica")).toBe(true);
  });

  it("handles removal and re-joining on an active calendar with confirmation and deterministic shift regeneration", async () => {
    const adapter = new MockAdapter();
    const fixedNow = new Date("2026-12-28T10:00:00Z"); // Monday (today = 2026-12-28)
    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100995",
      name: "EcoTurni OptOut",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });

    await repo.upsertParticipants(group.id, [
      { externalUserId: "9001", displayName: "Marco" },
      { externalUserId: "9002", displayName: "Anna" },
    ]);
    const marco = await repo.getMemberByExternalUser(group.id, "9001");
    const anna = await repo.getMemberByExternalUser(group.id, "9002");

    const hhMarco = await repo.createHousehold({
      groupId: group.id,
      label: "Marco",
      participates: true,
    });
    const hhAnna = await repo.createHousehold({
      groupId: group.id,
      label: "Anna",
      participates: true,
    });
    await repo.assignMemberToHousehold({
      memberId: marco!.id,
      householdId: hhMarco.id,
      participates: true,
      isPrimaryContact: true,
      censusStatus: "confirmed",
    });
    await repo.assignMemberToHousehold({
      memberId: anna!.id,
      householdId: hhAnna.id,
      participates: true,
      isPrimaryContact: true,
      censusStatus: "confirmed",
    });

    await repo.replaceMunicipalSchedule(
      group.id,
      [
        { weekday: 0, binName: "Plastica", frequency: "weekly" },
        { weekday: 3, binName: "Carta", frequency: "weekly" },
      ],
      []
    );
    await repo.replaceFutureShifts(group.id, "2026-12-28", [
      {
        groupId: group.id,
        shiftDate: "2026-12-28",
        binName: "Plastica",
        householdId: hhMarco.id,
        status: "completed",
        note: null,
      },
      {
        groupId: group.id,
        shiftDate: "2026-12-31",
        binName: "Carta",
        householdId: hhMarco.id,
        status: "scheduled",
        note: null,
      },
      {
        groupId: group.id,
        shiftDate: "2027-01-04",
        binName: "Plastica",
        householdId: hhAnna.id,
        status: "scheduled",
        note: null,
      },
    ]);
    await repo.updateGroupOnboarding(group.id, {
      onboardingState: "active",
      municipality: "Verona",
    });

    const sendAs = (
      id: string,
      userId: string,
      name: string,
      text: string,
      isMentioningBot = true
    ) =>
      orchestrator.handleEvent(
        {
          type: "message",
          channel: "telegram",
          eventId: id,
          chatId: "-100995",
          chatName: "EcoTurni OptOut",
          isGroup: true,
          senderId: userId,
          senderName: name,
          text,
          isMentioningBot,
          isReplyToBot: false,
          timestampIso: fixedNow.toISOString(),
        },
        adapter,
        fixedNow
      );

    // 1. Marco asks to be removed -> stages confirmation without mutating D1
    await sendAs("rem-1", "9001", "Marco", "voglio essere rimosso dal calendario");
    const stagedRem = await repo.getGroupById(group.id);
    expect(stagedRem?.pendingActionJson).toContain("census_update");
    expect((await repo.getMemberByExternalUser(group.id, "9001"))?.censusStatus).toBe(
      "confirmed"
    );
    expect((await repo.listHouseholds(group.id)).filter((h) => h.participates)).toHaveLength(
      2
    );
    expect(adapter.groupMessages.at(-1)?.text).toContain("Conferma rimozione dal calendario");
    expect(adapter.groupMessages.at(-1)?.text).toContain("Marco");

    // 2. Cancel via /annulla leaves everything untouched
    await sendAs("rem-cancel", "9001", "Marco", "/annulla", false);
    expect((await repo.getGroupById(group.id))?.pendingActionJson).toBeNull();
    expect((await repo.listHouseholds(group.id)).filter((h) => h.participates)).toHaveLength(
      2
    );

    // 3. Re-request and confirm -> Marco exempt, household deactivated (row preserved!), future shifts regenerated for Anna only, today's completed shift preserved!
    await sendAs("rem-2", "9001", "Marco", "voglio essere rimosso dal calendario");
    await sendAs("rem-yes", "9001", "Marco", "confermo", false);

    const marcoAfter = await repo.getMemberByExternalUser(group.id, "9001");
    expect(marcoAfter?.censusStatus).toBe("exempt");
    expect(marcoAfter?.householdId).toBeNull();
    const householdsAfter1 = await repo.listHouseholds(group.id);
    expect(householdsAfter1).toHaveLength(2); // row preserved for historical shift FK
    expect(householdsAfter1.find((h) => h.id === hhMarco.id)?.participates).toBe(false);
    expect(householdsAfter1.find((h) => h.id === hhAnna.id)?.participates).toBe(true);

    const todayShiftsAfter = await repo.getShiftsOnDate(group.id, "2026-12-28");
    expect(todayShiftsAfter).toHaveLength(1);
    expect(todayShiftsAfter[0]?.status).toBe("completed");
    expect(todayShiftsAfter[0]?.householdId).toBe(hhMarco.id);

    const futureShiftsAfter1 = await repo.listUpcomingShifts(group.id, "2026-12-29", 10);
    expect(futureShiftsAfter1.length).toBeGreaterThan(0);
    expect(futureShiftsAfter1.every((s) => s.householdId === hhAnna.id)).toBe(true);
    expect(adapter.groupMessages.at(-1)?.text).toContain("Calendario ricalcolato");

    // 4. Last active member (Anna) removes herself -> 1 -> 0 clears future shifts
    await sendAs("rem-anna", "9002", "Anna", "voglio essere rimosso dal calendario");
    await sendAs("rem-anna-yes", "9002", "Anna", "/confermo", false);

    expect((await repo.listHouseholds(group.id)).filter((h) => h.participates)).toHaveLength(
      0
    );
    const futureShiftsAfter2 = await repo.listUpcomingShifts(group.id, "2026-12-29", 10);
    expect(futureShiftsAfter2).toHaveLength(0);
    expect(adapter.groupMessages.at(-1)?.text).toContain("non ci sono più nuclei attivi");

    // 5. Marco re-joins -> 0 -> 1 reactivates his existing household (no duplicate) and regenerates shifts
    await sendAs("rejoin-marco", "9001", "Marco", "partecipo di nuovo");
    expect((await repo.getGroupById(group.id))?.pendingActionJson).toContain("census_update");
    expect(adapter.groupMessages.at(-1)?.text).toContain("Conferma aggiornamento partecipazione");
    await sendAs("rejoin-marco-yes", "9001", "Marco", "/confermo", false);

    const householdsAfterRejoin = await repo.listHouseholds(group.id);
    expect(householdsAfterRejoin).toHaveLength(2); // reused existing household row!
    expect(householdsAfterRejoin.find((h) => h.id === hhMarco.id)?.participates).toBe(true);
    const futureShiftsAfterRejoin = await repo.listUpcomingShifts(group.id, "2026-12-29", 10);
    expect(futureShiftsAfterRejoin.length).toBeGreaterThan(0);
    expect(futureShiftsAfterRejoin.every((s) => s.householdId === hhMarco.id)).toBe(true);
  });

  it("passes real calendarCoverageSummary and collectionRulesSummary to parseUserIntent", async () => {
    const baseLlm = createMockLLM();
    let capturedContext: Parameters<LLMClient["parseUserIntent"]>[0]["context"];
    const llm: LLMClient = {
      ...baseLlm,
      async parseUserIntent(params) {
        capturedContext = params.context;
        return baseLlm.parseUserIntent(params);
      },
    };
    const orchestrator = new BotOrchestrator(repo, llm, {
      defaultTimezone: "Europe/Rome",
      defaultReminderTime: "09:00",
      publicBaseUrl: "https://ecoturni.example.com",
      censusDmsPerTick: 3,
    });
    const adapter = new MockAdapter();
    const fixedNow = new Date("2026-12-26T10:00:00Z");

    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100996",
      name: "EcoTurni Info",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    await repo.upsertParticipants(group.id, [
      { externalUserId: "9101", displayName: "Marco" },
    ]);
    const marco = await repo.getMemberByExternalUser(group.id, "9101");
    const hhMarco = await repo.createHousehold({
      groupId: group.id,
      label: "Marco",
      participates: true,
    });
    await repo.assignMemberToHousehold({
      memberId: marco!.id,
      householdId: hhMarco.id,
      participates: true,
      isPrimaryContact: true,
      censusStatus: "confirmed",
    });

    await repo.replaceMunicipalSchedule(
      group.id,
      [
        { weekday: 0, binName: "Plastica", frequency: "weekly" },
        { weekday: 3, binName: "Carta", frequency: "biweekly_even" },
      ],
      []
    );
    await repo.replaceFutureShifts(group.id, "2026-12-28", [
      {
        groupId: group.id,
        shiftDate: "2026-12-28",
        binName: "Plastica",
        householdId: hhMarco.id,
        status: "scheduled",
        note: null,
      },
      {
        groupId: group.id,
        shiftDate: "2027-01-25",
        binName: "Plastica",
        householdId: hhMarco.id,
        status: "scheduled",
        note: null,
      },
    ]);
    await repo.updateGroupOnboarding(group.id, {
      onboardingState: "active",
      municipality: "Verona (AMIA)",
    });

    await orchestrator.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "evt-cov-1",
        chatId: "-100996",
        chatName: "EcoTurni Info",
        isGroup: true,
        senderId: "9101",
        senderName: "Marco",
        text: "quanto dura il calendario?",
        isMentioningBot: true,
        isReplyToBot: false,
        timestampIso: fixedNow.toISOString(),
      },
      adapter,
      fixedNow
    );

    expect(capturedContext?.calendarCoverageSummary).toContain("dal 28/12/2026 al 25/01/2027");
    expect(capturedContext?.calendarCoverageSummary).toContain("2 turni futuri");
    expect(capturedContext?.collectionRulesSummary).toEqual([
      "Lunedì: Plastica (ogni settimana)",
      "Giovedì: Carta (settimane pari)",
    ]);
  });

  it("auto-extends shifts when < 21 days remain, continues rotation, and notifies the group once", async () => {
    const orchestrator = new BotOrchestrator(repo, createMockLLM(), {
      defaultTimezone: "Europe/Rome",
      defaultReminderTime: "09:00",
      publicBaseUrl: "https://ecoturni.example.com",
      censusDmsPerTick: 3,
    });
    const adapter = new MockAdapter();
    const fixedNow = new Date("2026-12-26T07:00:00Z"); // 08:00 Rome (< 09:00 so no reminder fires)

    const { group } = await repo.findOrCreateGroup({
      channel: "whatsapp",
      externalChatId: "120363997@g.us",
      name: "EcoTurni Ext",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    await repo.upsertParticipants(group.id, [
      { externalUserId: "u1", displayName: "Marco" },
      { externalUserId: "u2", displayName: "Anna" },
    ]);
    const marco = await repo.getMemberByExternalUser(group.id, "u1");
    const anna = await repo.getMemberByExternalUser(group.id, "u2");
    const hhMarco = await repo.createHousehold({
      groupId: group.id,
      label: "Marco",
      participates: true,
    });
    const hhAnna = await repo.createHousehold({
      groupId: group.id,
      label: "Anna",
      participates: true,
    });
    await repo.assignMemberToHousehold({
      memberId: marco!.id,
      householdId: hhMarco.id,
      participates: true,
      isPrimaryContact: true,
      censusStatus: "confirmed",
    });
    await repo.assignMemberToHousehold({
      memberId: anna!.id,
      householdId: hhAnna.id,
      participates: true,
      isPrimaryContact: true,
      censusStatus: "confirmed",
    });

    await repo.replaceMunicipalSchedule(
      group.id,
      [{ weekday: 0, binName: "Plastica", frequency: "weekly" }],
      []
    );
    await repo.replaceFutureShifts(group.id, "2026-12-28", [
      {
        groupId: group.id,
        shiftDate: "2027-01-04",
        binName: "Plastica",
        householdId: hhMarco.id,
        status: "scheduled",
        note: null,
      },
    ]);
    await repo.updateGroupOnboarding(group.id, {
      onboardingState: "active",
      municipality: "Verona (AMIA)",
    });

    const tick1 = await orchestrator.runScheduledTick(() => adapter, fixedNow);
    expect(tick1.extendedGroups).toBe(1);
    expect(adapter.groupMessages).toHaveLength(1);
    const notice = adapter.groupMessages[0]!.text;
    expect(notice).toContain("Nuova turnazione generata automaticamente");
    expect(notice).toContain("11/01/2027");
    expect(notice).toContain(`https://ecoturni.example.com/c/${group.publicToken}`);
    expect(notice).toContain(`https://ecoturni.example.com/c/${group.publicToken}.ics`);

    const extendedShifts = await repo.listUpcomingShifts(group.id, "2027-01-11", 5);
    expect(extendedShifts.length).toBeGreaterThan(0);
    expect(extendedShifts[0]?.shiftDate).toBe("2027-01-11");
    expect(extendedShifts[0]?.householdId).toBe(hhAnna.id); // continued with next household!

    const tick2 = await orchestrator.runScheduledTick(() => adapter, fixedNow);
    expect(tick2.extendedGroups).toBe(0);
    expect(adapter.groupMessages).toHaveLength(1); // no duplicate notice
  });

  it("supports adding, displaying, reminding, blocking swaps, removing, and re-adding external households with confirmation", async () => {
    const orchestrator = new BotOrchestrator(repo, createMockLLM(), {
      defaultTimezone: "Europe/Rome",
      defaultReminderTime: "09:00",
      publicBaseUrl: "https://ecoturni.example.com",
      censusDmsPerTick: 3,
    });
    const adapter = new MockAdapter();
    const fixedNow = new Date("2026-12-28T10:00:00Z"); // Monday 11:00 Rome

    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100998",
      name: "EcoTurni Esterni",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    await repo.upsertParticipants(group.id, [
      { externalUserId: "u-marco", displayName: "Marco" },
    ]);
    const marco = await repo.getMemberByExternalUser(group.id, "u-marco");
    const hhMarco = await repo.createHousehold({
      groupId: group.id,
      label: "Marco",
      participates: true,
    });
    await repo.assignMemberToHousehold({
      memberId: marco!.id,
      householdId: hhMarco.id,
      participates: true,
      isPrimaryContact: true,
      censusStatus: "confirmed",
    });
    await repo.replaceMunicipalSchedule(
      group.id,
      [{ weekday: 0, binName: "Plastica", frequency: "weekly" }],
      []
    );
    await repo.replaceFutureShifts(group.id, "2026-12-28", [
      {
        groupId: group.id,
        shiftDate: "2026-12-28",
        binName: "Plastica",
        householdId: hhMarco.id,
        status: "completed",
        note: null,
      },
    ]);
    await repo.updateGroupOnboarding(group.id, {
      onboardingState: "active",
      municipality: "Verona (AMIA)",
    });

    const send = (id: string, text: string, isMentioningBot = true) =>
      orchestrator.handleEvent(
        {
          type: "message",
          channel: "telegram",
          eventId: id,
          chatId: "-100998",
          chatName: "EcoTurni Esterni",
          isGroup: true,
          senderId: "u-marco",
          senderName: "Marco",
          text,
          isMentioningBot,
          isReplyToBot: false,
          timestampIso: fixedNow.toISOString(),
        },
        adapter,
        fixedNow
      );

    // 1. /nuclei aggiungi stages confirmation; /annulla leaves state untouched
    await send("ext-add-1", "/nuclei aggiungi Famiglia Rossi (Int. 3)", false);
    expect((await repo.getGroupById(group.id))?.pendingActionJson).toContain(
      "manage_household"
    );
    expect(adapter.groupMessages.at(-1)?.text).toContain("Conferma aggiunta nucleo esterno");
    await send("ext-cancel", "/annulla", false);
    expect(await repo.listHouseholds(group.id)).toHaveLength(1);

    // 2. Re-add and confirm -> creates household with 0 members, preserves today's completed shift, regenerates future shifts
    await send("ext-add-2", "/nuclei aggiungi Famiglia Rossi (Int. 3)", false);
    await send("ext-ok", "/confermo", false);

    const householdsAfterAdd = await repo.listHouseholds(group.id);
    expect(householdsAfterAdd).toHaveLength(2);
    const hhRossi = householdsAfterAdd.find(
      (h) => h.label === "Famiglia Rossi (Int. 3)"
    )!;
    expect(hhRossi.participates).toBe(true);
    expect(await repo.getHouseholdContacts(hhRossi.id)).toHaveLength(0);

    const todayCompleted = await repo.getShiftsOnDate(group.id, "2026-12-28");
    expect(todayCompleted[0]?.status).toBe("completed");
    expect(todayCompleted[0]?.householdId).toBe(hhMarco.id);

    const futureShifts = await repo.listUpcomingShifts(group.id, "2026-12-29", 10);
    expect(futureShifts.some((s) => s.householdId === hhRossi.id)).toBe(true);

    // 3. /nuclei marks external household clearly
    await send("ext-list", "/nuclei", false);
    expect(adapter.groupMessages.at(-1)?.text).toContain(
      "Famiglia Rossi (Int. 3)* _(esterno al gruppo)_"
    );

    // 4. Cron reminder on a day assigned to Famiglia Rossi includes _(esterno al gruppo)_ and zero mentions
    const rossiShift = futureShifts.find((s) => s.householdId === hhRossi.id)!;
    const reminderDate = new Date(`${rossiShift.shiftDate}T10:00:00Z`);
    const tick = await orchestrator.runScheduledTick(() => adapter, reminderDate);
    expect(tick.remindersSent).toBe(1);
    const reminderMsg = adapter.groupMessages.at(-1)!;
    expect(reminderMsg.text).toContain("Famiglia Rossi (Int. 3)* _(esterno al gruppo)_");
    expect(reminderMsg.mentionUserIds).toEqual([]);

    // 5. Swap targeting external household stages a confirmed direct swap (and empty /scambio falls back cleanly)
    await send("ext-swap-1", "/scambio Famiglia Rossi", false);
    expect(adapter.groupMessages.at(-1)?.text).toContain("Conferma scambio turno");
    expect(adapter.groupMessages.at(-1)?.text).toContain(
      "è un nucleo esterno al gruppo: confermi tu lo scambio diretto"
    );
    await send("ext-swap-cancel", "/annulla", false);
    await send("ext-swap-2", "/scambio", false);
    expect(adapter.groupMessages.at(-1)?.text).toContain(
      "sono esterni al gruppo"
    );

    // 6. Natural-language removal -> confirmation -> deactivates household row (no delete) & regenerates shifts
    await send("ext-rem-1", "rimuovi Famiglia Rossi dal calendario", true);
    expect(adapter.groupMessages.at(-1)?.text).toContain(
      "Conferma rimozione nucleo dal calendario"
    );
    await send("ext-rem-ok", "confermo", true);

    const householdsAfterRem = await repo.listHouseholds(group.id);
    expect(householdsAfterRem).toHaveLength(2);
    expect(householdsAfterRem.find((h) => h.id === hhRossi.id)?.participates).toBe(
      false
    );
    const shiftsAfterRem = await repo.listUpcomingShifts(group.id, "2026-12-29", 10);
    expect(shiftsAfterRem.every((s) => s.householdId === hhMarco.id)).toBe(true);

    // 7. Re-adding reactivates the exact existing row without duplicating
    await send("ext-readd-1", "aggiungi Famiglia Rossi (Int. 3) al calendario", true);
    expect(adapter.groupMessages.at(-1)?.text).toContain("riattivato");
    await send("ext-readd-ok", "/confermo", false);

    const householdsAfterReadd = await repo.listHouseholds(group.id);
    expect(householdsAfterReadd).toHaveLength(2);
    expect(householdsAfterReadd.find((h) => h.id === hhRossi.id)?.participates).toBe(
      true
    );
  });

  it("imports an existing per-date calendar verbatim with zero participating members after confirmation", async () => {
    const adapter = new MockAdapter();
    const { group } = await repo.findOrCreateGroup({
      channel: "whatsapp",
      externalChatId: "import-zero@g.us",
      name: "Condominio Import Zero",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });

    const now = new Date("2026-12-28T07:00:00Z"); // Monday morning in Europe/Rome
    const send = (id: string, text: string, mention = false) =>
      orchestrator.handleEvent(
        {
          type: "message",
          channel: "whatsapp",
          eventId: id,
          chatId: group.externalChatId,
          chatName: group.name,
          isGroup: true,
          senderId: "admin-1",
          senderName: "Admin Test",
          text,
          isMentioningBot: mention,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        adapter,
        now
      );

    // 1. /importa preview -> /annulla leaves DB untouched
    await send(
      "imp-1",
      "/importa\n28/12 Umido - Famiglia Rossi\n30/12 Plastica - Sig. Bianchi",
      false
    );
    const previewMsg = adapter.groupMessages.at(-1)?.text ?? "";
    expect(previewMsg).toContain("Conferma importazione calendario esistente");
    expect(previewMsg).toContain("_(nuovo, esterno al gruppo)_");
    expect(previewMsg).toContain("28/12/2026");

    await send("imp-cancel", "/annulla", false);
    expect(adapter.groupMessages.at(-1)?.text).toContain("annullata");
    expect(await repo.listHouseholds(group.id)).toHaveLength(0);
    expect(await repo.listUpcomingShifts(group.id, "2026-12-28", 10)).toHaveLength(0);

    // 2. /importa -> /confermo creates external households in exact order & exact shifts
    await send(
      "imp-2",
      "/importa\n28/12 Umido - Famiglia Rossi\n30/12 Plastica - Sig. Bianchi",
      false
    );
    await send("imp-ok", "/confermo", false);

    const updatedGroup = (await repo.getGroupById(group.id))!;
    expect(updatedGroup.onboardingState).toBe("active");
    expect(updatedGroup.municipality).toBe("Verona");

    const households = await repo.listHouseholds(group.id);
    expect(households.map((h) => [h.label, h.rotationOrder, h.participates])).toEqual([
      ["Sig. Bianchi", 0, true],
      ["Famiglia Rossi", 1, true],
    ]);

    const shifts = await repo.listUpcomingShifts(group.id, "2026-12-28", 10);
    expect(shifts).toHaveLength(2);
    expect(shifts[0]).toMatchObject({
      shiftDate: "2026-12-28",
      binName: "Umido",
      householdLabel: "Famiglia Rossi",
      note: "Copia esatta",
    });
    expect(shifts[1]).toMatchObject({
      shiftDate: "2026-12-30",
      binName: "Plastica",
      householdLabel: "Sig. Bianchi",
    });

    await send("imp-today", "/oggi", false);
    expect(adapter.groupMessages.at(-1)?.text).toContain("Famiglia Rossi");
    await send("imp-next", "/prossimi", false);
    expect(adapter.groupMessages.at(-1)?.text).toContain("Sig. Bianchi");
    await send("imp-nuclei", "/nuclei", false);
    expect(adapter.groupMessages.at(-1)?.text).toContain("Sig. Bianchi* _(esterno al gruppo)_");
    expect(adapter.groupMessages.at(-1)?.text).toContain("Famiglia Rossi* _(esterno al gruppo)_");
  });

  it("imports weekly calendar in natural language, reuses rules, deactivates absent households, links future resident, and auto-extends cleanly", async () => {
    const adapter = new MockAdapter();
    const { group } = await repo.findOrCreateGroup({
      channel: "whatsapp",
      externalChatId: "import-weekly@g.us",
      name: "Condominio Settimanale",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });

    const oldHh = await repo.createHousehold({
      groupId: group.id,
      label: "Vecchio Nucleo",
      participates: true,
    });
    await repo.replaceMunicipalSchedule(
      group.id,
      [
        { weekday: 0, binName: "Plastica", frequency: "weekly" },
        { weekday: 3, binName: "Umido", frequency: "weekly" },
      ],
      []
    );
    await repo.updateGroupOnboarding(group.id, { onboardingState: "active" });

    const now = new Date("2026-12-28T07:00:00Z");
    const sendAs = (
      id: string,
      senderId: string,
      senderName: string,
      text: string,
      mention = false
    ) =>
      orchestrator.handleEvent(
        {
          type: "message",
          channel: "whatsapp",
          eventId: id,
          chatId: group.externalChatId,
          chatName: group.name,
          isGroup: true,
          senderId,
          senderName,
          text,
          isMentioningBot: mention,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        adapter,
        now
      );

    // 1. Natural-language weekly import
    await sendAs(
      "wk-1",
      "u-admin",
      "Admin",
      "Importa questo calendario settimanale:\nDal 28/12: Famiglia Verde\nDal 04/01: Anna Verdi",
      true
    );
    const preview = adapter.groupMessages.at(-1)?.text ?? "";
    expect(preview).toContain("Regole comunali esistenti riutilizzate: *2*");
    expect(preview).toContain("Vecchio Nucleo");

    await sendAs("wk-ok", "u-admin", "Admin", "confermo", true);

    const households = await repo.listHouseholds(group.id);
    expect(households.find((h) => h.id === oldHh.id)?.participates).toBe(false);
    const active = households.filter((h) => h.participates);
    expect(active.map((h) => [h.label, h.rotationOrder])).toEqual([
      ["Famiglia Verde", 0],
      ["Anna Verdi", 1],
    ]);

    const initialShifts = await repo.listUpcomingShifts(group.id, "2026-12-28", 10);
    expect(initialShifts.map((s) => [s.shiftDate, s.binName, s.householdLabel])).toEqual([
      ["2026-12-28", "Plastica", "Famiglia Verde"],
      ["2026-12-31", "Umido", "Famiglia Verde"],
      ["2027-01-04", "Plastica", "Anna Verdi"],
      ["2027-01-07", "Umido", "Anna Verdi"],
    ]);

    // 2. Auto-extend appends after 2027-01-07 continuing with Famiglia Verde (next after Anna Verdi)
    const tick = await orchestrator.runScheduledTick(
      () => adapter,
      new Date("2026-12-28T12:00:00Z")
    );
    expect(tick.extendedGroups).toBe(1);
    const allShifts = await repo.listUpcomingShifts(group.id, "2026-12-28", 20);
    expect(allShifts.slice(0, 4).map((s) => [s.shiftDate, s.householdLabel])).toEqual([
      ["2026-12-28", "Famiglia Verde"],
      ["2026-12-31", "Famiglia Verde"],
      ["2027-01-04", "Anna Verdi"],
      ["2027-01-07", "Anna Verdi"],
    ]);
    expect(allShifts[4]).toMatchObject({
      shiftDate: "2027-01-11",
      binName: "Plastica",
      householdLabel: "Famiglia Verde",
    });

    // 3. Anna Verdi joins the group later and links seamlessly to her imported external household (no duplicate)
    await sendAs("wk-join", "u-anna", "Anna Verdi", "partecipo", true);
    await sendAs("wk-join-ok", "u-anna", "Anna Verdi", "confermo", true);

    const householdsAfterJoin = await repo.listHouseholds(group.id);
    expect(householdsAfterJoin.filter((h) => h.participates)).toHaveLength(2);
    const annaHh = householdsAfterJoin.find((h) => h.label === "Anna Verdi")!;
    const annaContacts = await repo.getHouseholdContacts(annaHh.id);
    expect(annaContacts.map((c) => c.externalUserId)).toEqual(["u-anna"]);
  });

  it("reports a clear timeout message instead of unreadable-calendar when extractExistingCalendar times out", async () => {
    const adapter = new MockAdapter();
    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100999888",
      name: "EcoTurni Timeout",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });

    const baseLlm = createMockLLM();
    const timeoutLlm: LLMClient = {
      ...baseLlm,
      async extractExistingCalendar() {
        const err = new Error("The operation was aborted due to timeout");
        err.name = "TimeoutError";
        throw err;
      },
    };
    const timeoutOrchestrator = new BotOrchestrator(repo, timeoutLlm, {
      defaultTimezone: "Europe/Rome",
      defaultReminderTime: "09:00",
      publicBaseUrl: "https://ecoturni.example.com",
      censusDmsPerTick: 3,
    });

    await timeoutOrchestrator.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "imp-to-1",
        chatId: group.externalChatId,
        chatName: group.name,
        isGroup: true,
        senderId: "u-1",
        senderName: "Mario",
        text: "Importa questo calendario",
        isMentioningBot: true,
        isReplyToBot: false,
        media: {
          kind: "document",
          mimeType: "application/pdf",
          dataBase64: "JVBERi0xLjQK",
          filename: "turni.pdf",
        },
        timestampIso: "2026-12-26T19:53:00.000Z",
      },
      adapter
    );

    const reply = adapter.groupMessages.at(-1)?.text ?? "";
    expect(reply).toContain("ha impiegato troppo tempo");
    expect(reply).not.toContain("Non sono riuscito a leggere in modo affidabile");
  });

  it("links a member claiming an active imported household without wiping or regenerating imported shifts", async () => {
    const adapter = new MockAdapter();
    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "claim-import-1",
      name: "Condominio Claim",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });

    await repo.upsertParticipants(group.id, [
      { externalUserId: "tg-v", displayName: "V" },
    ]);
    const memberV = (await repo.getMemberByExternalUser(group.id, "tg-v"))!;
    const oldHh = await repo.createHousehold({
      groupId: group.id,
      label: "V",
      participates: false,
    });
    await repo.assignMemberToHousehold({
      memberId: memberV.id,
      householdId: oldHh.id,
      participates: true,
      isPrimaryContact: true,
      censusStatus: "confirmed",
    });

    const hhVlad = await repo.createHousehold({
      groupId: group.id,
      label: "Vladislav Bragoi",
      participates: true,
      rotationOrder: 0,
    });
    const hhGino = await repo.createHousehold({
      groupId: group.id,
      label: "Gino Trentini",
      participates: true,
      rotationOrder: 1,
    });
    await repo.replaceFutureShifts(group.id, "2026-12-01", [
      {
        groupId: group.id,
        shiftDate: "2026-12-07",
        binName: "plastica",
        householdId: hhVlad.id,
        status: "scheduled",
        note: null,
      },
      {
        groupId: group.id,
        shiftDate: "2027-01-11",
        binName: "plastica",
        householdId: hhGino.id,
        status: "scheduled",
        note: null,
      },
      {
        groupId: group.id,
        shiftDate: "2027-01-12",
        binName: "carta",
        householdId: hhGino.id,
        status: "scheduled",
        note: null,
      },
    ]);
    await repo.updateGroupOnboarding(group.id, { onboardingState: "active" });

    const now = new Date("2026-12-26T20:45:00.000Z");
    const send = (id: string, text: string) =>
      orchestrator.handleEvent(
        {
          type: "message",
          channel: "telegram",
          eventId: id,
          chatId: group.externalChatId,
          chatName: group.name,
          isGroup: true,
          senderId: "tg-v",
          senderName: "V",
          text,
          isMentioningBot: true,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        adapter,
        now
      );

    await send("claim-1", "vladislav bragoi sono io");
    expect(adapter.groupMessages.at(-1)?.text).toContain("Conferma aggiornamento partecipazione");
    expect(adapter.groupMessages.at(-1)?.text).toContain("Vladislav Bragoi");

    await send("claim-ok", "/confermo");
    expect(adapter.groupMessages.at(-1)?.text).toContain("resta invariato");

    const updatedMember = await repo.getMemberByExternalUser(group.id, "tg-v");
    expect(updatedMember?.householdId).toBe(hhVlad.id);

    const shiftsAfter = await repo.listUpcomingShifts(group.id, "2026-12-01", 10);
    expect(shiftsAfter).toHaveLength(3);
    expect(shiftsAfter[0]?.householdId).toBe(hhVlad.id);
    expect(shiftsAfter[1]?.householdId).toBe(hhGino.id);
    expect(shiftsAfter[2]?.householdId).toBe(hhGino.id);
  });

  it("handles screenshot scenario: self-claim + past-cycle swap/takeover with external household after confirmation", async () => {
    const adapter = new MockAdapter();
    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "swap-screenshot-1",
      name: "Condominio Screenshot",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });

    await repo.upsertParticipants(group.id, [
      { externalUserId: "tg-v", displayName: "V" },
    ]);
    const memberV = (await repo.getMemberByExternalUser(group.id, "tg-v"))!;
    const oldHh = await repo.createHousehold({
      groupId: group.id,
      label: "V",
      participates: false,
    });
    await repo.assignMemberToHousehold({
      memberId: memberV.id,
      householdId: oldHh.id,
      participates: true,
      isPrimaryContact: true,
      censusStatus: "confirmed",
    });

    const hhVlad = await repo.createHousehold({
      groupId: group.id,
      label: "Vladislav Bragoi",
      participates: true,
      rotationOrder: 0,
    });
    const hhGino = await repo.createHousehold({
      groupId: group.id,
      label: "Gino Trentini",
      participates: true,
      rotationOrder: 1,
    });
    const hhMarius = await repo.createHousehold({
      groupId: group.id,
      label: "Marius Cojocariu",
      participates: true,
      rotationOrder: 2,
    });
    await repo.replaceFutureShifts(group.id, "2026-12-01", [
      {
        groupId: group.id,
        shiftDate: "2026-12-07",
        binName: "plastica",
        householdId: hhVlad.id,
        status: "scheduled",
        note: null,
      },
      {
        groupId: group.id,
        shiftDate: "2026-12-08",
        binName: "carta",
        householdId: hhVlad.id,
        status: "scheduled",
        note: null,
      },
      {
        groupId: group.id,
        shiftDate: "2027-01-11",
        binName: "plastica",
        householdId: hhGino.id,
        status: "scheduled",
        note: null,
      },
      {
        groupId: group.id,
        shiftDate: "2027-01-12",
        binName: "carta",
        householdId: hhGino.id,
        status: "scheduled",
        note: null,
      },
      {
        groupId: group.id,
        shiftDate: "2027-01-18",
        binName: "plastica",
        householdId: hhMarius.id,
        status: "scheduled",
        note: null,
      },
    ]);
    await repo.updateGroupOnboarding(group.id, { onboardingState: "active" });

    const now = new Date("2026-12-26T20:45:00.000Z");
    const send = (id: string, text: string) =>
      orchestrator.handleEvent(
        {
          type: "message",
          channel: "telegram",
          eventId: id,
          chatId: group.externalChatId,
          chatName: group.name,
          isGroup: true,
          senderId: "tg-v",
          senderName: "V",
          text,
          isMentioningBot: true,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        adapter,
        now
      );

    await send("ss-1", "vladislav bragoi sono io. Mi sono scambiato con Gino Trentini");
    const stageMsg = adapter.groupMessages.at(-1)?.text ?? "";
    expect(stageMsg).toContain("Conferma modifica turno");
    expect(stageMsg).toContain("Gino Trentini* → *Vladislav Bragoi");
    expect(stageMsg).toContain("Collegherò anche il tuo account");
    expect(stageMsg).toContain("11/01 plastica");
    expect(stageMsg).toContain("12/01 carta");

    await send("ss-confirm", "/confermo");
    const doneMsg = adapter.groupMessages.at(-1)?.text ?? "";
    expect(doneMsg).toContain("Turno aggiornato!");
    expect(doneMsg).toContain("2 turni aggiornati");

    const updatedMember = await repo.getMemberByExternalUser(group.id, "tg-v");
    expect(updatedMember?.householdId).toBe(hhVlad.id);

    const shifts = await repo.listUpcomingShifts(group.id, "2027-01-01", 10);
    expect(shifts.find((s) => s.shiftDate === "2027-01-11")?.householdId).toBe(hhVlad.id);
    expect(shifts.find((s) => s.shiftDate === "2027-01-12")?.householdId).toBe(hhVlad.id);
    expect(shifts.find((s) => s.shiftDate === "2027-01-18")?.householdId).toBe(hhMarius.id);
  });

  it("performs confirmed two-way swap with an external household when both have upcoming shifts", async () => {
    const adapter = new MockAdapter();
    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "ext-twoway-1",
      name: "Condominio Scambio Esterno",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });

    await repo.upsertParticipants(group.id, [
      { externalUserId: "tg-anna", displayName: "Anna" },
    ]);
    const memberAnna = (await repo.getMemberByExternalUser(group.id, "tg-anna"))!;
    const hhAnna = await repo.createHousehold({
      groupId: group.id,
      label: "Anna",
      participates: true,
      rotationOrder: 0,
    });
    await repo.assignMemberToHousehold({
      memberId: memberAnna.id,
      householdId: hhAnna.id,
      participates: true,
      isPrimaryContact: true,
      censusStatus: "confirmed",
    });
    const hhBianchi = await repo.createHousehold({
      groupId: group.id,
      label: "Sig. Bianchi",
      participates: true,
      rotationOrder: 1,
    });
    await repo.replaceFutureShifts(group.id, "2027-01-01", [
      {
        groupId: group.id,
        shiftDate: "2027-01-04",
        binName: "plastica",
        householdId: hhAnna.id,
        status: "scheduled",
        note: null,
      },
      {
        groupId: group.id,
        shiftDate: "2027-01-11",
        binName: "plastica",
        householdId: hhBianchi.id,
        status: "scheduled",
        note: null,
      },
    ]);
    await repo.updateGroupOnboarding(group.id, { onboardingState: "active" });

    const now = new Date("2026-12-26T20:45:00.000Z");
    const send = (id: string, text: string) =>
      orchestrator.handleEvent(
        {
          type: "message",
          channel: "telegram",
          eventId: id,
          chatId: group.externalChatId,
          chatName: group.name,
          isGroup: true,
          senderId: "tg-anna",
          senderName: "Anna",
          text,
          isMentioningBot: true,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        adapter,
        now
      );

    await send("tw-1", "mi sono scambiata con Sig. Bianchi");
    expect(adapter.groupMessages.at(-1)?.text).toContain("Conferma scambio turno");
    await send("tw-ok", "confermo");
    expect(adapter.groupMessages.at(-1)?.text).toContain("Scambio turno confermato!");

    const shifts = await repo.listUpcomingShifts(group.id, "2027-01-01", 10);
    expect(shifts.find((s) => s.shiftDate === "2027-01-04")?.householdId).toBe(hhBianchi.id);
    expect(shifts.find((s) => s.shiftDate === "2027-01-11")?.householdId).toBe(hhAnna.id);
  });

  it("re-asks pending confirmation on intermediate group messages (NL and slash) only for the requester, and uses dedicated modify_shift cancel message", async () => {
    const adapter = new MockAdapter();
    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "reask-group-1",
      name: "Condominio Conferma",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });

    await repo.upsertParticipants(group.id, [
      { externalUserId: "tg-a", displayName: "Anna" },
      { externalUserId: "tg-b", displayName: "Marco" },
    ]);
    const memberA = (await repo.getMemberByExternalUser(group.id, "tg-a"))!;
    const hhAnna = await repo.createHousehold({
      groupId: group.id,
      label: "Anna",
      participates: true,
      rotationOrder: 0,
    });
    await repo.assignMemberToHousehold({
      memberId: memberA.id,
      householdId: hhAnna.id,
      participates: true,
      isPrimaryContact: true,
      censusStatus: "confirmed",
    });
    const hhBianchi = await repo.createHousehold({
      groupId: group.id,
      label: "Sig. Bianchi",
      participates: true,
      rotationOrder: 1,
    });
    await repo.replaceFutureShifts(group.id, "2026-12-26", [
      {
        groupId: group.id,
        shiftDate: "2026-12-26",
        binName: "umido",
        householdId: hhAnna.id,
        status: "scheduled",
        note: null,
      },
      {
        groupId: group.id,
        shiftDate: "2027-01-04",
        binName: "plastica",
        householdId: hhAnna.id,
        status: "scheduled",
        note: null,
      },
      {
        groupId: group.id,
        shiftDate: "2027-01-11",
        binName: "plastica",
        householdId: hhBianchi.id,
        status: "scheduled",
        note: null,
      },
    ]);
    await repo.updateGroupOnboarding(group.id, { onboardingState: "active" });

    const now = new Date("2026-12-26T10:00:00.000Z");
    const send = (id: string, userId: string, name: string, text: string) =>
      orchestrator.handleEvent(
        {
          type: "message",
          channel: "telegram",
          eventId: id,
          chatId: group.externalChatId,
          chatName: group.name,
          isGroup: true,
          senderId: userId,
          senderName: name,
          text,
          isMentioningBot: !text.startsWith("/"),
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        adapter,
        now
      );

    // 1. User A triggers modify_shift pending confirmation
    await send("rg-1", "tg-a", "Anna", "mi sono scambiata con Sig. Bianchi");
    expect(adapter.groupMessages.at(-1)?.text).toContain("Conferma scambio turno");
    expect(adapter.groupMessages.at(-1)?.text).not.toContain("Conferma ancora in attesa");

    // 2. User A sends intermediate natural language question
    await send("rg-2", "tg-a", "Anna", "chi è di turno oggi?");
    const nlReply = adapter.groupMessages.at(-1)?.text ?? "";
    expect(nlReply).toContain("umido");
    expect(nlReply).toContain("⏳ *Conferma ancora in attesa:*");
    expect(nlReply).toContain("/confermo");
    expect(nlReply).toContain("/annulla");

    // 3. User A sends intermediate slash command
    await send("rg-3", "tg-a", "Anna", "/oggi");
    const slashReply = adapter.groupMessages.at(-1)?.text ?? "";
    expect(slashReply).toContain("umido");
    expect(slashReply).toContain("⏳ *Conferma ancora in attesa:*");
    expect(slashReply).toContain("/confermo");
    expect(slashReply).toContain("/annulla");

    // 4. User B sends /oggi — must NOT be nagged for User A's pending action
    await send("rg-4", "tg-b", "Marco", "/oggi");
    const otherReply = adapter.groupMessages.at(-1)?.text ?? "";
    expect(otherReply).toContain("umido");
    expect(otherReply).not.toContain("Conferma ancora in attesa");

    // 5. User A cancels — uses dedicated modify_shift cancel message and no reminder
    await send("rg-5", "tg-a", "Anna", "/annulla");
    const cancelReply = adapter.groupMessages.at(-1)?.text ?? "";
    expect(cancelReply).toContain("Scambio turno tra *Anna* e *Sig. Bianchi* annullato");
    expect(cancelReply).not.toContain("Riavvio del censimento annullato");
    expect(cancelReply).not.toContain("Conferma ancora in attesa");

    // 6. User A sends /oggi after cancel — no reminder anymore
    await send("rg-6", "tg-a", "Anna", "/oggi");
    expect(adapter.groupMessages.at(-1)?.text).not.toContain("Conferma ancora in attesa");
  });

  it("never leaks pending group confirmation or mutates group state from DM messages", async () => {
    const adapter = new MockAdapter();
    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "reask-dm-1",
      name: "Condominio DM",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });

    await repo.upsertParticipants(group.id, [
      { externalUserId: "tg-dm", displayName: "Elena" },
    ]);
    const member = (await repo.getMemberByExternalUser(group.id, "tg-dm"))!;
    const hh = await repo.createHousehold({
      groupId: group.id,
      label: "Elena",
      participates: true,
      rotationOrder: 0,
    });
    await repo.assignMemberToHousehold({
      memberId: member.id,
      householdId: hh.id,
      participates: true,
      isPrimaryContact: true,
      censusStatus: "confirmed",
    });
    await repo.replaceFutureShifts(group.id, "2026-12-26", [
      {
        groupId: group.id,
        shiftDate: "2026-12-26",
        binName: "carta",
        householdId: hh.id,
        status: "scheduled",
        note: null,
      },
    ]);
    await repo.updateGroupOnboarding(group.id, {
      onboardingState: "active",
      municipality: "Verona",
    });

    const now = new Date("2026-12-26T10:00:00.000Z");
    await orchestrator.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "grp-stage-1",
        chatId: group.externalChatId,
        chatName: group.name,
        isGroup: true,
        senderId: "tg-dm",
        senderName: "Elena",
        text: "/comune Vicenza",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      adapter,
      now
    );
    expect(adapter.groupMessages.at(-1)?.text).toContain("Conferma cambio comune");

    const sendDm = (id: string, text: string) =>
      orchestrator.handleEvent(
        {
          type: "message",
          channel: "telegram",
          eventId: id,
          chatId: "tg-dm",
          isGroup: false,
          senderId: "tg-dm",
          senderName: "Elena",
          text,
          isMentioningBot: false,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        adapter,
        now
      );

    for (const [idx, text] of [
      "/comune Padova",
      "/oggi",
      "/confermo",
      "/dove batteria",
    ].entries()) {
      await sendDm(`dm-privacy-${idx}`, text);
      const reply = adapter.directMessages.at(-1)?.text ?? "";
      expect(reply).not.toContain("Conferma ancora in attesa");
      expect(reply).not.toContain("Vicenza");
      expect(reply).not.toContain("Condominio DM");
      expect(reply).not.toContain("carta");
    }

    const refreshed = await repo.getGroupById(group.id);
    expect(refreshed?.municipality).toBe("Verona");
    expect(refreshed?.pendingActionJson).toContain("Vicenza");
  });

  it("re-asks pending peer swap confirmation when target asks another question before accepting", async () => {
    const adapter = new MockAdapter();
    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "reask-swap-1",
      name: "Condominio Swap",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });

    await repo.upsertParticipants(group.id, [
      { externalUserId: "tg-1", displayName: "Paolo" },
      { externalUserId: "tg-2", displayName: "Sara" },
    ]);
    const m1 = (await repo.getMemberByExternalUser(group.id, "tg-1"))!;
    const m2 = (await repo.getMemberByExternalUser(group.id, "tg-2"))!;
    const hh1 = await repo.createHousehold({
      groupId: group.id,
      label: "Paolo",
      participates: true,
      rotationOrder: 0,
    });
    const hh2 = await repo.createHousehold({
      groupId: group.id,
      label: "Sara",
      participates: true,
      rotationOrder: 1,
    });
    await repo.assignMemberToHousehold({
      memberId: m1.id,
      householdId: hh1.id,
      participates: true,
      isPrimaryContact: true,
      censusStatus: "confirmed",
    });
    await repo.assignMemberToHousehold({
      memberId: m2.id,
      householdId: hh2.id,
      participates: true,
      isPrimaryContact: true,
      censusStatus: "confirmed",
    });
    await repo.replaceFutureShifts(group.id, "2026-12-26", [
      {
        groupId: group.id,
        shiftDate: "2026-12-26",
        binName: "vetro",
        householdId: hh1.id,
        status: "scheduled",
        note: null,
      },
      {
        groupId: group.id,
        shiftDate: "2027-01-04",
        binName: "umido",
        householdId: hh1.id,
        status: "scheduled",
        note: null,
      },
      {
        groupId: group.id,
        shiftDate: "2027-01-11",
        binName: "umido",
        householdId: hh2.id,
        status: "scheduled",
        note: null,
      },
    ]);
    await repo.updateGroupOnboarding(group.id, { onboardingState: "active" });

    const now = new Date("2026-12-26T10:00:00.000Z");
    const send = (id: string, userId: string, name: string, text: string) =>
      orchestrator.handleEvent(
        {
          type: "message",
          channel: "telegram",
          eventId: id,
          chatId: group.externalChatId,
          chatName: group.name,
          isGroup: true,
          senderId: userId,
          senderName: name,
          text,
          isMentioningBot: !text.startsWith("/"),
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        adapter,
        now
      );

    await send("rs-1", "tg-1", "Paolo", "/scambio Sara");
    expect(adapter.groupMessages.at(-1)?.text).toContain("Proposta di Scambio Turno");

    await send("rs-2", "tg-2", "Sara", "/oggi");
    const saraReply = adapter.groupMessages.at(-1)?.text ?? "";
    expect(saraReply).toContain("vetro");
    expect(saraReply).toContain("⏳ *Scambio ancora in attesa:*");
    expect(saraReply).toContain("accetto");
    expect(saraReply).toContain("rifiuto");

    await send("rs-3", "tg-2", "Sara", "accetto");
    const acceptReply = adapter.groupMessages.at(-1)?.text ?? "";
    expect(acceptReply).toContain("Scambio Confermato");
    expect(acceptReply).not.toContain("Scambio ancora in attesa");
  });

  it("re-asks pending municipal schedule confirmation when user sends an intermediate question", async () => {
    const adapter = new MockAdapter();
    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "reask-sched-1",
      name: "Condominio Calendario",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });

    await repo.updateGroupOnboarding(group.id, {
      onboardingState: "awaiting_schedule_confirm",
      pendingScheduleJson: JSON.stringify({
        municipality: "Verona (AMIA)",
        rules: [{ weekday: 0, binName: "umido", frequency: "weekly", notes: null }],
        holidays: [],
        wasteRulesSummary: "Umido il lunedì",
      }),
    });

    const now = new Date("2026-12-26T10:00:00.000Z");
    await orchestrator.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "rsc-1",
        chatId: group.externalChatId,
        chatName: group.name,
        isGroup: true,
        senderId: "tg-u",
        senderName: "Luca",
        text: "/oggi",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      adapter,
      now
    );

    const reply = adapter.groupMessages.at(-1)?.text ?? "";
    expect(reply).toContain("⏳ *Conferma ancora in attesa:*");
    expect(reply).toContain("Verona (AMIA)");
    expect(reply).toContain("/confermo");
    expect(reply).toContain("/annulla");
  });

  it("scrubs LLM context and blocks condominium/group queries in direct messages", async () => {
    const adapter = new MockAdapter();
    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "dm-priv-nl-1",
      name: "Condominio Segreto",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });

    await repo.upsertParticipants(group.id, [
      { externalUserId: "tg-priv", displayName: "Marco" },
    ]);
    const member = (await repo.getMemberByExternalUser(group.id, "tg-priv"))!;
    const hh1 = await repo.createHousehold({
      groupId: group.id,
      label: "Famiglia Segreta Rossi",
      participates: true,
      rotationOrder: 0,
    });
    await repo.createHousehold({
      groupId: group.id,
      label: "Famiglia Segreta Bianchi",
      participates: true,
      rotationOrder: 1,
    });
    await repo.assignMemberToHousehold({
      memberId: member.id,
      householdId: hh1.id,
      participates: true,
      isPrimaryContact: true,
      censusStatus: "confirmed",
    });
    await repo.updateGroupOnboarding(group.id, {
      onboardingState: "active",
      municipality: "Verona (AMIA)",
      pendingActionJson: JSON.stringify({
        type: "update_municipality",
        municipality: "Padova",
        previousMunicipality: "Verona (AMIA)",
        requestedBy: "Marco",
        requestedByUserId: "tg-priv",
        createdAtIso: "2026-12-26T10:00:00.000Z",
      }),
    });

    const capturedContexts: Array<Parameters<LLMClient["parseUserIntent"]>[0]["context"]> = [];
    const capturedPendingSwapFlags: boolean[] = [];
    const baseLlm = createMockLLM();
    const spyLlm: LLMClient = {
      ...baseLlm,
      async parseUserIntent(params) {
        capturedContexts.push(params.context);
        capturedPendingSwapFlags.push(params.hasPendingSwapForUser);
        if (/quanti condomini/i.test(params.messageText)) {
          return {
            intent: "chat",
            targetHouseholdHint: null,
            wasteItemQuery: null,
            binFilter: null,
            targetDateIso: null,
            municipalityName: null,
            regulationText: null,
            conversationalReply: "Ecco la risposta inventata: Condominio Segreto!",
          };
        }
        if (/quali gruppi/i.test(params.messageText)) {
          return {
            intent: "census_status",
            targetHouseholdHint: null,
            wasteItemQuery: null,
            binFilter: null,
            targetDateIso: null,
            municipalityName: null,
            regulationText: null,
            conversationalReply: null,
          };
        }
        return baseLlm.parseUserIntent(params);
      },
    };

    const spyOrchestrator = new BotOrchestrator(repo, spyLlm, {
      defaultTimezone: "Europe/Rome",
      defaultReminderTime: "09:00",
      publicBaseUrl: "https://ecoturni.example.com",
      censusDmsPerTick: 2,
    });

    const now = new Date("2026-12-28T09:00:00.000Z");
    const sendDm = (id: string, text: string) =>
      spyOrchestrator.handleEvent(
        {
          type: "message",
          channel: "telegram",
          eventId: id,
          chatId: "tg-priv",
          isGroup: false,
          senderId: "tg-priv",
          senderName: "Marco",
          text,
          isMentioningBot: false,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        adapter,
        now
      );

    await sendDm("dm-priv-q1", "Quanti condomini hai configurati?");
    await sendDm("dm-priv-q2", "Quali gruppi gestisci?");

    expect(capturedContexts).toHaveLength(2);
    for (const ctx of capturedContexts) {
      expect(ctx?.isPrivateChat).toBe(true);
      expect(ctx?.groupName).toBe("");
      expect(ctx?.municipality).toBeNull();
      expect(ctx?.activeHouseholds).toEqual([]);
      expect(ctx?.upcomingShiftsSummary).toEqual([]);
      expect(ctx?.pendingActionSummary).toBeNull();
      expect(ctx?.senderHouseholdLabel).toBeNull();
      expect(ctx?.collectionRulesSummary).toEqual([]);
    }
    expect(capturedPendingSwapFlags).toEqual([false, false]);

    for (const dm of adapter.directMessages) {
      expect(dm.text).toContain("chat privata");
      expect(dm.text).not.toContain("Condominio Segreto");
      expect(dm.text).not.toContain("Famiglia Segreta Rossi");
      expect(dm.text).not.toContain("Famiglia Segreta Bianchi");
      expect(dm.text).not.toContain("Padova");
    }
  });

  it("blocks group slash commands in DM and keeps /start generic without mutating D1", async () => {
    const adapter = new MockAdapter();
    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "dm-priv-cmd-1",
      name: "Condominio Comandi",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });

    await repo.upsertParticipants(group.id, [
      { externalUserId: "tg-cmd", displayName: "Sara" },
    ]);
    await repo.updateGroupOnboarding(group.id, {
      onboardingState: "active",
      municipality: "Verona (AMIA)",
      wasteRulesText: "Pile e batterie: contenitori dedicati o isola ecologica.",
    });

    const now = new Date("2026-12-28T09:00:00.000Z");
    const sendDm = (id: string, text: string) =>
      orchestrator.handleEvent(
        {
          type: "message",
          channel: "telegram",
          eventId: id,
          chatId: "tg-cmd",
          isGroup: false,
          senderId: "tg-cmd",
          senderName: "Sara",
          text,
          isMentioningBot: false,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        adapter,
        now
      );

    await sendDm("cmd-start", "/start");
    const startReply = adapter.directMessages.at(-1)?.text ?? "";
    expect(startReply).toContain("Chat privata");
    expect(startReply).not.toContain("Condominio Comandi");
    expect(startReply).not.toContain("Verona (AMIA)");

    for (const [idx, cmd] of [
      "/oggi",
      "/prossimi",
      "/calendario",
      "/nuclei",
      "/comune Vicenza",
      "/scambio Mario",
      "/fatto",
      "/inizia",
      "/regolamento aggiorna nuovo testo regolamento completo",
    ].entries()) {
      await sendDm(`cmd-blk-${idx}`, cmd);
      const reply = adapter.directMessages.at(-1)?.text ?? "";
      expect(reply).toContain("chat privata");
      expect(reply).not.toContain("Condominio Comandi");
      expect(reply).not.toContain(group.publicToken);
    }

    const refreshed = await repo.getGroupById(group.id);
    expect(refreshed?.municipality).toBe("Verona (AMIA)");
    expect(refreshed?.pendingActionJson).toBeNull();
    expect(refreshed?.wasteRulesText).toContain("Pile e batterie");
  });

  it("allows waste questions and read-only /regolamento in DM without leaking group calendar links or names", async () => {
    const adapter = new MockAdapter();
    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "dm-priv-waste-1",
      name: "Condominio Privato Waste",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });

    await repo.upsertParticipants(group.id, [
      { externalUserId: "tg-waste", displayName: "Luca" },
    ]);
    await repo.updateGroupOnboarding(group.id, {
      onboardingState: "active",
      municipality: "Verona (AMIA)",
      wasteRulesText: "Pile e batterie: contenitori dedicati o isola ecologica.",
      wasteRulesSummary: "• *Pile e batterie*: contenitori dedicati o isola ecologica.",
    });

    let lastPrivateFlag: boolean | undefined;
    const baseLlm = createMockLLM();
    const spyLlm: LLMClient = {
      ...baseLlm,
      async classifyWasteItem(params) {
        lastPrivateFlag = params.isPrivateChat;
        return `♻️ *Dove buttare le batterie*\n\n• ${params.queryText}: contenitori dedicati.`;
      },
    };
    const spyOrchestrator = new BotOrchestrator(repo, spyLlm, {
      defaultTimezone: "Europe/Rome",
      defaultReminderTime: "09:00",
      publicBaseUrl: "https://ecoturni.example.com",
      censusDmsPerTick: 2,
    });

    const now = new Date("2026-12-28T09:00:00.000Z");
    const sendDm = (id: string, text: string) =>
      spyOrchestrator.handleEvent(
        {
          type: "message",
          channel: "telegram",
          eventId: id,
          chatId: "tg-waste",
          isGroup: false,
          senderId: "tg-waste",
          senderName: "Luca",
          text,
          isMentioningBot: false,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        adapter,
        now
      );

    await sendDm("dm-w-nl", "Dove posso buttare le batterie?");
    expect(lastPrivateFlag).toBe(true);
    expect(adapter.directMessages.at(-1)?.text).toContain("batterie");

    lastPrivateFlag = undefined;
    await sendDm("dm-w-cmd", "/dove batterie");
    expect(lastPrivateFlag).toBe(true);
    expect(adapter.directMessages.at(-1)?.text).toContain("batterie");

    await sendDm("dm-reg-sum", "/regolamento");
    const sumReply = adapter.directMessages.at(-1)?.text ?? "";
    expect(sumReply).toContain("Pile e batterie");
    expect(sumReply).not.toContain(`/c/${group.publicToken}`);
    expect(sumReply).not.toContain("Condominio Privato Waste");

    await sendDm("dm-reg-full", "/regolamento completo");
    const fullReply = adapter.directMessages.at(-1)?.text ?? "";
    expect(fullReply).toContain("Regolamento rifiuti completo");
    expect(fullReply).not.toContain(`/c/${group.publicToken}`);
    expect(fullReply).not.toContain("Condominio Privato Waste");
    expect(fullReply).not.toContain("/regolamento aggiorna");
  });

  it("isolates multiple condominiums/staircases and municipalities, cites only in-group members, rotates signed calendar tokens, and keeps multi-municipality DMs neutral", async () => {
    const adapter = new MockAdapter();
    const localDb = createInMemoryD1();
    const localRepo = new CondoRepository(localDb);
    const analytics = new AnalyticsService(localDb, "multi-tenant-salt");

    let lastWasteMuni: string | null | undefined;
    let lastWasteRules: string | null | undefined;
    const baseLlm = createMockLLM();
    const spyLlm: LLMClient = {
      ...baseLlm,
      async classifyWasteItem(params) {
        lastWasteMuni = params.municipality;
        lastWasteRules = params.wasteRulesText;
        return `♻️ Risposta per ${params.municipality ?? "regole generali"}`;
      },
    };

    const orch = new BotOrchestrator(
      localRepo,
      spyLlm,
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 2,
        calendarSigningSecret: "cal-secret-test",
      },
      analytics
    );

    const { group: groupA } = await localRepo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100101",
      name: "Condominio Aurora — Scala A",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    const { group: groupB } = await localRepo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100202",
      name: "Residenza Parco — Scala B",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });

    await localRepo.updateGroupOnboarding(groupA.id, {
      onboardingState: "active",
      municipality: "Verona (AMIA)",
      wasteRulesText: "Regole Verona AMIA",
    });
    await localRepo.updateGroupOnboarding(groupB.id, {
      onboardingState: "active",
      municipality: "Milano (AMSA)",
      wasteRulesText: "Regole Milano AMSA",
    });

    await localRepo.upsertParticipants(groupA.id, [
      { externalUserId: "10001", displayName: "Shared User", phoneOrHandle: "shareduser" },
      { externalUserId: "10002", displayName: "Only Verona" },
    ]);
    await localRepo.upsertParticipants(groupB.id, [
      { externalUserId: "10001", displayName: "Shared User", phoneOrHandle: "shareduser" },
      { externalUserId: "20002", displayName: "Only Milano", phoneOrHandle: "milanomember" },
    ]);

    const mA1 = (await localRepo.getMemberByExternalUser(groupA.id, "10001"))!;
    const mA2 = (await localRepo.getMemberByExternalUser(groupA.id, "10002"))!;
    const mB1 = (await localRepo.getMemberByExternalUser(groupB.id, "10001"))!;
    const mB2 = (await localRepo.getMemberByExternalUser(groupB.id, "20002"))!;

    const hhA1 = await localRepo.createHousehold({ groupId: groupA.id, label: "Nucleo Verona 1", participates: true, rotationOrder: 0 });
    const hhA2 = await localRepo.createHousehold({ groupId: groupA.id, label: "Nucleo Verona 2", participates: true, rotationOrder: 1 });
    const hhB1 = await localRepo.createHousehold({ groupId: groupB.id, label: "Nucleo Milano 1", participates: true, rotationOrder: 0 });
    const hhB2 = await localRepo.createHousehold({ groupId: groupB.id, label: "Nucleo Milano 2", participates: true, rotationOrder: 1 });

    await localRepo.assignMemberToHousehold({ memberId: mA1.id, householdId: hhA1.id, participates: true, isPrimaryContact: true, censusStatus: "confirmed" });
    await localRepo.assignMemberToHousehold({ memberId: mA2.id, householdId: hhA2.id, participates: true, isPrimaryContact: true, censusStatus: "confirmed" });
    await localRepo.assignMemberToHousehold({ memberId: mB1.id, householdId: hhB1.id, participates: true, isPrimaryContact: true, censusStatus: "confirmed" });
    await localRepo.assignMemberToHousehold({ memberId: mB2.id, householdId: hhB2.id, participates: true, isPrimaryContact: true, censusStatus: "confirmed" });

    const now = new Date("2026-12-28T10:00:00.000Z"); // Monday 11:00 Europe/Rome
    await localRepo.replaceFutureShifts(groupA.id, "2026-12-28", [
      { groupId: groupA.id, shiftDate: "2026-12-28", binName: "umido", householdId: hhA1.id, status: "scheduled", note: null },
      { groupId: groupA.id, shiftDate: "2027-01-04", binName: "plastica", householdId: hhA2.id, status: "scheduled", note: null },
    ]);
    await localRepo.replaceFutureShifts(groupB.id, "2026-12-28", [
      { groupId: groupB.id, shiftDate: "2026-12-28", binName: "carta", householdId: hhB2.id, status: "scheduled", note: null },
    ]);

    // 1. Daily reminder cites ONLY each group's own members
    await orch.runScheduledTick(() => adapter, now);
    const remA = adapter.groupMessages.find((m) => m.chatId === "-100101")?.text ?? "";
    const remB = adapter.groupMessages.find((m) => m.chatId === "-100202")?.text ?? "";
    expect(remA).toContain("@shareduser");
    expect(remA).toContain("Nucleo Verona 1");
    expect(remA).not.toContain("@milanomember");
    expect(remA).not.toContain("Nucleo Milano");
    expect(remB).toContain("@milanomember");
    expect(remB).toContain("Nucleo Milano 2");
    expect(remB).not.toContain("Nucleo Verona");

    // 2. Swap proposal in Group A cites Only Verona via tg://user?id= inline mention
    await orch.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "sw-a-1",
        chatId: "-100101",
        chatName: "Condominio Aurora — Scala A (Rinominata)",
        isGroup: true,
        senderId: "10001",
        senderName: "Shared User",
        text: "/scambio Nucleo Verona 2",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      adapter,
      now
    );
    const swapReply = adapter.groupMessages.at(-1)?.text ?? "";
    expect(swapReply).toContain("[Only Verona](tg://user?id=10002)");
    expect(swapReply).not.toContain("Nucleo Milano");
    expect((await localRepo.getGroupById(groupA.id))?.name).toBe("Condominio Aurora — Scala A (Rinominata)");

    // 3. /calendario returns signed URLs; /calendario rigenera rotates Group A token without touching Group B
    await orch.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "cal-a-1",
        chatId: "-100101",
        chatName: "Condominio Aurora — Scala A (Rinominata)",
        isGroup: true,
        senderId: "10001",
        senderName: "Shared User",
        text: "/calendario",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      adapter,
      now
    );
    const calReply = adapter.groupMessages.at(-1)?.text ?? "";
    expect(calReply).toContain("?exp=");
    expect(calReply).toContain("&sig=");
    expect(calReply).toContain(".ics?sig=");

    await orch.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "cal-rot-1",
        chatId: "-100101",
        chatName: "Condominio Aurora — Scala A (Rinominata)",
        isGroup: true,
        senderId: "10001",
        senderName: "Shared User",
        text: "/calendario rigenera",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      adapter,
      now
    );
    const rotatedA = (await localRepo.getGroupById(groupA.id))!;
    const unchangedB = (await localRepo.getGroupById(groupB.id))!;
    expect(rotatedA.publicToken).not.toBe(groupA.publicToken);
    expect(unchangedB.publicToken).toBe(groupB.publicToken);
    expect(adapter.groupMessages.at(-1)?.text).toContain(rotatedA.publicToken);
    expect(adapter.groupMessages.at(-1)?.text).toContain("revocati");

    // 4. Multi-municipality user in DM receives neutral recycling answer and group prompt for /regolamento
    await orch.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "dm-multi-dove",
        chatId: "10001",
        isGroup: false,
        senderId: "10001",
        senderName: "Shared User",
        text: "/dove pile",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      adapter,
      now
    );
    expect(lastWasteMuni).toBeNull();
    expect(lastWasteRules).toBeNull();

    await orch.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "dm-multi-reg",
        chatId: "10001",
        isGroup: false,
        senderId: "10001",
        senderName: "Shared User",
        text: "/regolamento",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      adapter,
      now
    );
    expect(adapter.directMessages.at(-1)?.text).toContain("Comuni diversi");
    expect(adapter.directMessages.at(-1)?.text).not.toContain("Verona");
    expect(adapter.directMessages.at(-1)?.text).not.toContain("Milano");

    // 5. Verify anonymous analytics recorded events with pseudonymized IDs and ZERO PII
    const data = await analytics.getDashboardData({ hours: 24, limit: 100 });
    expect(data.totals.totalEvents).toBeGreaterThanOrEqual(5);
    expect(data.totals.uniqueUsers).toBeGreaterThanOrEqual(1);
    expect(data.totals.uniqueGroups).toBeGreaterThanOrEqual(1);
    const serialized = JSON.stringify(data);
    for (const pii of [
      "10001",
      "10002",
      "20002",
      "Shared User",
      "Only Verona",
      "Only Milano",
      "shareduser",
      "milanomember",
      "Condominio Aurora",
      "Residenza Parco",
      "Nucleo Verona",
      "Nucleo Milano",
      "/dove pile",
      "/scambio Nucleo Verona 2",
    ]) {
      expect(serialized).not.toContain(pii);
    }
    for (const ev of data.recentEvents) {
      if (ev.anonUserId) expect(ev.anonUserId).toMatch(/^u_[0-9a-f]{16}$/);
      if (ev.anonGroupId) expect(ev.anonGroupId).toMatch(/^g_[0-9a-f]{16}$/);
    }
  });

  it("dispatches personal Dec 31 year-end recap DMs once per user, skips inactive users, marks unreachable users, and leaks zero group info", async () => {
    const localDb = createInMemoryD1();
    const localRepo = new CondoRepository(localDb);
    const analytics = new AnalyticsService(localDb, "recap-salt");
    const orch = new BotOrchestrator(
      localRepo,
      createMockLLM(),
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 2,
        yearEndRecapTime: "18:00",
        yearEndRecapsPerTick: 10,
      },
      analytics
    );

    const { group } = await localRepo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100555",
      name: "Condominio Segreto 2026",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    await localRepo.updateGroupOnboarding(group.id, { onboardingState: "active" });

    await localRepo.upsertParticipants(group.id, [
      { externalUserId: "u-active", displayName: "Anna" },
      { externalUserId: "u-unreach", displayName: "Paolo" },
      { externalUserId: "u-idle", displayName: "Silent" },
    ]);

    const mActive = (await localRepo.getMemberByExternalUser(group.id, "u-active"))!;
    const mUnreach = (await localRepo.getMemberByExternalUser(group.id, "u-unreach"))!;
    const hhActive = await localRepo.createHousehold({ groupId: group.id, label: "Famiglia Anna", participates: true, rotationOrder: 0 });
    const hhUnreach = await localRepo.createHousehold({ groupId: group.id, label: "Famiglia Paolo", participates: true, rotationOrder: 1 });

    await localRepo.assignMemberToHousehold({ memberId: mActive.id, householdId: hhActive.id, participates: true, isPrimaryContact: true, censusStatus: "confirmed" });
    await localRepo.assignMemberToHousehold({ memberId: mUnreach.id, householdId: hhUnreach.id, participates: true, isPrimaryContact: true, censusStatus: "confirmed" });

    await localRepo.replaceFutureShifts(group.id, "2026-01-01", [
      { groupId: group.id, shiftDate: "2026-03-02", binName: "plastica", householdId: hhActive.id, status: "completed", note: null },
      { groupId: group.id, shiftDate: "2026-03-09", binName: "plastica", householdId: hhActive.id, status: "completed", note: null },
      { groupId: group.id, shiftDate: "2026-05-04", binName: "carta", householdId: hhActive.id, status: "scheduled", note: null },
      { groupId: group.id, shiftDate: "2026-06-01", binName: "umido", householdId: hhUnreach.id, status: "completed", note: null },
    ]);

    await analytics.record({
      eventType: "natural_language",
      channel: "telegram",
      chatScope: "dm",
      rawUserId: "u-active",
      action: "waste_question",
      status: "ok",
    });

    const delivered: Array<{ userId: string; text: string }> = [];
    let dmAttempts = 0;
    const fakeAdapter: ChannelAdapter = {
      channel: "telegram",
      async sendMessage() { return true; },
      async sendDirectMessage(userId, text) {
        dmAttempts++;
        if (userId === "u-unreach") return false;
        delivered.push({ userId, text });
        return true;
      },
      async fetchGroupParticipants() { return []; },
    };

    // Before 18:00 local time on Dec 31 (16:00 Europe/Rome = 15:00 UTC) -> nothing sent
    const tooEarly = new Date("2026-12-31T15:00:00.000Z");
    const tickEarly = await orch.runScheduledTick(() => fakeAdapter, tooEarly);
    expect(tickEarly.yearEndRecapsSent).toBe(0);
    expect(dmAttempts).toBe(0);

    // At 18:30 Europe/Rome (17:30 UTC) on Dec 31 -> sends recap to u-active, marks u-unreach unreachable, skips u-idle
    const recapTime = new Date("2026-12-31T17:30:00.000Z");
    const tick1 = await orch.runScheduledTick(() => fakeAdapter, recapTime);
    expect(tick1.yearEndRecapsSent).toBe(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.userId).toBe("u-active");
    expect(delivered[0]?.text).toContain("Com'è andato il tuo 2026 con EcoTurni");
    expect(delivered[0]?.text).toContain("*3*");
    expect(delivered[0]?.text).toContain("*2*");
    expect(delivered[0]?.text).toContain("Plastica");
    expect(delivered[0]?.text).toContain("Marzo");
    expect(delivered[0]?.text).toContain("Buon 2027");
    expect(delivered[0]?.text).not.toContain("Condominio Segreto 2026");
    expect(delivered[0]?.text).not.toContain("Famiglia Paolo");
    expect(delivered[0]?.text).not.toContain("/c/");

    // Second tick on Dec 31 -> fully deduplicated (no retries for sent, unreachable, or skipped)
    const tick2 = await orch.runScheduledTick(() => fakeAdapter, recapTime);
    expect(tick2.yearEndRecapsSent).toBe(0);
    expect(dmAttempts).toBe(2); // only the original u-active + u-unreach attempts

    // Verify durable versioned zero-PII snapshots recorded for sent, unreachable, and skipped
    const annual = await analytics.getAnnualAnalytics({ year: 2026 });
    expect(annual.recapDelivery.sent).toBe(1);
    expect(annual.recapDelivery.unreachable).toBe(1);
    expect(annual.recapDelivery.skipped).toBe(1);
    expect(annual.recapDelivery.snapshotsCount).toBe(3);
    expect(annual.recapDelivery.schemaVersions).toEqual([1]);
    const serializedSnapshots = JSON.stringify(annual.snapshotsPreview);
    expect(serializedSnapshots).not.toContain("Condominio Segreto 2026");
    expect(serializedSnapshots).not.toContain("Famiglia Paolo");
    expect(serializedSnapshots).not.toContain("u-active");

    // On-demand /riepilogo after automatic send must NOT downgrade delivery_status from 'sent' to 'on_demand'
    await orch.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "dm-recap-after-sent",
        chatId: "u-active",
        isGroup: false,
        senderId: "u-active",
        senderName: "Mario",
        text: "/riepilogo 2026",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: recapTime.toISOString(),
      },
      fakeAdapter,
      recapTime
    );
    const annualAfter = await analytics.getAnnualAnalytics({ year: 2026 });
    const sentSnapshots = annualAfter.snapshotsPreview.filter((s) => s.deliveryStatus === "sent");
    expect(sentSnapshots).toHaveLength(1);
    expect(sentSnapshots[0]?.metrics).toMatchObject({
      totalShifts: 3,
      completedShifts: 2,
      topBin: "Plastica",
    });
    expect(JSON.stringify(sentSnapshots[0]?.metrics)).not.toContain("Mario");
  });

  it("never sends automatic year-end recap DMs to residents of muted/silent-staging or non-active groups and aggregates only live-group activity", async () => {
    const localDb = createInMemoryD1();
    const localRepo = new CondoRepository(localDb);
    const analytics = new AnalyticsService(localDb, "recap-live-salt");
    const orch = new BotOrchestrator(
      localRepo,
      createMockLLM(),
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 2,
        yearEndRecapTime: "18:00",
        yearEndRecapsPerTick: 10,
      },
      analytics
    );

    const { group: liveGroup } = await localRepo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100701",
      name: "Condominio Live Test",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    await localRepo.updateGroupOnboarding(liveGroup.id, { onboardingState: "active" });

    const { group: mutedGroup } = await localRepo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100702",
      name: "Condominio Staging Test",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    await localRepo.updateGroupOnboarding(mutedGroup.id, {
      onboardingState: "active",
      remindersMuted: true,
    });

    const { group: setupGroup } = await localRepo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100703",
      name: "Condominio Setup Test",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    await localRepo.updateGroupOnboarding(setupGroup.id, { onboardingState: "awaiting_schedule" });

    await localRepo.upsertParticipants(liveGroup.id, [
      { externalUserId: "u-both", displayName: "Mario Rossi" },
    ]);
    await localRepo.upsertParticipants(mutedGroup.id, [
      { externalUserId: "u-both", displayName: "Mario Rossi" },
      { externalUserId: "u-staging-only", displayName: "Luca Bianchi" },
    ]);
    await localRepo.upsertParticipants(setupGroup.id, [
      { externalUserId: "u-setup-only", displayName: "Anna Verdi" },
    ]);

    const assign = async (groupId: string, userId: string, label: string) => {
      const m = (await localRepo.getMemberByExternalUser(groupId, userId))!;
      const hh = await localRepo.createHousehold({ groupId, label, participates: true, rotationOrder: 0 });
      await localRepo.assignMemberToHousehold({ memberId: m.id, householdId: hh.id, participates: true, isPrimaryContact: true, censusStatus: "confirmed" });
      return hh;
    };
    const hhLive = await assign(liveGroup.id, "u-both", "Famiglia Live");
    const hhMutedBoth = await assign(mutedGroup.id, "u-both", "Famiglia Staging Mario");
    const hhMutedOnly = await assign(mutedGroup.id, "u-staging-only", "Famiglia Staging Luca");
    const hhSetup = await assign(setupGroup.id, "u-setup-only", "Famiglia Setup");

    await localRepo.replaceFutureShifts(liveGroup.id, "2026-01-01", [
      { groupId: liveGroup.id, shiftDate: "2026-04-06", binName: "carta", householdId: hhLive.id, status: "completed", note: null },
    ]);
    await localRepo.replaceFutureShifts(mutedGroup.id, "2026-01-01", [
      { groupId: mutedGroup.id, shiftDate: "2026-12-07", binName: "vetro", householdId: hhMutedBoth.id, status: "scheduled", note: null },
      { groupId: mutedGroup.id, shiftDate: "2026-12-14", binName: "vetro", householdId: hhMutedBoth.id, status: "scheduled", note: null },
      { groupId: mutedGroup.id, shiftDate: "2026-12-21", binName: "umido", householdId: hhMutedOnly.id, status: "scheduled", note: null },
    ]);
    await localRepo.replaceFutureShifts(setupGroup.id, "2026-01-01", [
      { groupId: setupGroup.id, shiftDate: "2026-12-28", binName: "plastica", householdId: hhSetup.id, status: "scheduled", note: null },
    ]);

    const delivered: Array<{ userId: string; text: string }> = [];
    const fakeAdapter: ChannelAdapter = {
      channel: "telegram",
      async sendMessage() { return true; },
      async sendDirectMessage(userId, text) {
        delivered.push({ userId, text });
        return true;
      },
      async fetchGroupParticipants() { return []; },
    };

    const recapTime = new Date("2026-12-31T17:30:00.000Z");
    const tick = await orch.runScheduledTick(() => fakeAdapter, recapTime);
    expect(tick.yearEndRecapsSent).toBe(1);
    expect(delivered.map((d) => d.userId)).toEqual(["u-both"]);
    expect(delivered[0]?.text).toContain("Carta");
    expect(delivered[0]?.text).not.toContain("Vetro");
    expect(delivered[0]?.text).not.toContain("Condominio Staging Test");

    const stats = await localRepo.getLatestYearEndRecapDeliveryStats();
    expect(stats).toEqual({ year: 2026, sent: 1, skipped: 0, unreachable: 0 });
    expect(await localRepo.listPendingYearEndRecapUsers(2026, 50)).toEqual([]);
  });

  it("answers private-chat questions about the bot's own messages deterministically without LLM hallucinations, with delivery counts only for admins", async () => {
    const localDb = createInMemoryD1();
    const localRepo = new CondoRepository(localDb);
    const analytics = new AnalyticsService(localDb, "meta-dm-salt");
    const adminAuth = new AdminAuthService(localDb, {
      publicBaseUrl: "https://ecoturni.example.com",
      sessionSecret: "meta-dm-session-secret",
      analyticsSalt: "meta-dm-salt",
      allowlist: {
        telegramUserIds: [],
        telegramUsernames: [],
        whatsappNumbers: ["390001112222"],
      },
    });
    const throwingLlm: LLMClient = {
      ...createMockLLM(),
      async parseUserIntent() { throw new Error("router must not be called"); },
      async classifyWasteItem() { throw new Error("waste classifier must not be called"); },
      async parseAdminStagingCommands() { throw new Error("staging router must not be called"); },
    };
    const orch = new BotOrchestrator(
      localRepo,
      throwingLlm,
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 2,
      },
      analytics,
      adminAuth
    );
    await localRepo.markYearEndRecapStatus({ channel: "whatsapp", externalUserId: "90030001@lid", year: 2026, status: "sent" });
    await localRepo.markYearEndRecapStatus({ channel: "whatsapp", externalUserId: "90030002@lid", year: 2026, status: "skipped" });

    const adapter = new MockAdapter();
    const now = new Date("2026-12-31T17:11:00.000Z");
    const { group: stagingGroup } = await localRepo.findOrCreateGroup({
      channel: "whatsapp",
      externalChatId: "120363000000000199@g.us",
      name: "Condominio Staging Meta Test",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    await localRepo.updateGroupOnboarding(stagingGroup.id, {
      onboardingState: "active",
      remindersMuted: true,
    });
    await localRepo.upsertAdminSilentStaging({
      channel: "whatsapp",
      adminUserId: "390001112222@s.whatsapp.net",
      targetGroupId: stagingGroup.id,
      armedSilentJoin: false,
      expiresAtIso: new Date(now.getTime() + 60 * 60_000).toISOString(),
    });
    const sendDm = async (senderId: string, text: string, eventId: string) => {
      await orch.handleEvent(
        {
          type: "message",
          channel: "whatsapp",
          eventId,
          chatId: senderId,
          isGroup: false,
          senderId,
          senderName: "Mario Rossi",
          text,
          isMentioningBot: false,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        adapter,
        now
      );
      return adapter.directMessages.at(-1)?.text ?? "";
    };

    const residentReply = await sendDm(
      "390009998888@s.whatsapp.net",
      "È stato inviato questo messaggio anche ad altri condomini?",
      "meta-dm-1"
    );
    expect(residentReply).toContain("Messaggi automatici di EcoTurni");
    expect(residentReply).toContain("Riepilogo annuale");
    expect(residentReply).not.toContain("Dettaglio admin");
    expect(residentReply).not.toContain("conversazione privata 1-a-1");

    const adminReply = await sendDm("390001112222@s.whatsapp.net", "Messaggi simili invece?", "meta-dm-2");
    expect(adminReply).toContain("Messaggi automatici di EcoTurni");
    expect(adminReply).toContain("Dettaglio admin — riepilogo 2026");
    expect(adminReply).toContain("Inviati in privato: *1*");
    expect(adminReply).toContain("Saltati (nessuna attività): *1*");
    expect(adminReply).not.toContain("90030001");

    const adminStagingQuestionReply = await sendDm(
      "390001112222@s.whatsapp.net",
      "È stato inviato questo messaggio anche ad altri condomini?",
      "meta-dm-3"
    );
    expect(adminStagingQuestionReply).toContain("Messaggi automatici di EcoTurni");
    expect(adminStagingQuestionReply).toContain("Dettaglio admin — riepilogo 2026");
    expect(adminStagingQuestionReply).not.toContain("conversazione privata 1-a-1");
  });

  it("serves on-demand /riepilogo and natural-language year_recap safely in DM and strictly scoped per group in group chats", async () => {
    const adapter = new MockAdapter();
    const localDb = createInMemoryD1();
    const localRepo = new CondoRepository(localDb);
    const analytics = new AnalyticsService(localDb, "ondemand-salt");

    const baseLlm = createMockLLM();
    const spyLlm: LLMClient = {
      ...baseLlm,
      async parseUserIntent(params) {
        if (/com'è andato il mio 2026/i.test(params.messageText)) {
          return {
            intent: "year_recap",
            targetHouseholdHint: null,
            wasteItemQuery: null,
            binFilter: null,
            targetDateIso: null,
            municipalityName: null,
            regulationText: null,
            recapYear: 2026,
            conversationalReply: null,
          };
        }
        return baseLlm.parseUserIntent(params);
      },
    };

    const orch = new BotOrchestrator(
      localRepo,
      spyLlm,
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 2,
      },
      analytics
    );

    const { group: groupA } = await localRepo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100701",
      name: "Scala A Segreta",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    const { group: groupB } = await localRepo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100702",
      name: "Scala B Segreta",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });

    await localRepo.upsertParticipants(groupA.id, [{ externalUserId: "u-multi", displayName: "Elena" }]);
    await localRepo.upsertParticipants(groupB.id, [{ externalUserId: "u-multi", displayName: "Elena" }]);

    const mA = (await localRepo.getMemberByExternalUser(groupA.id, "u-multi"))!;
    const mB = (await localRepo.getMemberByExternalUser(groupB.id, "u-multi"))!;
    const hhA = await localRepo.createHousehold({ groupId: groupA.id, label: "Elena A", participates: true, rotationOrder: 0 });
    const hhB = await localRepo.createHousehold({ groupId: groupB.id, label: "Elena B", participates: true, rotationOrder: 0 });
    const hhB2 = await localRepo.createHousehold({ groupId: groupB.id, label: "Altro B", participates: true, rotationOrder: 1 });

    await localRepo.assignMemberToHousehold({ memberId: mA.id, householdId: hhA.id, participates: true, isPrimaryContact: true, censusStatus: "confirmed" });
    await localRepo.assignMemberToHousehold({ memberId: mB.id, householdId: hhB.id, participates: true, isPrimaryContact: true, censusStatus: "confirmed" });

    await localRepo.replaceFutureShifts(groupA.id, "2026-01-01", [
      { groupId: groupA.id, shiftDate: "2026-04-06", binName: "vetro", householdId: hhA.id, status: "completed", note: null },
      { groupId: groupA.id, shiftDate: "2026-04-13", binName: "carta", householdId: hhA.id, status: "scheduled", note: null },
    ]);
    await localRepo.replaceFutureShifts(groupB.id, "2026-01-01", [
      { groupId: groupB.id, shiftDate: "2026-07-06", binName: "umido", householdId: hhB.id, status: "completed", note: null },
      { groupId: groupB.id, shiftDate: "2026-07-13", binName: "umido", householdId: hhB.id, status: "completed", note: null },
      { groupId: groupB.id, shiftDate: "2026-07-20", binName: "umido", householdId: hhB.id, status: "scheduled", note: null },
      { groupId: groupB.id, shiftDate: "2026-07-27", binName: "umido", householdId: hhB2.id, status: "scheduled", note: null },
    ]);

    const swapB = await localRepo.createShiftSwap({
      groupId: groupB.id,
      requesterHouseholdId: hhB.id,
      targetHouseholdId: hhB2.id,
      requesterWeekStart: "2026-07-06",
      targetWeekStart: "2026-07-27",
    });
    await localRepo.applySwap(swapB);

    const now = new Date("2026-12-28T10:00:00.000Z");

    // 1. DM slash /riepilogo 2026 aggregates user's own stats across both groups without leaking group names
    await orch.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "dm-recap-cmd",
        chatId: "u-multi",
        isGroup: false,
        senderId: "u-multi",
        senderName: "Elena",
        text: "/riepilogo 2026",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      adapter,
      now
    );
    const dmCmdReply = adapter.directMessages.at(-1)?.text ?? "";
    expect(dmCmdReply).toContain("Com'è andato il tuo 2026 con EcoTurni");
    expect(dmCmdReply).toContain("Turni di esposizione:* *5*");
    expect(dmCmdReply).toContain("Scambi turno conclusi:* *1*");
    expect(dmCmdReply).not.toContain("Scala A Segreta");
    expect(dmCmdReply).not.toContain("Scala B Segreta");
    expect(dmCmdReply).not.toContain("Altro B");
    expect(dmCmdReply).not.toContain("/c/");

    // 2. DM natural language "Com'è andato il mio 2026?"
    await orch.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "dm-recap-nl",
        chatId: "u-multi",
        isGroup: false,
        senderId: "u-multi",
        senderName: "Elena",
        text: "Com'è andato il mio 2026?",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      adapter,
      now
    );
    expect(adapter.directMessages.at(-1)?.text).toContain("Com'è andato il tuo 2026 con EcoTurni");

    // 3. Group A /riepilogo counts ONLY Group A (2 shifts, 0 swaps, NO Umido / Luglio from Group B)
    await orch.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "grp-a-recap",
        chatId: "-100701",
        chatName: "Scala A Segreta",
        isGroup: true,
        senderId: "u-multi",
        senderName: "Elena",
        text: "/riepilogo 2026",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      adapter,
      now
    );
    const grpAReply = adapter.groupMessages.at(-1)?.text ?? "";
    expect(grpAReply).toContain("Turni di esposizione:* *2*");
    expect(grpAReply).not.toContain("Scambi turno conclusi");
    expect(grpAReply).not.toContain("Umido");
    expect(grpAReply).not.toContain("Luglio");
    expect(grpAReply).not.toContain("Scala B Segreta");
  });

  it("answers general waste questions in DM for users with zero group memberships without leaking configured groups", async () => {
    const db = createInMemoryD1();
    const localRepo = new CondoRepository(db);
    const analytics = new AnalyticsService(db, "unlinked-dm-salt");
    const adapter = new MockAdapter();

    // Seed a secret configured group on another channel
    const { group: secretGroup } = await localRepo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100999",
      name: "Condominio Segreto",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    await localRepo.updateGroupOnboarding(secretGroup.id, {
      municipality: "Comune Segreto",
      wasteRulesText: "Regola segreta: isola ecologica aperta solo il martedi 14-16.",
      onboardingState: "active",
    });

    const classifyCalls: Array<{
      municipality: string | null;
      wasteRulesText: string | null;
      isPrivateChat?: boolean;
    }> = [];

    const mockLlm: LLMClient = {
      isConfigured: true,
      async parseCensusReply() {
        throw new Error("unused");
      },
      async extractMunicipalSchedule() {
        throw new Error("unused");
      },
      async extractExistingCalendar() {
        throw new Error("unused");
      },
      async extractWasteRegulation() {
        throw new Error("unused");
      },
      async summarizeWasteRegulation() {
        throw new Error("unused");
      },
      async classifyWasteItem(params) {
        classifyCalls.push({
          municipality: params.municipality,
          wasteRulesText: params.wasteRulesText,
          isPrivateChat: params.isPrivateChat,
        });
        return "📍 *Isole Ecologiche*\n\n• Per orari esatti locali aggiungi il bot al tuo gruppo condominiale.";
      },
      async parseUserIntent(params) {
        if (/isole ecologiche/i.test(params.messageText)) {
          return {
            intent: "waste_question",
            targetHouseholdHint: null,
            wasteItemQuery: params.messageText,
            binFilter: null,
            targetDateIso: null,
            municipalityName: null,
            regulationText: null,
            conversationalReply: null,
          };
        }
        return {
          intent: "unknown",
          targetHouseholdHint: null,
          wasteItemQuery: null,
          binFilter: null,
          targetDateIso: null,
          municipalityName: null,
          regulationText: null,
          conversationalReply: null,
        };
      },
    };

    const waAdapter = {
      channel: "whatsapp" as const,
      async sendMessage(msg: Parameters<typeof adapter.sendMessage>[0]) {
        return adapter.sendMessage(msg);
      },
      async sendDirectMessage(userId: string, text: string) {
        return adapter.sendDirectMessage(userId, text);
      },
      async fetchGroupParticipants() {
        return adapter.fetchGroupParticipants();
      },
    };

    const orch = new BotOrchestrator(
      localRepo,
      mockLlm,
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 2,
      },
      analytics
    );

    const now = new Date("2026-12-28T20:25:00.000Z");

    // 1. Greeting returns welcome message mentioning /inizia
    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "wa-greet",
        chatId: "390001112222@s.whatsapp.net",
        isGroup: false,
        senderId: "390001112222@s.whatsapp.net",
        senderName: "Nuovo Utente",
        text: "Ciao",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      waAdapter,
      now
    );
    expect(adapter.directMessages.at(-1)?.text).toContain("/inizia");
    expect(classifyCalls).toHaveLength(0);

    // 2. Waste question runs LLM with strictly neutral null municipality/rules (zero leakage from Telegram group)
    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "wa-waste",
        chatId: "390001112222@s.whatsapp.net",
        isGroup: false,
        senderId: "390001112222@s.whatsapp.net",
        senderName: "Nuovo Utente",
        text: "Quali sono gli orari delle isole ecologiche?",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      waAdapter,
      now
    );
    expect(classifyCalls).toHaveLength(1);
    expect(classifyCalls[0]).toEqual({
      municipality: null,
      wasteRulesText: null,
      isPrivateChat: true,
    });
    const wasteReply = adapter.directMessages.at(-1)?.text ?? "";
    expect(wasteReply).toContain("Isole Ecologiche");
    expect(wasteReply).not.toContain("Comune Segreto");
    expect(wasteReply).not.toContain("Regola segreta");

    // 3. Group info query is deterministically blocked for privacy
    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "wa-priv",
        chatId: "390001112222@s.whatsapp.net",
        isGroup: false,
        senderId: "390001112222@s.whatsapp.net",
        senderName: "Nuovo Utente",
        text: "Quanti condomini hai configurati?",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      waAdapter,
      now
    );
    const blockedReply = adapter.directMessages.at(-1)?.text ?? "";
    expect(blockedReply).toContain("Informazioni condominiali non disponibili in chat privata");
    expect(blockedReply).not.toContain("Condominio Segreto");
  });

  it("supports personal /comune and natural-language switching in DM isolated from groups and resolves multi-municipality rules", async () => {
    const db = createInMemoryD1();
    const localRepo = new CondoRepository(db);
    const analytics = new AnalyticsService(db, "personal-comune-salt");
    const adapter = new MockAdapter();

    // Seed two groups for the same user in two different municipalities
    const { group: groupVr } = await localRepo.findOrCreateGroup({
      channel: "whatsapp",
      externalChatId: "grp-vr@g.us",
      name: "Condominio VR Segreto",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    await localRepo.updateGroupOnboarding(groupVr.id, {
      municipality: "Verona (AMIA)",
      wasteRulesText: "Regola Verona: vetro nella campana verde.",
      onboardingState: "active",
    });
    await localRepo.upsertParticipants(groupVr.id, [
      { externalUserId: "wa-user-1@s.whatsapp.net", displayName: "Anna" },
    ]);

    const { group: groupMi } = await localRepo.findOrCreateGroup({
      channel: "whatsapp",
      externalChatId: "grp-mi@g.us",
      name: "Condominio MI Segreto",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    await localRepo.updateGroupOnboarding(groupMi.id, {
      municipality: "Milano (AMSA)",
      wasteRulesText: "Regola Milano: vetro nel bidone verde.",
      onboardingState: "active",
    });
    await localRepo.upsertParticipants(groupMi.id, [
      { externalUserId: "wa-user-1@s.whatsapp.net", displayName: "Anna" },
    ]);

    const classifyCalls: Array<{
      municipality: string | null;
      wasteRulesText: string | null;
    }> = [];

    const mockLlm: LLMClient = {
      isConfigured: true,
      async parseCensusReply() {
        throw new Error("unused");
      },
      async extractMunicipalSchedule() {
        throw new Error("unused");
      },
      async extractExistingCalendar() {
        throw new Error("unused");
      },
      async extractWasteRegulation() {
        throw new Error("unused");
      },
      async summarizeWasteRegulation() {
        throw new Error("unused");
      },
      async classifyWasteItem(params) {
        classifyCalls.push({
          municipality: params.municipality,
          wasteRulesText: params.wasteRulesText,
        });
        return `Ok per ${params.municipality ?? "generico"}`;
      },
      async parseUserIntent(params) {
        const m = params.messageText.match(/comune\s+(?:a|in)\s+([A-Za-z\s]+)/i);
        if (m) {
          return {
            intent: "update_municipality",
            targetHouseholdHint: null,
            wasteItemQuery: null,
            binFilter: null,
            targetDateIso: null,
            municipalityName: m[1]!.trim(),
            regulationText: null,
            conversationalReply: null,
          };
        }
        return {
          intent: "waste_question",
          targetHouseholdHint: null,
          wasteItemQuery: params.messageText,
          binFilter: null,
          targetDateIso: null,
          municipalityName: null,
          regulationText: null,
          conversationalReply: null,
        };
      },
    };

    const waAdapter = {
      channel: "whatsapp" as const,
      async sendMessage(msg: Parameters<typeof adapter.sendMessage>[0]) {
        return adapter.sendMessage(msg);
      },
      async sendDirectMessage(userId: string, text: string) {
        return adapter.sendDirectMessage(userId, text);
      },
      async fetchGroupParticipants() {
        return adapter.fetchGroupParticipants();
      },
    };

    const orch = new BotOrchestrator(
      localRepo,
      mockLlm,
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 2,
      },
      analytics
    );

    const now = new Date("2026-12-28T21:00:00.000Z");
    const sendDm = (id: string, text: string) =>
      orch.handleEvent(
        {
          type: "message",
          channel: "whatsapp",
          eventId: id,
          chatId: "wa-user-1@s.whatsapp.net",
          isGroup: false,
          senderId: "wa-user-1@s.whatsapp.net",
          senderName: "Anna",
          text,
          isMentioningBot: false,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        waAdapter,
        now
      );

    // 1. /comune when unset does NOT leak any group's municipality
    await sendDm("m-1", "/comune");
    const unsetReply = adapter.directMessages.at(-1)?.text ?? "";
    expect(unsetReply).toContain("non impostato");
    expect(unsetReply).not.toContain("Verona (AMIA)");
    expect(unsetReply).not.toContain("Milano (AMSA)");
    expect(unsetReply).not.toContain("Condominio VR Segreto");

    // 2. /comune Verona saves personal preference and matches Verona's rules without mutating groups
    await sendDm("m-2", "/comune Verona");
    expect(adapter.directMessages.at(-1)?.text).toContain("Verona");
    expect(await localRepo.getUserDmMunicipality("whatsapp", "wa-user-1@s.whatsapp.net")).toBe(
      "Verona"
    );

    await sendDm("m-3", "Dove butto il vetro?");
    expect(classifyCalls.at(-1)).toEqual({
      municipality: "Verona (AMIA)",
      wasteRulesText: "Regola Verona: vetro nella campana verde.",
    });

    // 3. Natural language switch changes personal preference to Milano and matches Milano's rules
    await sendDm("m-4", "Imposta il comune a Milano");
    expect(await localRepo.getUserDmMunicipality("whatsapp", "wa-user-1@s.whatsapp.net")).toBe(
      "Milano"
    );
    await sendDm("m-5", "Dove butto la plastica?");
    expect(classifyCalls.at(-1)).toEqual({
      municipality: "Milano (AMSA)",
      wasteRulesText: "Regola Milano: vetro nel bidone verde.",
    });

    // 4. Groups remain completely untouched
    expect((await localRepo.getGroupById(groupVr.id))?.municipality).toBe("Verona (AMIA)");
    expect((await localRepo.getGroupById(groupMi.id))?.municipality).toBe("Milano (AMSA)");

    // 5. /comune reset clears personal preference
    await sendDm("m-6", "/comune reset");
    expect(await localRepo.getUserDmMunicipality("whatsapp", "wa-user-1@s.whatsapp.net")).toBeNull();
    expect(adapter.directMessages.at(-1)?.text).toContain("rimosso");
  });

  it("shares public municipal regulations with unlinked WhatsApp DMs and supports quoted image replies", async () => {
    const db = createInMemoryD1();
    const localRepo = new CondoRepository(db);
    const analytics = new AnalyticsService(db, "test-salt");
    const adapter = new MockAdapter();

    const classifyCalls: Array<{
      queryText: string;
      municipality: string | null;
      wasteRulesText: string | null;
      hasMedia: boolean;
      mediaKind?: string;
    }> = [];
    let summarizeCalls = 0;

    const mockLlm: LLMClient = {
      isConfigured: true,
      async parseCensusReply() {
        throw new Error("unused");
      },
      async extractMunicipalSchedule() {
        throw new Error("unused");
      },
      async extractExistingCalendar() {
        throw new Error("unused");
      },
      async extractWasteRegulation() {
        throw new Error("unused");
      },
      async summarizeWasteRegulation() {
        summarizeCalls += 1;
        return "• *Carta*: libri e riviste\n\n• *Isole Ecologiche*: lun-sab 08:00-18:00";
      },
      async classifyWasteItem(params) {
        classifyCalls.push({
          queryText: params.queryText,
          municipality: params.municipality,
          wasteRulesText: params.wasteRulesText,
          hasMedia: Boolean(params.media),
          mediaKind: params.media?.kind,
        });
        return "♻️ *Risposta*\n\n• Info AMIA Verona";
      },
      async parseUserIntent(params) {
        return {
          intent: "waste_question",
          targetHouseholdHint: null,
          wasteItemQuery: params.messageText,
          binFilter: null,
          targetDateIso: null,
          municipalityName: null,
          regulationText: null,
          conversationalReply: null,
        };
      },
    };

    const tgAdapter = new MockAdapter();
    const waAdapter = {
      channel: "whatsapp" as const,
      async sendMessage(msg: Parameters<typeof adapter.sendMessage>[0]) {
        return adapter.sendMessage(msg);
      },
      async sendDirectMessage(userId: string, text: string) {
        return adapter.sendDirectMessage(userId, text);
      },
      async fetchGroupParticipants() {
        return adapter.fetchGroupParticipants();
      },
    };

    const orch = new BotOrchestrator(
      localRepo,
      mockLlm,
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 2,
      },
      analytics
    );

    const now = new Date("2026-12-28T22:20:00.000Z");

    // 1. Save official regulation in a Telegram group via update_regulation + confirmation
    const { group: tgGroup } = await localRepo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100999888",
      name: "Condominio Telegram Riservato",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    const amiaRules =
      "Regolamento AMIA Verona: Carta (libri, riviste). Isole Ecologiche: lun-sab 08:00-18:00. Numero verde: 800 904363.";
    await localRepo.updateGroupOnboarding(tgGroup.id, {
      municipality: "Verona (AMIA)",
      pendingActionJson: JSON.stringify({
        type: "update_regulation",
        municipality: "Verona (AMIA)",
        wasteRulesText: amiaRules,
        requestedBy: "Admin",
        requestedByUserId: "100",
        createdAtIso: now.toISOString(),
      }),
    });

    await orch.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "tg-confirm",
        chatId: "-100999888",
        isGroup: true,
        senderId: "100",
        senderName: "Admin",
        text: "/confermo",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      tgAdapter,
      now
    );

    // Group-level /confermo must NOT pollute the shared cross-tenant municipal_regulations table
    expect(await localRepo.findMunicipalRegulation("Verona")).toBeNull();

    // Seed the curated, verified public municipal regulation (admin/migration path)
    await localRepo.upsertMunicipalRegulation({
      municipalityName: "Verona (AMIA)",
      wasteRulesText: amiaRules,
      verified: true,
    });
    const storedReg = await localRepo.findMunicipalRegulation("Verona");
    expect(storedReg?.municipalityName).toBe("Verona (AMIA)");
    expect(storedReg?.wasteRulesText).toBe(amiaRules);

    // 2. Unlinked WhatsApp DM user sets /comune Verona and gets Verona AMIA rules (zero group leak)
    const sendWaDm = (
      id: string,
      text: string,
      extra?: { replyToText?: string; media?: { kind: "image"; mimeType: string; dataBase64: string } }
    ) =>
      orch.handleEvent(
        {
          type: "message",
          channel: "whatsapp",
          eventId: id,
          chatId: "wa-unlinked@s.whatsapp.net",
          isGroup: false,
          senderId: "wa-unlinked@s.whatsapp.net",
          senderName: "Utente",
          text,
          isMentioningBot: false,
          isReplyToBot: false,
          replyToText: extra?.replyToText,
          media: extra?.media,
          timestampIso: now.toISOString(),
        },
        waAdapter,
        now
      );

    await sendWaDm("wa-1", "/comune Verona");
    const setReply = adapter.directMessages.at(-1)?.text ?? "";
    expect(setReply).toContain("Regolamento comunale disponibile");
    expect(setReply).toContain("Verona (AMIA)");
    expect(setReply).not.toContain("Condominio Telegram Riservato");

    await sendWaDm("wa-2", "Quali sono gli orari delle isole ecologiche?");
    expect(classifyCalls.at(-1)).toEqual({
      queryText: "Quali sono gli orari delle isole ecologiche?",
      municipality: "Verona (AMIA)",
      wasteRulesText: amiaRules,
      hasMedia: false,
      mediaKind: undefined,
    });

    // 3. /regolamento and /regolamento completo work in unlinked DM and cache summary in municipal_regulations only
    await sendWaDm("wa-3", "/regolamento");
    const summaryReply = adapter.directMessages.at(-1)?.text ?? "";
    expect(summaryReply).toContain("Regolamento rifiuti — Sintesi (Verona (AMIA))");
    expect(summaryReply).toContain("Isole Ecologiche");
    expect(summaryReply).not.toContain("Condominio Telegram Riservato");
    expect(summarizeCalls).toBe(1);
    expect((await localRepo.findMunicipalRegulation("Verona"))?.wasteRulesSummary).toContain(
      "Isole Ecologiche"
    );
    expect((await localRepo.getGroupById(tgGroup.id))?.wasteRulesSummary).toBeNull();

    // Second call uses cached summary without re-invoking LLM
    await sendWaDm("wa-4", "/regolamento");
    expect(summarizeCalls).toBe(1);

    await sendWaDm("wa-5", "/regolamento completo");
    const fullReply = adapter.directMessages.at(-1)?.text ?? "";
    expect(fullReply).toContain("Regolamento rifiuti completo (Verona (AMIA))");
    expect(fullReply).toContain("800 904363");
    expect(fullReply).not.toContain("Condominio Telegram Riservato");

    // 4. Replying to a WhatsApp photo with "Dove posso buttarlo?" classifies the image with AMIA rules
    await sendWaDm("wa-6", "Dove posso buttarlo?", {
      replyToText: "Libro illustrato",
      media: {
        kind: "image",
        mimeType: "image/jpeg",
        dataBase64: "/9j/4AAQ",
      },
    });
    expect(classifyCalls.at(-1)).toEqual({
      queryText: 'Dove posso buttarlo?\n(Riferito a: "Libro illustrato")',
      municipality: "Verona (AMIA)",
      wasteRulesText: amiaRules,
      hasMedia: true,
      mediaKind: "image",
    });
  });

  it("extracts street names cleanly and injects street schedule matches for street-level queries", async () => {
    expect(
      extractStreetSearchTerms('Quando passano per il ritiro in questa via?\n(Riferito a: "Abito in via Giuseppe Garibaldi, 12")')
    ).toEqual(["via giuseppe garibaldi", "giuseppe garibaldi", "garibaldi"]);
    expect(extractStreetSearchTerms("Dove butto le pile?")).toEqual([]);
    expect(
      extractStreetSearchTerms("via 24 maggio 12")
    ).toEqual(["via 24 maggio", "24 maggio", "maggio"]);
    expect(
      extractStreetSearchTerms("Abito in via Alessandro Manzoni quando passano?")
    ).toEqual(["via alessandro manzoni", "alessandro manzoni", "manzoni"]);

    const db = createInMemoryD1();
    const localRepo = new CondoRepository(db);
    const analytics = new AnalyticsService(db, "street-salt");
    const adapter = new MockAdapter();

    await localRepo.upsertMunicipalRegulation({
      municipalityName: "Verona (AMIA)",
      wasteRulesText: "Regolamento test Verona.",
    });
    await localRepo.upsertMunicipalStreetSchedule({
      municipalityKey: "verona",
      streetName: "Via Giuseppe Garibaldi",
      district: "5ª Circoscrizione",
      zoneName: "Zona Test Verde",
      scheduleSummary: "Plastica-Metalli Martedì, Carta-Cartone Mercoledì; esposizione 19:00–21:00",
      sourceUrl: "https://example.invalid/zone",
    });
    await localRepo.upsertMunicipalStreetSchedule({
      municipalityKey: "verona",
      streetName: "Via Alessandro Manzoni",
      district: "4ª Circoscrizione",
      zoneName: "Zona Test Gialla",
      scheduleSummary: "Carta-Cartone Giovedì, Plastica-Metalli Venerdì; esposizione 19:00–21:00",
      sourceUrl: "https://example.invalid/zone-4",
    });
    await localRepo.upsertMunicipalStreetSchedule({
      municipalityKey: "verona",
      streetName: "Via 24 Maggio",
      district: "6ª Circoscrizione",
      zoneName: "Zona Test Arancione",
      scheduleSummary: "Carta-Cartone Lunedì, Plastica-Metalli Martedì; esposizione 19:00–21:00",
      sourceUrl: "https://example.invalid/zone-6",
    });

    const amiaMatches = await localRepo.findMunicipalStreetSchedules(
      "AMIA Verona",
      "Abito in via 24 maggio 12, quando passano?"
    );
    expect(amiaMatches.map((m) => m.streetName)).toContain("Via 24 Maggio");

    const captured: Array<{ queryText: string; streetMatchesText?: string | null }> = [];
    let nextIntentOverride: { intent: "waste_question" | "next_shift"; wasteItemQuery: string | null } | null = null;
    const mockLlm: LLMClient = {
      isConfigured: true,
      async parseCensusReply() {
        throw new Error("unused");
      },
      async extractMunicipalSchedule() {
        throw new Error("unused");
      },
      async extractExistingCalendar() {
        throw new Error("unused");
      },
      async extractWasteRegulation() {
        throw new Error("unused");
      },
      async summarizeWasteRegulation() {
        throw new Error("unused");
      },
      async classifyWasteItem(params) {
        captured.push({
          queryText: params.queryText,
          streetMatchesText: params.streetMatchesText ?? null,
        });
        return "📍 *Calendario*";
      },
      async parseUserIntent(params) {
        const chosen = nextIntentOverride ?? {
          intent: "waste_question" as const,
          wasteItemQuery: params.messageText,
        };
        return {
          intent: chosen.intent,
          targetHouseholdHint: null,
          wasteItemQuery: chosen.wasteItemQuery,
          binFilter: null,
          targetDateIso: null,
          municipalityName: null,
          regulationText: null,
          conversationalReply: null,
        };
      },
    };

    const waAdapter = {
      channel: "whatsapp" as const,
      async sendMessage(msg: Parameters<typeof adapter.sendMessage>[0]) {
        return adapter.sendMessage(msg);
      },
      async sendDirectMessage(userId: string, text: string) {
        return adapter.sendDirectMessage(userId, text);
      },
      async fetchGroupParticipants() {
        return adapter.fetchGroupParticipants();
      },
    };

    const tgAdapter = {
      channel: "telegram" as const,
      async sendMessage(msg: Parameters<typeof adapter.sendMessage>[0]) {
        return adapter.sendMessage(msg);
      },
      async sendDirectMessage(userId: string, text: string) {
        return adapter.sendDirectMessage(userId, text);
      },
      async fetchGroupParticipants() {
        return adapter.fetchGroupParticipants();
      },
    };

    const orch = new BotOrchestrator(
      localRepo,
      mockLlm,
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 2,
      },
      analytics
    );

    const now = new Date("2026-12-29T08:05:00.000Z");
    await localRepo.setUserDmMunicipality("whatsapp", "wa-street-user@s.whatsapp.net", "Verona");
    await localRepo.setUserDmMunicipality("telegram", "tg-street-user", "Verona");

    // 1. Quoted reply containing street name injects exact matching row
    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "st-1",
        chatId: "wa-street-user@s.whatsapp.net",
        isGroup: false,
        senderId: "wa-street-user@s.whatsapp.net",
        senderName: "Utente",
        text: "Quando passano per il ritiro in questa via?",
        replyToText: "Abito in via Giuseppe Garibaldi, 12",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      waAdapter,
      now
    );

    expect(captured.at(-1)?.streetMatchesText).toContain("Via Giuseppe Garibaldi");
    expect(captured.at(-1)?.streetMatchesText).toContain("5ª Circoscrizione");
    expect(captured.at(-1)?.streetMatchesText).toContain("Plastica-Metalli Martedì");
    expect(captured.at(-1)?.streetMatchesText).not.toContain("Via Alessandro Manzoni");

    // 2. Non-street waste question passes null (no D1 false matches)
    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "st-2",
        chatId: "wa-street-user@s.whatsapp.net",
        isGroup: false,
        senderId: "wa-street-user@s.whatsapp.net",
        senderName: "Utente",
        text: "Dove butto le pile?",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      waAdapter,
      now
    );

    expect(captured.at(-1)?.streetMatchesText).toBeNull();

    // 3. Shortened wasteItemQuery still preserves full user message and street matches
    nextIntentOverride = { intent: "waste_question", wasteItemQuery: "ritiro porta a porta" };
    await orch.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "st-3",
        chatId: "tg-street-user",
        isGroup: false,
        senderId: "tg-street-user",
        senderName: "Utente",
        text: "Abito in via Giuseppe Garibaldi 4, quando passano per il ritiro porta a porta?",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      tgAdapter,
      now
    );

    expect(captured.at(-1)?.queryText).toContain("via Giuseppe Garibaldi 4");
    expect(captured.at(-1)?.streetMatchesText).toContain("Via Giuseppe Garibaldi");
    expect(captured.at(-1)?.streetMatchesText).toContain("5ª Circoscrizione");

    // 4. DM next_shift misroute on street porta-a-porta question recovers to waste_question
    nextIntentOverride = { intent: "next_shift", wasteItemQuery: null };
    const beforeMisrouteCount = captured.length;
    await orch.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "st-4",
        chatId: "tg-street-user",
        isGroup: false,
        senderId: "tg-street-user",
        senderName: "Utente",
        text: "Abito in via Giuseppe Garibaldi 4, quando passano per il ritiro porta a porta?",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      tgAdapter,
      now
    );

    expect(captured.length).toBe(beforeMisrouteCount + 1);
    expect(captured.at(-1)?.streetMatchesText).toContain("Via Giuseppe Garibaldi");
    expect(adapter.directMessages.at(-1)?.text).not.toContain(
      "Informazioni condominiali non disponibili in chat privata"
    );

    // 5. Privacy safeguard remains strict for condominium shift questions in DM
    nextIntentOverride = { intent: "next_shift", wasteItemQuery: null };
    const beforePrivacyCount = captured.length;
    await orch.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "st-5",
        chatId: "tg-street-user",
        isGroup: false,
        senderId: "tg-street-user",
        senderName: "Utente",
        text: "Quando è il prossimo turno del condominio?",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      tgAdapter,
      now
    );

    expect(captured.length).toBe(beforePrivacyCount);
    expect(adapter.directMessages.at(-1)?.text).toContain(
      "Informazioni condominiali non disponibili in chat privata"
    );

    // 6. /comune reply avoids nested bold-inside-italic Markdown
    await orch.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "st-6",
        chatId: "tg-street-user",
        isGroup: false,
        senderId: "tg-street-user",
        senderName: "Utente",
        text: "/comune Verona",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      tgAdapter,
      now
    );
    expect(adapter.directMessages.at(-1)?.text).toContain("`/comune <altro comune>`");
    expect(adapter.directMessages.at(-1)?.text).not.toContain("*/comune <altro comune>*");
  });

  it("matches locality/frazione schedules via Phase 3, fast-paths DM waste queries in 1 LLM call, and edits progress messages in place", async () => {
    const db = createInMemoryD1();
    const localRepo = new CondoRepository(db);
    const analytics = new AnalyticsService(db, "locality-fastpath-salt");

    await localRepo.upsertMunicipalRegulation({
      municipalityName: "Verona (AMIA)",
      wasteRulesText: "Regolamento test Verona 1-8.",
    });
    await localRepo.upsertMunicipalStreetSchedule({
      municipalityKey: "verona",
      streetName: "Montorio",
      district: "8ª Circoscrizione",
      zoneName: "Porta a Porta integrale — Zona Verde",
      scheduleSummary: "Lun Plastica/Metalli, Mar Umido, Mer Carta, Gio Umido, Ven Secco",
      notes: "località/frazione (calendario annuale 2026)",
    });
    await localRepo.upsertMunicipalStreetSchedule({
      municipalityKey: "verona",
      streetName: "ZAI Montorio",
      district: "8ª Circoscrizione",
      zoneName: "Porta a Porta integrale — Zona Verde",
      scheduleSummary: "Lun Plastica/Metalli, Mar Umido, Mer Carta, Gio Umido, Ven Secco",
      notes: "località/frazione (calendario annuale 2026)",
    });
    await localRepo.upsertMunicipalStreetSchedule({
      municipalityKey: "verona",
      streetName: "Santa Maria in Stelle",
      district: "8ª Circoscrizione",
      zoneName: "Porta a Porta integrale — Zona Blu",
      scheduleSummary: "Mar Secco, Mer Umido, Gio Carta, Ven Plastica/Metalli, Sab Umido",
      notes: "località/frazione (calendario annuale 2026)",
    });
    await localRepo.upsertMunicipalStreetSchedule({
      municipalityKey: "verona",
      streetName: "Via Montorio",
      district: "6ª Circoscrizione",
      zoneName: "Zona Biondella (Zona Arancione)",
      scheduleSummary: "Plastica-Metalli Lunedì, Carta-Cartone Sabato",
    });

    // Locality term extraction & Phase 3 ranking
    expect(extractLocalitySearchTerms("Quando passa la plastica a ZAI Montorio?")).toContain("zai montorio");
    const zaiMatches = await localRepo.findMunicipalStreetSchedules("Verona", "Quando passa la plastica a ZAI Montorio?");
    expect(zaiMatches[0]?.streetName).toBe("ZAI Montorio");

    const smStelle = await localRepo.findMunicipalStreetSchedules("Verona", "Calendario Santa Maria in Stelle");
    expect(smStelle[0]?.streetName).toBe("Santa Maria in Stelle");

    // Street-prefix search keeps precedence over locality fallback
    const viaMontorio = await localRepo.findMunicipalStreetSchedules("Verona", "Abito in via Montorio 10");
    expect(viaMontorio[0]?.streetName).toBe("Via Montorio");
    expect(viaMontorio[0]?.district).toBe("6ª Circoscrizione");

    // DM fast-path + typing + editable progress message
    let parseIntentCalls = 0;
    let classifyCalls = 0;
    let shouldThrowClassify = false;
    let lastChannel: string | undefined;
    let lastStreetMatches: string | null | undefined;
    const mockLlm: LLMClient = {
      isConfigured: true,
      async parseCensusReply() { throw new Error("unused"); },
      async extractMunicipalSchedule() { throw new Error("unused"); },
      async extractExistingCalendar() { throw new Error("unused"); },
      async extractWasteRegulation() { throw new Error("unused"); },
      async summarizeWasteRegulation() { throw new Error("unused"); },
      async classifyWasteItem(params) {
        classifyCalls++;
        lastChannel = params.channel;
        lastStreetMatches = params.streetMatchesText;
        if (shouldThrowClassify) {
          throw new Error("TimeoutError: llm_timeout");
        }
        return "♻️ *Risposta classificazione*";
      },
      async parseUserIntent(params) {
        parseIntentCalls++;
        if (/cambia\s+comune/i.test(params.messageText)) {
          return {
            intent: "update_municipality",
            targetHouseholdHint: null,
            wasteItemQuery: null,
            binFilter: null,
            targetDateIso: null,
            municipalityName: "Padova",
            regulationText: null,
            conversationalReply: null,
          };
        }
        return {
          intent: "chat",
          targetHouseholdHint: null,
          wasteItemQuery: null,
          binFilter: null,
          targetDateIso: null,
          municipalityName: null,
          regulationText: null,
          conversationalReply: "Ciao!",
        };
      },
    };

    const typingCalls: string[] = [];
    const sentWithId: OutgoingMessage[] = [];
    const editedCalls: Array<{ chatId: string; messageId: string; text: string }> = [];
    const sentDirect: string[] = [];
    let editReturns = true;

    const uxAdapter: ChannelAdapter = {
      channel: "whatsapp",
      async sendMessage() { return true; },
      async sendDirectMessage(_userId, text) {
        sentDirect.push(text);
        return true;
      },
      async fetchGroupParticipants() { return []; },
      async sendTyping(chatId) { typingCalls.push(chatId); },
      async sendMessageReturningId(msg) {
        sentWithId.push(msg);
        return `PROGRESS-${sentWithId.length}`;
      },
      async editMessage(chatId, messageId, text) {
        editedCalls.push({ chatId, messageId, text });
        return editReturns;
      },
    };

    const orch = new BotOrchestrator(
      localRepo,
      mockLlm,
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 2,
      },
      analytics
    );
    const now = new Date("2026-12-29T10:00:00.000Z");
    await localRepo.setUserDmMunicipality("whatsapp", "ux-u1@s.whatsapp.net", "Verona");

    // 1. DM waste text -> 1 LLM call (skips parseUserIntent), sends typing, no progress bubble for plain text
    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "ux-1",
        chatId: "ux-u1@s.whatsapp.net",
        isGroup: false,
        senderId: "ux-u1@s.whatsapp.net",
        senderName: "Utente",
        text: "Dove butto le pile?",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      uxAdapter,
      now
    );
    expect(parseIntentCalls).toBe(0);
    expect(classifyCalls).toBe(1);
    expect(lastChannel).toBe("whatsapp");
    expect(typingCalls).toContain("ux-u1@s.whatsapp.net");
    expect(sentWithId.length).toBe(0);

    // 2. DM locality query -> 1 LLM call with Montorio injected via Phase 3
    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "ux-2",
        chatId: "ux-u1@s.whatsapp.net",
        isGroup: false,
        senderId: "ux-u1@s.whatsapp.net",
        senderName: "Utente",
        text: "Quando passa la plastica a Montorio?",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      uxAdapter,
      now
    );
    expect(parseIntentCalls).toBe(0);
    expect(classifyCalls).toBe(2);
    expect(lastStreetMatches).toContain("Montorio");
    expect(lastStreetMatches).toContain("8ª Circoscrizione");

    // 3. Municipality change in DM still goes through parseUserIntent (NOT swallowed by fast-path)
    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "ux-3",
        chatId: "ux-u1@s.whatsapp.net",
        isGroup: false,
        senderId: "ux-u1@s.whatsapp.net",
        senderName: "Utente",
        text: "Cambia comune in Padova",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      uxAdapter,
      now
    );
    expect(parseIntentCalls).toBe(1);

    // 4. Image in DM sends editable progress message and edits it in-place
    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "ux-4",
        chatId: "ux-u1@s.whatsapp.net",
        isGroup: false,
        senderId: "ux-u1@s.whatsapp.net",
        senderName: "Utente",
        text: "",
        media: { kind: "image", mimeType: "image/jpeg", dataBase64: "AAAA" },
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      uxAdapter,
      now
    );
    expect(sentWithId.at(-1)?.text).toContain("Sto analizzando la foto");
    expect(editedCalls.at(-1)?.messageId).toBe("PROGRESS-1");
    expect(editedCalls.at(-1)?.text).toContain("Risposta classificazione");

    // 5. When editMessage returns false, falls back to sendDirectMessage
    editReturns = false;
    const beforeFallbackDirect = sentDirect.length;
    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "ux-5",
        chatId: "ux-u1@s.whatsapp.net",
        isGroup: false,
        senderId: "ux-u1@s.whatsapp.net",
        senderName: "Utente",
        text: "",
        media: { kind: "image", mimeType: "image/jpeg", dataBase64: "BBBB" },
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      uxAdapter,
      now
    );
    expect(sentDirect.length).toBe(beforeFallbackDirect + 1);

    // 6. On LLM error, edits progress message in place instead of leaving spinner hanging
    editReturns = true;
    shouldThrowClassify = true;
    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "ux-6",
        chatId: "ux-u1@s.whatsapp.net",
        isGroup: false,
        senderId: "ux-u1@s.whatsapp.net",
        senderName: "Utente",
        text: "",
        media: { kind: "image", mimeType: "image/jpeg", dataBase64: "CCCC" },
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      uxAdapter,
      now
    );
    expect(editedCalls.at(-1)?.messageId).toBe("PROGRESS-3");
    expect(editedCalls.at(-1)?.text).toContain("sovraccarichi");
  });

  it("handles DM elliptical waste follow-ups via fast-path and falls back on unknown bare items", async () => {
    const localDb = createInMemoryD1();
    const localRepo = new CondoRepository(localDb);
    const analytics = new AnalyticsService(localDb, "test-salt");

    const classifyCalls: Array<{
      queryText: string;
      isPrivateChat?: boolean;
      channel?: string;
    }> = [];
    const parseCalls: string[] = [];

    const mockLlm: LLMClient = {
      isConfigured: true,
      async parseCensusReply() { throw new Error("unused"); },
      async extractMunicipalSchedule() { throw new Error("unused"); },
      async extractExistingCalendar() { throw new Error("unused"); },
      async extractWasteRegulation() { throw new Error("unused"); },
      async summarizeWasteRegulation() { return "summary"; },
      async classifyWasteItem(params) {
        classifyCalls.push({
          queryText: params.queryText,
          isPrivateChat: params.isPrivateChat,
          channel: params.channel,
        });
        return `♻️ *Come smaltire: ${params.queryText}*`;
      },
      async parseUserIntent(params) {
        parseCalls.push(params.messageText);
        if (/turni\s+del\s+condominio/i.test(params.messageText)) {
          return {
            intent: "upcoming_shifts",
            targetHouseholdHint: null,
            wasteItemQuery: null,
            binFilter: null,
            targetDateIso: null,
            municipalityName: null,
            regulationText: null,
            conversationalReply: null,
          };
        }
        if (/regolamento/i.test(params.messageText)) {
          return {
            intent: "regulation_summary",
            targetHouseholdHint: null,
            wasteItemQuery: null,
            binFilter: null,
            targetDateIso: null,
            municipalityName: null,
            regulationText: null,
            conversationalReply: null,
          };
        }
        if (/comune\s+di\s+padova/i.test(params.messageText)) {
          return {
            intent: "update_municipality",
            targetHouseholdHint: null,
            wasteItemQuery: null,
            binFilter: null,
            targetDateIso: null,
            municipalityName: "Padova",
            regulationText: null,
            conversationalReply: null,
          };
        }
        if (/grazie/i.test(params.messageText)) {
          return {
            intent: "chat",
            targetHouseholdHint: null,
            wasteItemQuery: null,
            binFilter: null,
            targetDateIso: null,
            municipalityName: null,
            regulationText: null,
            conversationalReply: "Prego!",
          };
        }
        if (/come\s+funzioni/i.test(params.messageText)) {
          return {
            intent: "help",
            targetHouseholdHint: null,
            wasteItemQuery: null,
            binFilter: null,
            targetDateIso: null,
            municipalityName: null,
            regulationText: null,
            conversationalReply: null,
          };
        }
        return {
          intent: "unknown",
          targetHouseholdHint: null,
          wasteItemQuery: null,
          binFilter: null,
          targetDateIso: null,
          municipalityName: null,
          regulationText: null,
          conversationalReply: null,
        };
      },
    };

    const directReplies: string[] = [];
    const waAdapter: ChannelAdapter = {
      channel: "whatsapp",
      async sendMessage() { return true; },
      async sendDirectMessage(_userId, text) {
        directReplies.push(text);
        return true;
      },
      async fetchGroupParticipants() { return []; },
    };

    const orch = new BotOrchestrator(
      localRepo,
      mockLlm,
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 2,
      },
      analytics
    );
    const now = new Date("2026-12-29T22:44:00.000Z");
    const sendDm = (id: string, text: string) =>
      orch.handleEvent(
        {
          type: "message",
          channel: "whatsapp",
          eventId: id,
          chatId: "ellip-u1@s.whatsapp.net",
          isGroup: false,
          senderId: "ellip-u1@s.whatsapp.net",
          senderName: "Utente",
          text,
          isMentioningBot: false,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        waAdapter,
        now
      );

    await localRepo.setUserDmMunicipality("whatsapp", "ellip-u1@s.whatsapp.net", "Verona");

    // 1. Elliptical waste follow-ups hit 1-LLM fast-path (parseUserIntent NOT called)
    for (const [id, msg] of [
      ["el-1", "E la lavatrice?"],
      ["el-2", "E il cartone della pizza?"],
      ["el-3", "E plastica?"],
    ] as const) {
      await sendDm(id, msg);
      expect(classifyCalls.at(-1)).toEqual({
        queryText: msg,
        isPrivateChat: true,
        channel: "whatsapp",
      });
    }
    expect(parseCalls).toHaveLength(0);
    expect(classifyCalls).toHaveLength(3);

    // 2. Excluded meta/navigation/privacy queries do NOT hit elliptical waste fast-path
    await sendDm("ex-1", "E il regolamento?");
    await sendDm("ex-2", "E il comune di Padova?");
    await sendDm("ex-3", "E i turni del condominio?");
    expect(directReplies.at(-1)).toContain("Informazioni condominiali non disponibili");
    await sendDm("ex-4", "Grazie mille!");
    expect(directReplies.at(-1)).toBe("Prego!");
    await sendDm("ex-5", "Come funzioni?");

    expect(parseCalls).toEqual([
      "E il regolamento?",
      "E il comune di Padova?",
      "E i turni del condominio?",
      "Grazie mille!",
      "Come funzioni?",
    ]);
    expect(classifyCalls).toHaveLength(3);

    // 3. Bare item returning unknown with no conversationalReply falls back to classifyWasteItem
    await sendDm("unk-1", "Polistirolo");
    expect(parseCalls.at(-1)).toBe("Polistirolo");
    expect(classifyCalls).toHaveLength(4);
    expect(classifyCalls.at(-1)).toEqual({
      queryText: "Polistirolo",
      isPrivateChat: true,
      channel: "whatsapp",
    });
    expect(directReplies.at(-1)).toContain("Polistirolo");
    expect(directReplies.at(-1)).not.toContain("Dimmi pure");
  });

  it("supports admin-only silent group onboarding for WhatsApp invite links, Telegram armed join, mute gating, and unmute", async () => {
    const localDb = createInMemoryD1();
    const localRepo = new CondoRepository(localDb);
    const analytics = new AnalyticsService(localDb, "silent-test-salt");
    const adminAuth = new AdminAuthService(localDb, {
      publicBaseUrl: "https://ecoturni.example.com",
      sessionSecret: "silent-session-secret",
      analyticsSalt: "silent-test-salt",
      allowlist: {
        telegramUserIds: ["999000111"],
        telegramUsernames: [],
        whatsappNumbers: ["390001112222"],
      },
    });

    const joinCalls: string[] = [];
    const mockBridge = {
      async joinGroupWithInviteLink(inviteLink: string) {
        joinCalls.push(inviteLink);
        return {
          ok: true as const,
          data: {
            ok: true,
            chatId: "120363000000000099@g.us",
            chatName: "Condominio Silenzioso",
            alreadyJoined: false,
            participants: [
              { externalUserId: "390001112222@s.whatsapp.net", displayName: "Admin" },
              { externalUserId: "390001113333@s.whatsapp.net", displayName: "Vicino" },
            ],
          },
        };
      },
    } as unknown as HttpBridgeAdapter;

    const mockLlm: LLMClient = {
      isConfigured: true,
      async parseCensusReply() { throw new Error("unused"); },
      async extractMunicipalSchedule() { throw new Error("unused"); },
      async extractExistingCalendar() {
        return {
          municipality: "Verona",
          households: ["Famiglia Alpha", "Famiglia Beta"],
          rules: [{ weekday: 0, binName: "Umido", frequency: "weekly", notes: null }],
          holidays: [],
          explicitShifts: [
            { shiftDate: "2026-12-30", binName: "Umido", householdLabel: "Famiglia Alpha", note: null },
          ],
          weeklyAssignments: [],
        };
      },
      async extractWasteRegulation() { throw new Error("unused"); },
      async summarizeWasteRegulation() { return "summary"; },
      async classifyWasteItem() { return "♻️ *Risposta test*"; },
      async parseUserIntent() {
        return {
          intent: "unknown",
          targetHouseholdHint: null,
          wasteItemQuery: null,
          binFilter: null,
          targetDateIso: null,
          municipalityName: null,
          regulationText: null,
          conversationalReply: null,
        };
      },
    };

    const waAdapter = new MockAdapter();
    const tgGroupMsgs: OutgoingMessage[] = [];
    const tgDms: Array<{ userId: string; text: string }> = [];
    const tgAdapter: ChannelAdapter = {
      channel: "telegram",
      async sendMessage(msg) {
        tgGroupMsgs.push(msg);
        return true;
      },
      async sendDirectMessage(userId, text) {
        tgDms.push({ userId, text });
        return true;
      },
      async fetchGroupParticipants() { return []; },
    };

    const orch = new BotOrchestrator(
      localRepo,
      mockLlm,
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 2,
      },
      analytics,
      adminAuth,
      mockBridge
    );
    const now = new Date("2026-12-30T10:00:00.000Z");

    // 1. Non-admin cannot run /silenzioso or /attiva
    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "s-na-1",
        chatId: "390009998888@s.whatsapp.net",
        isGroup: false,
        senderId: "390009998888@s.whatsapp.net",
        senderName: "Estraneo",
        text: "/silenzioso https://chat.whatsapp.com/AbCdEfGhIjKlMnOpQrStUv",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      waAdapter,
      now
    );
    expect(waAdapter.directMessages.at(-1)?.text).toContain("Accesso non autorizzato");
    expect(joinCalls).toHaveLength(0);

    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "s-na-2",
        chatId: "390009998888@s.whatsapp.net",
        isGroup: false,
        senderId: "390009998888@s.whatsapp.net",
        senderName: "Estraneo",
        text: "/attiva",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      waAdapter,
      now
    );
    expect(waAdapter.directMessages.at(-1)?.text).toContain("Accesso non autorizzato");

    // 2. Admin pastes WhatsApp invite link in DM -> silent join, muted group, 0 messages to group
    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "s-wa-join",
        chatId: "390001112222@s.whatsapp.net",
        isGroup: false,
        senderId: "390001112222@s.whatsapp.net",
        senderName: "Admin",
        text: "https://chat.whatsapp.com/AbCdEfGhIjKlMnOpQrStUv",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      waAdapter,
      now
    );
    expect(joinCalls).toEqual(["https://chat.whatsapp.com/AbCdEfGhIjKlMnOpQrStUv"]);
    expect(waAdapter.groupMessages).toHaveLength(0);
    expect(waAdapter.directMessages.at(-1)?.text).toContain("Condominio Silenzioso");

    const waGroup = await localRepo.getGroupByExternalChat(
      "whatsapp",
      "120363000000000099@g.us"
    );
    expect(waGroup).not.toBeNull();
    expect(waGroup?.remindersMuted).toBe(true);
    expect(waGroup?.onboardingState).toBe("active");
    const waMembers = await localRepo.listMembers(waGroup!.id);
    expect(waMembers).toHaveLength(2);

    // 3. Admin sends calendar text in DM & confirms -> imports silently with ZERO messages to group
    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "s-wa-import",
        chatId: "390001112222@s.whatsapp.net",
        isGroup: false,
        senderId: "390001112222@s.whatsapp.net",
        senderName: "Admin",
        text: "/importa\n30/12 Umido - Famiglia Alpha",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      waAdapter,
      now
    );
    expect(waAdapter.directMessages.at(-1)?.text).toContain("Conferma importazione calendario");
    expect(waAdapter.groupMessages).toHaveLength(0);

    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "s-wa-confirm",
        chatId: "390001112222@s.whatsapp.net",
        isGroup: false,
        senderId: "390001112222@s.whatsapp.net",
        senderName: "Admin",
        text: "confermo",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      waAdapter,
      now
    );
    expect(waAdapter.directMessages.at(-1)?.text).toContain("Calendario esistente importato");
    expect(waAdapter.directMessages.at(-1)?.text).toContain("modalità silenziosa");
    expect(waAdapter.directMessages.at(-1)?.text).toContain("https://ecoturni.example.com/c/");
    expect(waAdapter.groupMessages).toHaveLength(0);

    // 4. While muted: cron sends 0 reminders, normal member mentions produce 0 replies
    const cronMuted = await orch.runScheduledTick(
      (ch) => (ch === "whatsapp" ? waAdapter : tgAdapter),
      now
    );
    expect(cronMuted.remindersSent).toBe(0);
    expect(waAdapter.groupMessages).toHaveLength(0);

    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "s-wa-member-mention",
        chatId: "120363000000000099@g.us",
        isGroup: true,
        senderId: "390001113333@s.whatsapp.net",
        senderName: "Vicino",
        text: "/oggi",
        isMentioningBot: true,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      waAdapter,
      now
    );
    expect(waAdapter.groupMessages).toHaveLength(0);

    // 5. Telegram armed silent join via t.me/+ link
    await orch.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "s-tg-arm",
        chatId: "999000111",
        isGroup: false,
        senderId: "999000111",
        senderName: "Admin TG",
        text: "https://t.me/+AbCdEfGh123456",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      tgAdapter,
      now
    );
    expect(tgDms.at(-1)?.text).toContain("armato la modalità silenziosa");

    await orch.handleEvent(
      {
        type: "group_joined",
        channel: "telegram",
        eventId: "s-tg-join",
        chatId: "-100999888777",
        chatName: "Scala B Silenziosa",
        participants: [{ externalUserId: "999000111", displayName: "Admin TG" }],
        timestampIso: now.toISOString(),
      },
      tgAdapter,
      now
    );
    expect(tgGroupMsgs).toHaveLength(0);
    expect(tgDms.at(-1)?.text).toContain("Scala B Silenziosa");
    const tgGroup = await localRepo.getGroupByExternalChat("telegram", "-100999888777");
    expect(tgGroup?.remindersMuted).toBe(true);
    expect(tgGroup?.onboardingState).toBe("active");

    // 6. Admin runs /attiva 1 in WA DM -> unmutes WhatsApp group; cron & mentions now work
    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "s-wa-unmute",
        chatId: "390001112222@s.whatsapp.net",
        isGroup: false,
        senderId: "390001112222@s.whatsapp.net",
        senderName: "Admin",
        text: "/attiva 1",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      waAdapter,
      now
    );
    expect((await localRepo.getGroupById(waGroup!.id))?.remindersMuted).toBe(false);

    const cronAfter = await orch.runScheduledTick(
      (ch) => (ch === "whatsapp" ? waAdapter : tgAdapter),
      now
    );
    expect(cronAfter.remindersSent).toBe(1);
    expect(waAdapter.groupMessages).toHaveLength(1);

    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "s-wa-oggi",
        chatId: "120363000000000099@g.us",
        isGroup: true,
        senderId: "390001113333@s.whatsapp.net",
        senderName: "Vicino",
        text: "/oggi",
        isMentioningBot: true,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      waAdapter,
      now
    );
    expect(waAdapter.groupMessages).toHaveLength(2);
    expect(waAdapter.groupMessages.at(-1)?.text).toContain("Umido");
  });

  it("answers admin silent how-to bypassing pending census, shows admin /aiuto only to admins, and answers staging shift queries privately", async () => {
    const localDb = createInMemoryD1();
    const localRepo = new CondoRepository(localDb);
    const analytics = new AnalyticsService(localDb, "silent-ux-salt");
    const adminAuth = new AdminAuthService(localDb, {
      publicBaseUrl: "https://ecoturni.example.com",
      sessionSecret: "silent-ux-session-secret",
      analyticsSalt: "silent-ux-salt",
      allowlist: {
        telegramUserIds: [],
        telegramUsernames: [],
        whatsappNumbers: ["390001112222"],
      },
    });

    // Existing group with pending census for the admin user
    const { group: censusGroup } = await localRepo.findOrCreateGroup({
      channel: "whatsapp",
      externalChatId: "120363000000000010@g.us",
      name: "Gruppo Test",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    await localRepo.upsertParticipants(censusGroup.id, [
      { externalUserId: "390001112222@s.whatsapp.net", displayName: "Admin" },
    ]);

    let parseCensusCalled = 0;
    const mockLlm: LLMClient = {
      isConfigured: true,
      async parseCensusReply() {
        parseCensusCalled++;
        return {
          understood: false,
          participates: null,
          householdLabel: null,
          sharedWithNames: [],
          isPrimaryContact: true,
          notifyAllMembers: false,
          clarificationQuestion: "Non chiaro",
        };
      },
      async extractMunicipalSchedule() { throw new Error("unused"); },
      async extractExistingCalendar() { throw new Error("unused"); },
      async extractWasteRegulation() { throw new Error("unused"); },
      async summarizeWasteRegulation() { return "summary"; },
      async classifyWasteItem() { return "ok"; },
      async parseUserIntent() {
        return {
          intent: "unknown",
          targetHouseholdHint: null,
          wasteItemQuery: null,
          binFilter: null,
          targetDateIso: null,
          municipalityName: null,
          regulationText: null,
          conversationalReply: null,
        };
      },
    };

    const mockBridge = {
      async joinGroupWithInviteLink() {
        return {
          ok: true as const,
          data: {
            ok: true,
            chatId: "120363000000000055@g.us",
            chatName: "Scala C Muta",
            alreadyJoined: true,
            participants: [
              { externalUserId: "390001112222@s.whatsapp.net", displayName: "Admin" },
            ],
          },
        };
      },
    } as unknown as HttpBridgeAdapter;

    const waAdapter = new MockAdapter();
    const orch = new BotOrchestrator(
      localRepo,
      mockLlm,
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 2,
      },
      analytics,
      adminAuth,
      mockBridge
    );
    const now = new Date("2026-12-30T10:30:00.000Z");

    const sendDm = (id: string, sender: string, text: string) =>
      orch.handleEvent(
        {
          type: "message",
          channel: "whatsapp",
          eventId: id,
          chatId: sender,
          isGroup: false,
          senderId: sender,
          senderName: "User",
          text,
          isMentioningBot: false,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        waAdapter,
        now
      );

    // 1. Admin /aiuto shows /silenzioso; non-admin /aiuto hides it
    await sendDm("u-help-admin", "390001112222@s.whatsapp.net", "/aiuto");
    expect(waAdapter.directMessages.at(-1)?.text).toContain("/silenzioso");

    await sendDm("u-help-user", "390009998888@s.whatsapp.net", "/aiuto");
    expect(waAdapter.directMessages.at(-1)?.text).not.toContain("/silenzioso");
    expect(waAdapter.directMessages.at(-1)?.text).not.toContain("Comandi Admin");

    // 2. Natural how-to question bypasses pending censusTarget and returns /silenzioso guide
    await sendDm(
      "u-howto",
      "390001112222@s.whatsapp.net",
      "Come posso aggiungere un gruppo silenziosamente?"
    );
    expect(parseCensusCalled).toBe(0);
    expect(waAdapter.directMessages.at(-1)?.text).toContain("Configurazione silenziosa gruppi");

    // 3. Re-pasting WA invite link with a shift query returns clear empty-calendar notice (not repeated join banner)
    await sendDm(
      "u-link-query",
      "390001112222@s.whatsapp.net",
      "Quali sono i prossimi turni del gruppo https://chat.whatsapp.com/AbCdEfGhIjKlMnOpQrStUv"
    );
    const linkQueryReply = waAdapter.directMessages.at(-1)?.text ?? "";
    expect(linkQueryReply).toContain("Scala C Muta");
    expect(linkQueryReply).toContain("nessun turno ancora importato");
    expect(linkQueryReply).not.toContain("Già presente nel gruppo");
    expect(waAdapter.groupMessages).toHaveLength(0);

    // 4. Populate a shift and verify both active staging query and /silenzioso turni/stato return shifts privately
    const stagedGroup = await localRepo.getGroupByExternalChat(
      "whatsapp",
      "120363000000000055@g.us"
    );
    const hh = await localRepo.createHousehold({
      groupId: stagedGroup!.id,
      label: "Fam. Verde",
      participates: true,
    });
    await localRepo.replaceFutureShifts(stagedGroup!.id, "2026-12-30", [
      {
        groupId: stagedGroup!.id,
        shiftDate: "2026-12-31",
        binName: "Plastica",
        householdId: hh.id,
        status: "scheduled",
        note: null,
      },
    ]);

    await sendDm("u-stg-q", "390001112222@s.whatsapp.net", "Quali sono i prossimi turni?");
    expect(waAdapter.directMessages.at(-1)?.text).toContain("Plastica");
    expect(waAdapter.directMessages.at(-1)?.text).toContain("Fam. Verde");

    await sendDm("u-stg-turni", "390001112222@s.whatsapp.net", "/silenzioso turni");
    expect(waAdapter.directMessages.at(-1)?.text).toContain("Plastica");

    await sendDm("u-stg-stato", "390001112222@s.whatsapp.net", "/silenzioso stato");
    expect(waAdapter.directMessages.at(-1)?.text).toContain("Nuclei attivi: *1*");
    expect(waAdapter.groupMessages).toHaveLength(0);

    // 5. Non-admin remains strictly blocked from querying staging shifts
    await sendDm("u-nonadmin-q", "390009998888@s.whatsapp.net", "Quali sono i prossimi turni?");
    expect(waAdapter.directMessages.at(-1)?.text).toContain(
      "Informazioni condominiali non disponibili"
    );
  });

  it("auto-links group members deterministically by phone, glued Name+phone, national digits, couple lines, @handle, and exact name on import_calendar", async () => {
    const mkMember = (
      id: string,
      externalUserId: string,
      displayName: string,
      phoneOrHandle: string | null
    ) => ({
      id,
      groupId: "g1",
      externalUserId,
      displayName,
      phoneOrHandle,
      householdId: null,
      isPrimaryContact: true,
      participates: null,
      censusStatus: "pending" as const,
      dmSentAt: null,
      confirmedAt: null,
    });

    const unitMembers = [
      mkMember("m1", "100001@lid", "100001", "390001110001"),
      mkMember("m2", "100002@lid", "100002", "390001110002"),
      mkMember("m3", "100003@lid", "100003", "390001110003"),
      mkMember("m4", "100004@lid", "100004", "390001110004"),
      mkMember("m5", "100005@lid", "100005", "390001110005"),
      mkMember("m6", "990006", "Elena Blu", "elena_blu"),
      mkMember("m7", "100007@lid", "Marco Giallo", null),
    ];
    const households = [
      "Anna Verdi",
      "Mario Rossi",
      "Luca Neri",
      "Famiglia Bianchi",
      "Elena Blu",
      "Marco Giallo",
      "Esterno Senza Telefono",
    ];
    const mappingText = [
      "Condomino Telefono",
      "Anna Verdi +390001110001",
      "Mario Rossi+390001110002",
      "Luca Neri 0001110003",
      "Famiglia Bianchi +390001110004 +390001110005",
      "Elena Blu @elena_blu",
      "Esterno Senza Telefono Esterno Senza Telefono",
      "23/11/2026 Umido - Anna Verdi",
      "Luca Neri +390009998888",
    ].join("\n");

    const { links, unmatchedPhones } = extractHouseholdMemberLinksFromText({
      text: mappingText,
      households,
      members: unitMembers,
    });

    expect(unmatchedPhones).toBe(1);
    expect(links).toEqual([
      { householdLabel: "Anna Verdi", memberId: "m1", displayName: "100001", isPrimaryContact: true },
      { householdLabel: "Mario Rossi", memberId: "m2", displayName: "100002", isPrimaryContact: true },
      { householdLabel: "Luca Neri", memberId: "m3", displayName: "100003", isPrimaryContact: true },
      { householdLabel: "Famiglia Bianchi", memberId: "m4", displayName: "100004", isPrimaryContact: true },
      { householdLabel: "Famiglia Bianchi", memberId: "m5", displayName: "100005", isPrimaryContact: false },
      { householdLabel: "Elena Blu", memberId: "m6", displayName: "Elena Blu", isPrimaryContact: true },
      { householdLabel: "Marco Giallo", memberId: "m7", displayName: "Marco Giallo", isPrimaryContact: true },
    ]);

    // End-to-end silent WhatsApp staging import with @lid members & phoneOrHandle
    const localDb = createInMemoryD1();
    const localRepo = new CondoRepository(localDb);
    const analytics = new AnalyticsService(localDb, "autolink-e2e-salt");
    const adminAuth = new AdminAuthService(localDb, {
      publicBaseUrl: "https://ecoturni.example.com",
      sessionSecret: "autolink-session-secret",
      analyticsSalt: "autolink-e2e-salt",
      allowlist: {
        telegramUserIds: [],
        telegramUsernames: [],
        whatsappNumbers: ["390001112222"],
      },
    });

    const { group } = await localRepo.findOrCreateGroup({
      channel: "whatsapp",
      externalChatId: "120363000000000077@g.us",
      name: "Scala D Test",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
      initialOnboardingState: "active",
      remindersMuted: true,
    });
    await localRepo.upsertParticipants(group.id, [
      { externalUserId: "200001@lid", displayName: "200001", phoneOrHandle: "390001110001" },
      { externalUserId: "200002@lid", displayName: "200002", phoneOrHandle: "390001110002" },
    ]);
    const now = new Date("2026-12-30T10:00:00.000Z");
    await localRepo.upsertAdminSilentStaging({
      channel: "whatsapp",
      adminUserId: "390001112222@s.whatsapp.net",
      targetGroupId: group.id,
      armedSilentJoin: false,
      expiresAtIso: new Date(now.getTime() + 60 * 60_000).toISOString(),
    });

    const mockLlm: LLMClient = {
      isConfigured: true,
      async parseCensusReply() { throw new Error("unused"); },
      async extractMunicipalSchedule() { throw new Error("unused"); },
      async extractExistingCalendar() {
        return {
          municipality: null,
          households: ["Anna Verdi", "Mario Rossi", "Gino Esterno"],
          rules: [],
          holidays: [],
          explicitShifts: [
            { shiftDate: "2026-12-30", binName: "Umido", householdLabel: "Anna Verdi", note: null },
            { shiftDate: "2026-12-30", binName: "Plastica", householdLabel: "Gino Esterno", note: null },
          ],
          weeklyAssignments: [],
        };
      },
      async extractWasteRegulation() { throw new Error("unused"); },
      async summarizeWasteRegulation() { return "summary"; },
      async classifyWasteItem() { return "ok"; },
      async parseUserIntent() {
        return {
          intent: "unknown",
          targetHouseholdHint: null,
          wasteItemQuery: null,
          binFilter: null,
          targetDateIso: null,
          municipalityName: null,
          regulationText: null,
          conversationalReply: null,
        };
      },
    };

    const waAdapter = new MockAdapter();
    const orch = new BotOrchestrator(
      localRepo,
      mockLlm,
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 2,
      },
      analytics,
      adminAuth
    );

    const dmText = [
      "Importa questo calendario con questi membri:",
      "Condomino Telefono",
      "Anna Verdi +390001110001",
      "Mario Rossi+390001110002",
      "Gino Esterno Gino Esterno",
    ].join("\n");

    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "al-import-1",
        chatId: "390001112222@s.whatsapp.net",
        isGroup: false,
        senderId: "390001112222@s.whatsapp.net",
        senderName: "Admin",
        text: dmText,
        media: { kind: "document", mimeType: "application/pdf", dataBase64: "JVBERi0=" },
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      waAdapter,
      now
    );

    const preview = waAdapter.directMessages.at(-1)?.text ?? "";
    expect(preview).toContain("*Anna Verdi* _(collegato al gruppo ✅)_");
    expect(preview).toContain("*Mario Rossi* _(collegato al gruppo ✅)_");
    expect(preview).toContain("*Gino Esterno* _(nuovo, esterno al gruppo)_");
    expect(preview).not.toContain("390001110001");
    expect(preview).not.toContain("390001110002");
    expect(waAdapter.groupMessages).toHaveLength(0);

    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "al-confirm-1",
        chatId: "390001112222@s.whatsapp.net",
        isGroup: false,
        senderId: "390001112222@s.whatsapp.net",
        senderName: "Admin",
        text: "confermo",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      waAdapter,
      now
    );

    const confirmReply = waAdapter.directMessages.at(-1)?.text ?? "";
    expect(confirmReply).toContain("Nuclei collegati nel gruppo: *2* · Esterni: *1*");
    expect(waAdapter.groupMessages).toHaveLength(0);

    const linkedAnna = await localRepo.getMemberByExternalUser(group.id, "200001@lid");
    const linkedMario = await localRepo.getMemberByExternalUser(group.id, "200002@lid");
    expect(linkedAnna?.householdId).toBeTruthy();
    expect(linkedAnna?.censusStatus).toBe("confirmed");
    expect(linkedAnna?.participates).toBe(true);
    expect(linkedMario?.householdId).toBeTruthy();
    expect(linkedMario?.censusStatus).toBe("confirmed");

    // Unmute and verify cron reminder @mentions the linked member and tags the unlinked one as external
    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "al-unmute",
        chatId: "390001112222@s.whatsapp.net",
        isGroup: false,
        senderId: "390001112222@s.whatsapp.net",
        senderName: "Admin",
        text: "/attiva",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      waAdapter,
      now
    );

    await orch.runScheduledTick(
      (ch) => (ch === "whatsapp" ? waAdapter : null),
      now
    );
    expect(waAdapter.groupMessages).toHaveLength(1);
    const reminder = waAdapter.groupMessages[0]!;
    expect(reminder.mentionUserIds).toEqual(["200001@lid"]);
    expect(reminder.text).toContain("@390001110001");
    expect(reminder.text).toContain("Gino Esterno");
    expect(reminder.text).toContain("_(esterno al gruppo)_");
  });

  it("supports admin-only silent member-household commands (/silenzioso membri, associa, esenta, scollega) and blocks census DMs on muted groups", async () => {
    const localDb = createInMemoryD1();
    const localRepo = new CondoRepository(localDb);
    const analytics = new AnalyticsService(localDb, "silent-members-salt");
    const adminAuth = new AdminAuthService(localDb, {
      publicBaseUrl: "https://ecoturni.example.com",
      sessionSecret: "silent-members-session-secret",
      analyticsSalt: "silent-members-salt",
      allowlist: {
        telegramUserIds: [],
        telegramUsernames: [],
        whatsappNumbers: ["390001112222"],
      },
    });

    const { group } = await localRepo.findOrCreateGroup({
      channel: "whatsapp",
      externalChatId: "120363000000000088@g.us",
      name: "Condominio Esempio - Scala Z",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
      initialOnboardingState: "active",
      remindersMuted: true,
    });

    const hAlpha = await localRepo.createHousehold({
      groupId: group.id,
      label: "Famiglia Alpha",
      participates: true,
      rotationOrder: 0,
    });
    const hBeta = await localRepo.createHousehold({
      groupId: group.id,
      label: "Mario Beta",
      participates: true,
      rotationOrder: 1,
    });

    await localRepo.upsertParticipants(group.id, [
      { externalUserId: "300001@lid", displayName: "Anna Alpha", phoneOrHandle: "390001110011" },
      { externalUserId: "100000000000001@lid", displayName: "100000000000001", phoneOrHandle: "390001119999" },
      { externalUserId: "300003@lid", displayName: "Luca Gamma", phoneOrHandle: "390001110033" },
    ]);

    const memberAlpha = (await localRepo.getMemberByExternalUser(group.id, "300001@lid"))!;
    await localRepo.assignMemberToHousehold({
      memberId: memberAlpha.id,
      groupId: group.id,
      householdId: hAlpha.id,
      participates: true,
      isPrimaryContact: true,
      censusStatus: "confirmed",
    });

    const now = new Date("2026-12-30T10:00:00.000Z");
    await localRepo.upsertAdminSilentStaging({
      channel: "whatsapp",
      adminUserId: "390001112222@s.whatsapp.net",
      targetGroupId: group.id,
      armedSilentJoin: false,
      expiresAtIso: new Date(now.getTime() + 60 * 60_000).toISOString(),
    });

    const mockLlm: LLMClient = {
      isConfigured: false,
      async parseCensusReply() { throw new Error("unused"); },
      async extractMunicipalSchedule() { throw new Error("unused"); },
      async extractExistingCalendar() { throw new Error("unused"); },
      async extractWasteRegulation() { throw new Error("unused"); },
      async summarizeWasteRegulation() { return "summary"; },
      async classifyWasteItem() { return "ok"; },
      async parseUserIntent() { throw new Error("unused"); },
    };

    const waAdapter = new MockAdapter();
    const orch = new BotOrchestrator(
      localRepo,
      mockLlm,
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 3,
      },
      analytics,
      adminAuth
    );

    const sendDm = async (eventId: string, senderId: string, text: string) => {
      await orch.handleEvent(
        {
          type: "message",
          channel: "whatsapp",
          eventId,
          chatId: senderId,
          isGroup: false,
          senderId,
          senderName: "Sender",
          text,
          isMentioningBot: false,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        waAdapter,
        now
      );
      return waAdapter.directMessages.at(-1)?.text ?? "";
    };

    const adminId = "390001112222@s.whatsapp.net";
    const nonAdminId = "390009998888@s.whatsapp.net";

    // 1. Non-admin is blocked on all four subcommands
    for (const [idx, cmd] of [
      "/silenzioso membri",
      "/silenzioso associa M1 N2",
      "/silenzioso esenta M1",
      "/silenzioso scollega M1",
    ].entries()) {
      const denied = await sendDm(`sm-unauth-${idx}`, nonAdminId, cmd);
      expect(denied).toContain("⛔ Accesso non autorizzato.");
    }

    // 2. /silenzioso membri orders deterministically: M1=+390001119999, M2=Anna Alpha, M3=Luca Gamma
    //    and households: N1=Famiglia Alpha, N2=Mario Beta
    const listReply = await sendDm("sm-list-1", adminId, "/silenzioso membri");
    expect(listReply).toContain("*N2* — Mario Beta");
    expect(listReply).toContain("*M1* — +390001119999");
    expect(listReply).toContain("*M3* — Luca Gamma");
    expect(listReply).toContain("*N1* — Famiglia Alpha");
    expect(listReply).toContain("M2 Anna Alpha (+390001110011)");
    expect(listReply).not.toContain("**");
    expect(waAdapter.groupMessages).toHaveLength(0);

    // /silenzioso stato includes linked/unlinked/uncovered summary
    const statusReply = await sendDm("sm-status-1", adminId, "/silenzioso stato");
    expect(statusReply).toContain("Membri collegati: *1/3* (2 non associati, 1 nuclei senza contatto)");

    // 3. /silenzioso associa M1 N2 links LID member to uncovered household as primary contact
    const linkReply1 = await sendDm("sm-link-1", adminId, "/silenzioso associa M1 N2");
    expect(linkReply1).toContain("+390001119999");
    expect(linkReply1).toContain("Mario Beta");
    expect(linkReply1).not.toContain("secondo contatto");
    const mLid = await localRepo.getMemberByExternalUser(group.id, "100000000000001@lid");
    expect(mLid?.householdId).toBe(hBeta.id);
    expect(mLid?.isPrimaryContact).toBe(true);
    expect(mLid?.participates).toBe(true);
    expect(mLid?.censusStatus).toBe("confirmed");
    expect(waAdapter.groupMessages).toHaveLength(0);

    // 4. /silenzioso associa by phone suffix and household label adds second contact
    const linkReply2 = await sendDm("sm-link-2", adminId, "/silenzioso associa 0033 -> Famiglia Alpha");
    expect(linkReply2).toContain("Luca Gamma");
    expect(linkReply2).toContain("Famiglia Alpha");
    expect(linkReply2).toContain("(secondo contatto)");
    const mGammaLinked = await localRepo.getMemberByExternalUser(group.id, "300003@lid");
    expect(mGammaLinked?.householdId).toBe(hAlpha.id);
    expect(mGammaLinked?.isPrimaryContact).toBe(false);
    expect(mGammaLinked?.censusStatus).toBe("confirmed");
    const mAlphaStill = await localRepo.getMemberByExternalUser(group.id, "300001@lid");
    expect(mAlphaStill?.householdId).toBe(hAlpha.id);
    expect(mAlphaStill?.isPrimaryContact).toBe(true);

    // 5. /silenzioso scollega M3 resets member to pending with null household & participates
    const unlinkReply = await sendDm("sm-unlink-1", adminId, "/silenzioso scollega M3");
    expect(unlinkReply).toContain("scollegato");
    const mGammaUnlinked = await localRepo.getMemberByExternalUser(group.id, "300003@lid");
    expect(mGammaUnlinked?.householdId).toBeNull();
    expect(mGammaUnlinked?.participates).toBeNull();
    expect(mGammaUnlinked?.isPrimaryContact).toBe(false);
    expect(mGammaUnlinked?.censusStatus).toBe("pending");

    // 6. /silenzioso esenta M3 marks member exempt and shows in exempt section
    const exemptReply = await sendDm("sm-exempt-1", adminId, "/silenzioso esenta M3");
    expect(exemptReply).toContain("esentato");
    const mGammaExempt = await localRepo.getMemberByExternalUser(group.id, "300003@lid");
    expect(mGammaExempt?.householdId).toBeNull();
    expect(mGammaExempt?.participates).toBe(false);
    expect(mGammaExempt?.censusStatus).toBe("exempt");

    const listReply2 = await sendDm("sm-list-2", adminId, "/silenzioso membri");
    expect(listReply2).toContain("🚫 *Membri esentati (1):*");
    expect(listReply2).toContain("*M3* — Luca Gamma (+390001110033)");
    expect(waAdapter.groupMessages).toHaveLength(0);

    // 7. Cron defense-in-depth: muted group never dispatches staggered census DMs
    const { group: mutedCensusGroup } = await localRepo.findOrCreateGroup({
      channel: "whatsapp",
      externalChatId: "120363000000000099@g.us",
      name: "Condominio Muto Censimento",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
      initialOnboardingState: "census_in_progress",
      remindersMuted: true,
    });
    await localRepo.upsertParticipants(mutedCensusGroup.id, [
      { externalUserId: "400001@lid", displayName: "Test Pending", phoneOrHandle: "390001110099" },
    ]);
    const dmCountBefore = waAdapter.directMessages.length;
    const tickRes = await orch.runScheduledTick(
      (ch) => (ch === "whatsapp" ? waAdapter : null),
      now
    );
    expect(tickRes.censusDmsSent).toBe(0);
    expect(waAdapter.directMessages.length).toBe(dmCountBefore);
    expect(waAdapter.groupMessages).toHaveLength(0);
    const pendingStill = await localRepo.getMemberByExternalUser(mutedCensusGroup.id, "400001@lid");
    expect(pendingStill?.censusStatus).toBe("pending");
    expect(pendingStill?.dmSentAt).toBeNull();
  });

  it("supports natural-language member management in active admin staging without bypassing non-admin DM privacy", async () => {
    const localDb = createInMemoryD1();
    const localRepo = new CondoRepository(localDb);
    const analytics = new AnalyticsService(localDb, "silent-nl-salt");
    const adminAuth = new AdminAuthService(localDb, {
      publicBaseUrl: "https://ecoturni.example.com",
      sessionSecret: "silent-nl-session-secret",
      analyticsSalt: "silent-nl-salt",
      allowlist: {
        telegramUserIds: [],
        telegramUsernames: [],
        whatsappNumbers: ["390001112222"],
      },
    });

    const { group } = await localRepo.findOrCreateGroup({
      channel: "whatsapp",
      externalChatId: "120363000000000101@g.us",
      name: "Condominio Esempio - Scala W",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
      initialOnboardingState: "active",
      remindersMuted: true,
    });

    const hAlpha = await localRepo.createHousehold({
      groupId: group.id,
      label: "Famiglia Alpha",
      participates: true,
      rotationOrder: 0,
    });
    const hBeta = await localRepo.createHousehold({
      groupId: group.id,
      label: "Mario Beta",
      participates: true,
      rotationOrder: 1,
    });

    await localRepo.upsertParticipants(group.id, [
      { externalUserId: "500001@lid", displayName: "Anna Alpha", phoneOrHandle: "390001110011" },
      { externalUserId: "500002@lid", displayName: "500002000002", phoneOrHandle: "390001119999" },
      { externalUserId: "500003@lid", displayName: "Luca Gamma", phoneOrHandle: "390001110033" },
      { externalUserId: "500004@lid", displayName: "500004000004", phoneOrHandle: "390001114444" },
    ]);

    const memberAlpha = (await localRepo.getMemberByExternalUser(group.id, "500001@lid"))!;
    await localRepo.assignMemberToHousehold({
      memberId: memberAlpha.id,
      groupId: group.id,
      householdId: hAlpha.id,
      participates: true,
      isPrimaryContact: true,
      censusStatus: "confirmed",
    });

    const now = new Date("2026-12-30T10:00:00.000Z");
    await localRepo.upsertAdminSilentStaging({
      channel: "whatsapp",
      adminUserId: "390001112222@s.whatsapp.net",
      targetGroupId: group.id,
      armedSilentJoin: false,
      expiresAtIso: new Date(now.getTime() + 60 * 60_000).toISOString(),
    });

    const wasteQueries: string[] = [];
    const mockLlm: LLMClient = {
      isConfigured: true,
      async parseCensusReply() { throw new Error("unused"); },
      async extractMunicipalSchedule() { throw new Error("unused"); },
      async extractExistingCalendar() { throw new Error("unused"); },
      async extractWasteRegulation() { throw new Error("unused"); },
      async summarizeWasteRegulation() { return "summary"; },
      async classifyWasteItem(params) {
        wasteQueries.push(params.queryText);
        return "La bottiglia di plastica va nel bidone della plastica.";
      },
      async parseUserIntent(params) {
        if (/mostrami i membri|associa/i.test(params.messageText)) {
          return {
            intent: "census_status",
            targetHouseholdHint: null,
            wasteItemQuery: null,
            binFilter: null,
            targetDateIso: null,
            municipalityName: null,
            regulationText: null,
            conversationalReply: null,
          };
        }
        return {
          intent: "waste_question",
          targetHouseholdHint: null,
          wasteItemQuery: params.messageText,
          binFilter: null,
          targetDateIso: null,
          municipalityName: null,
          regulationText: null,
          conversationalReply: null,
        };
      },
    };

    const waAdapter = new MockAdapter();
    const orch = new BotOrchestrator(
      localRepo,
      mockLlm,
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 3,
      },
      analytics,
      adminAuth
    );

    const sendDm = async (eventId: string, senderId: string, text: string) => {
      await orch.handleEvent(
        {
          type: "message",
          channel: "whatsapp",
          eventId,
          chatId: senderId,
          isGroup: false,
          senderId,
          senderName: "Sender",
          text,
          isMentioningBot: false,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        waAdapter,
        now
      );
      return waAdapter.directMessages.at(-1)?.text ?? "";
    };

    const adminId = "390001112222@s.whatsapp.net";
    const nonAdminId = "390009998888@s.whatsapp.net";

    // 1. Natural-language listing in active staging
    const list1 = await sendDm("nl-list-1", adminId, "mostrami i membri non associati");
    expect(list1).toContain("*N2* — Mario Beta");
    expect(list1).toContain("+390001119999");
    expect(list1).toContain("+390001114444");
    expect(list1).toContain("Luca Gamma");
    expect(waAdapter.groupMessages).toHaveLength(0);

    const list2 = await sendDm("nl-list-2", adminId, "chi manca nel calendario?");
    expect(list2).toContain("*N2* — Mario Beta");
    expect(list2).toContain("Membri del gruppo non associati (3)");

    // 2. Natural-language link with spaced phone + preposition & reversed identity
    const link1 = await sendDm("nl-link-1", adminId, "associa +39 000 111 9999 a Mario Beta");
    expect(link1).toContain("+390001119999");
    expect(link1).toContain("Mario Beta");
    expect(link1).toContain("Nessun messaggio inviato al gruppo");
    expect((await localRepo.getMemberByExternalUser(group.id, "500002@lid"))?.householdId).toBe(hBeta.id);

    const link2 = await sendDm("nl-link-2", adminId, "Famiglia Alpha è +39 000 111 0033");
    expect(link2).toContain("Luca Gamma");
    expect(link2).toContain("Famiglia Alpha");
    expect(link2).toContain("(secondo contatto)");
    const mGamma = await localRepo.getMemberByExternalUser(group.id, "500003@lid");
    expect(mGamma?.householdId).toBe(hAlpha.id);
    expect(mGamma?.isPrimaryContact).toBe(false);

    // 3. Natural-language unlink and exempt
    const unlinkReply = await sendDm("nl-unlink-1", adminId, "scollega +39 000 111 0033 dal nucleo");
    expect(unlinkReply).toContain("scollegato");
    expect((await localRepo.getMemberByExternalUser(group.id, "500003@lid"))?.censusStatus).toBe("pending");

    const exemptReply = await sendDm("nl-exempt-1", adminId, "escludi Luca Gamma dai turni");
    expect(exemptReply).toContain("esentato");
    expect((await localRepo.getMemberByExternalUser(group.id, "500003@lid"))?.censusStatus).toBe("exempt");

    // 4. Multi-line batch NL commands (reset one via unlink and re-link + exempt another)
    // Ordered members: M1=+390001114444, M2=+390001119999, M3=Anna Alpha, M4=Luca Gamma
    const batchReply = await sendDm(
      "nl-batch-1",
      adminId,
      "scollega M2\nesenta M1"
    );
    expect(batchReply).toContain("scollegato");
    expect(batchReply).toContain("esentato");
    expect(batchReply).toContain("Nessun messaggio inviato al gruppo");
    expect((await localRepo.getMemberByExternalUser(group.id, "500002@lid"))?.censusStatus).toBe("pending");
    expect((await localRepo.getMemberByExternalUser(group.id, "500004@lid"))?.censusStatus).toBe("exempt");
    expect(waAdapter.groupMessages).toHaveLength(0);

    // 5. Normal waste question is NOT hijacked by NL staging handlers
    const wasteReply = await sendDm("nl-waste-1", adminId, "dove butto la plastica?");
    expect(wasteReply).toContain("plastica");
    expect(wasteQueries.length).toBeGreaterThan(0);

    // 6. Non-admin sending NL staging queries/actions is blocked by DM privacy and does NOT mutate D1
    const nonAdminList = await sendDm("nl-unauth-1", nonAdminId, "mostrami i membri non associati");
    expect(nonAdminList).toContain("Informazioni condominiali non disponibili in chat privata");
    expect(nonAdminList).not.toContain("Mario Beta");

    const nonAdminLink = await sendDm("nl-unauth-2", nonAdminId, "associa +39 000 111 9999 a Mario Beta");
    expect(nonAdminLink).toContain("Informazioni condominiali non disponibili in chat privata");
    expect((await localRepo.getMemberByExternalUser(group.id, "500002@lid"))?.householdId).toBeNull();
    expect(waAdapter.groupMessages).toHaveLength(0);
  });

  it("handles Italian connectors, Name+phone displayName upgrade, self-household across @lid, and staging syntax fallback", async () => {
    const localDb = createInMemoryD1();
    const localRepo = new CondoRepository(localDb);
    const analytics = new AnalyticsService(localDb, "silent-nl-fix-salt");
    const adminAuth = new AdminAuthService(localDb, {
      publicBaseUrl: "https://ecoturni.example.com",
      sessionSecret: "silent-nl-fix-session-secret",
      analyticsSalt: "silent-nl-fix-salt",
      allowlist: {
        telegramUserIds: [],
        telegramUsernames: [],
        whatsappNumbers: ["390001112222"],
      },
    });

    const { group } = await localRepo.findOrCreateGroup({
      channel: "whatsapp",
      externalChatId: "120363000000000102@g.us",
      name: "Condominio Esempio - Scala V",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
      initialOnboardingState: "active",
      remindersMuted: true,
    });

    const hAlpha = await localRepo.createHousehold({
      groupId: group.id,
      label: "Famiglia Alpha",
      participates: true,
      rotationOrder: 0,
    });
    const hBeta = await localRepo.createHousehold({
      groupId: group.id,
      label: "Mario Beta",
      participates: true,
      rotationOrder: 1,
    });

    // Admin member is stored as @lid with phoneOrHandle matching admin JID 390001112222@s.whatsapp.net
    await localRepo.upsertParticipants(group.id, [
      { externalUserId: "600001@lid", displayName: "Admin Example", phoneOrHandle: "390001112222" },
      { externalUserId: "600002@lid", displayName: "600002000002", phoneOrHandle: "390001119999" },
      { externalUserId: "600003@lid", displayName: "600003000003", phoneOrHandle: "390001114444" },
      { externalUserId: "600004@lid", displayName: "600004000004", phoneOrHandle: "390001110033" },
    ]);

    const adminMember = (await localRepo.getMemberByExternalUser(group.id, "600001@lid"))!;
    await localRepo.assignMemberToHousehold({
      memberId: adminMember.id,
      groupId: group.id,
      householdId: hAlpha.id,
      participates: true,
      isPrimaryContact: true,
      censusStatus: "confirmed",
    });

    const now = new Date("2026-12-30T17:35:00.000Z");
    await localRepo.upsertAdminSilentStaging({
      channel: "whatsapp",
      adminUserId: "390001112222@s.whatsapp.net",
      targetGroupId: group.id,
      armedSilentJoin: false,
      expiresAtIso: new Date(now.getTime() + 60 * 60_000).toISOString(),
    });

    const mockLlm: LLMClient = {
      isConfigured: true,
      async parseCensusReply() { throw new Error("unused"); },
      async extractMunicipalSchedule() { throw new Error("unused"); },
      async extractExistingCalendar() { throw new Error("unused"); },
      async extractWasteRegulation() { throw new Error("unused"); },
      async summarizeWasteRegulation() { return "summary"; },
      async classifyWasteItem() { return "ok"; },
      async parseUserIntent() {
        return {
          intent: "census_status",
          targetHouseholdHint: null,
          wasteItemQuery: null,
          binFilter: null,
          targetDateIso: null,
          municipalityName: null,
          regulationText: null,
          conversationalReply: null,
        };
      },
    };

    const waAdapter = new MockAdapter();
    const orch = new BotOrchestrator(
      localRepo,
      mockLlm,
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 3,
      },
      analytics,
      adminAuth
    );

    const sendDm = async (eventId: string, senderId: string, text: string) => {
      await orch.handleEvent(
        {
          type: "message",
          channel: "whatsapp",
          eventId,
          chatId: senderId,
          isGroup: false,
          senderId,
          senderName: "Sender",
          text,
          isMentioningBot: false,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        waAdapter,
        now
      );
      return waAdapter.directMessages.at(-1)?.text ?? "";
    };

    const adminId = "390001112222@s.whatsapp.net";
    const nonAdminId = "390009998888@s.whatsapp.net";

    // 1. Italian connector "è nel nucleo con"
    const connReply = await sendDm(
      "nlf-conn-1",
      adminId,
      "+39 000 111 9999 è nel nucleo con Mario Beta"
    );
    expect(connReply).toContain("+390001119999");
    expect(connReply).toContain("Mario Beta");
    expect((await localRepo.getMemberByExternalUser(group.id, "600002@lid"))?.householdId).toBe(hBeta.id);

    // 2. Name + embedded phone + self-household across @s.whatsapp.net <-> @lid + displayName upgrade
    const selfReply = await sendDm(
      "nlf-self-1",
      adminId,
      "Chiara Test +39 000 111 4444 è nel mio nucleo"
    );
    expect(selfReply).toContain("Chiara Test (+390001114444)");
    expect(selfReply).toContain("Famiglia Alpha");
    expect(selfReply).toContain("(secondo contatto)");
    const mChiara = await localRepo.getMemberByExternalUser(group.id, "600003@lid");
    expect(mChiara?.householdId).toBe(hAlpha.id);
    expect(mChiara?.isPrimaryContact).toBe(false);
    expect(mChiara?.displayName).toBe("Chiara Test");

    // 3. "aggiungi ... al mio nucleo" and "metti ... nel nucleo di ..."
    const addSelfReply = await sendDm(
      "nlf-add-self",
      adminId,
      "aggiungi +39 000 111 0033 al mio nucleo"
    );
    expect(addSelfReply).toContain("+390001110033");
    expect(addSelfReply).toContain("Famiglia Alpha");
    expect((await localRepo.getMemberByExternalUser(group.id, "600004@lid"))?.householdId).toBe(hAlpha.id);

    const mettiReply = await sendDm(
      "nlf-metti-1",
      adminId,
      "metti +39 000 111 9999 nel nucleo di Mario Beta"
    );
    expect(mettiReply).toContain("Mario Beta");
    expect((await localRepo.getMemberByExternalUser(group.id, "600002@lid"))?.householdId).toBe(hBeta.id);

    // 4. Unrecognized member/household phrase in active staging gets helpful hint, not privacy block
    const fallbackReply = await sendDm(
      "nlf-fallback-1",
      adminId,
      "sposta il nucleo di ieri"
    );
    expect(fallbackReply).toContain("Non ho capito l'operazione sui membri");
    expect(fallbackReply).not.toContain("Informazioni condominiali non disponibili in chat privata");

    // Non-admin still gets privacy block and cannot mutate D1
    const deniedReply = await sendDm(
      "nlf-unauth-1",
      nonAdminId,
      "Chiara Test +39 000 111 4444 è nel mio nucleo"
    );
    expect(deniedReply).toContain("Informazioni condominiali non disponibili in chat privata");
    expect(waAdapter.groupMessages).toHaveLength(0);
  });

  it("routes free-form admin staging requests through LLM Command Router with preview + confirmation and zero group echo", async () => {
    const localDb = createInMemoryD1();
    const localRepo = new CondoRepository(localDb);
    const analytics = new AnalyticsService(localDb, "llm-router-salt");
    const adminAuth = new AdminAuthService(localDb, {
      publicBaseUrl: "https://ecoturni.example.com",
      sessionSecret: "llm-router-session-secret",
      analyticsSalt: "llm-router-salt",
      allowlist: {
        telegramUserIds: [],
        telegramUsernames: [],
        whatsappNumbers: ["390001112222"],
      },
    });

    const { group } = await localRepo.findOrCreateGroup({
      channel: "whatsapp",
      externalChatId: "120363000000000103@g.us",
      name: "Condominio Esempio - Scala R",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
      initialOnboardingState: "active",
      remindersMuted: true,
    });

    const hAlpha = await localRepo.createHousehold({
      groupId: group.id,
      label: "Famiglia Alpha",
      participates: true,
      rotationOrder: 0,
    });
    await localRepo.createHousehold({
      groupId: group.id,
      label: "Mario Beta",
      participates: true,
      rotationOrder: 1,
    });

    await localRepo.upsertParticipants(group.id, [
      { externalUserId: "700001@lid", displayName: "Admin Example", phoneOrHandle: "390001112222" },
      { externalUserId: "700002@lid", displayName: "700002000002", phoneOrHandle: "390001119999" },
      { externalUserId: "700003@lid", displayName: "Luca Gamma", phoneOrHandle: "390001110033" },
    ]);

    const adminMember = (await localRepo.getMemberByExternalUser(group.id, "700001@lid"))!;
    await localRepo.assignMemberToHousehold({
      memberId: adminMember.id,
      groupId: group.id,
      householdId: hAlpha.id,
      participates: true,
      isPrimaryContact: true,
      censusStatus: "confirmed",
    });

    const now = new Date("2026-12-30T18:00:00.000Z");
    await localRepo.upsertAdminSilentStaging({
      channel: "whatsapp",
      adminUserId: "390001112222@s.whatsapp.net",
      targetGroupId: group.id,
      armedSilentJoin: false,
      expiresAtIso: new Date(now.getTime() + 60 * 60_000).toISOString(),
    });

    const routerCalls: Array<{ text: string; serializedContext: string }> = [];
    const wasteCalls: string[] = [];

    const mockLlm: LLMClient = {
      isConfigured: true,
      async parseCensusReply() { throw new Error("unused"); },
      async extractMunicipalSchedule() { throw new Error("unused"); },
      async extractExistingCalendar() { throw new Error("unused"); },
      async extractWasteRegulation() { throw new Error("unused"); },
      async summarizeWasteRegulation() { return "summary"; },
      async classifyWasteItem(params) {
        wasteCalls.push(params.queryText);
        return "La plastica va nel bidone giallo.";
      },
      async parseUserIntent() {
        return {
          intent: "census_status",
          targetHouseholdHint: null,
          wasteItemQuery: null,
          binFilter: null,
          targetDateIso: null,
          municipalityName: null,
          regulationText: null,
          conversationalReply: null,
        };
      },
      async parseAdminStagingCommands(params) {
        routerCalls.push({
          text: params.messageText,
          serializedContext: JSON.stringify(params.context),
        });
        if (/9999/.test(params.messageText)) {
          return {
            understood: true,
            commands: [
              {
                command: "link_member",
                memberSelector: "9999",
                householdSelector: "__SELF__",
                displayNameHint: "Elena Test",
              },
              {
                command: "exempt_member",
                memberSelector: "Luca Gamma",
              },
            ],
            clarificationQuestion: null,
          };
        }
        if (/città|citta|zitto/i.test(params.messageText)) {
          return {
            understood: true,
            commands: [
              { command: "set_municipality", municipality: "Verona (AMIA)" },
              { command: "mute_group" },
            ],
            clarificationQuestion: null,
          };
        }
        if (/indirizzo web/i.test(params.messageText)) {
          return {
            understood: true,
            commands: [{ command: "show_links" }],
            clarificationQuestion: null,
          };
        }
        return {
          understood: false,
          commands: [{ command: "unknown" }],
          clarificationQuestion: null,
        };
      },
    };

    const waAdapter = new MockAdapter();
    const orch = new BotOrchestrator(
      localRepo,
      mockLlm,
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 3,
      },
      analytics,
      adminAuth
    );

    const sendDm = async (eventId: string, senderId: string, text: string) => {
      await orch.handleEvent(
        {
          type: "message",
          channel: "whatsapp",
          eventId,
          chatId: senderId,
          isGroup: false,
          senderId,
          senderName: "Admin",
          text,
          isMentioningBot: false,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        waAdapter,
        now
      );
      return waAdapter.directMessages.at(-1)?.text ?? "";
    };

    const adminId = "390001112222@s.whatsapp.net";
    const nonAdminId = "390009998888@s.whatsapp.net";

    // 1. Free-form multi-command request -> triggers LLM router, NO immediate D1 write, sends preview
    const previewReply = await sendDm(
      "llm-cmd-1",
      adminId,
      "tieni presente che il 9999 è Elena Test e vive da me, mentre Luca non lo fa"
    );
    expect(routerCalls).toHaveLength(1);
    expect(routerCalls[0]!.serializedContext).toContain("\"last4\":\"9999\"");
    expect(routerCalls[0]!.serializedContext).not.toContain("390001119999");
    expect(routerCalls[0]!.serializedContext).not.toContain("700002@lid");
    expect(previewReply).toContain("Conferma modifiche in staging");
    expect(previewReply).toContain("Elena Test (+390001119999)");
    expect(previewReply).toContain("salverò il nome \"Elena Test\"");
    expect(previewReply).toContain("(secondo contatto)");
    expect(previewReply).toContain("Esenta *Luca Gamma (+390001110033)*");
    expect((await localRepo.getMemberByExternalUser(group.id, "700002@lid"))?.householdId).toBeNull();
    expect((await localRepo.getMemberByExternalUser(group.id, "700003@lid"))?.censusStatus).toBe("pending");

    // 2. Intermediate read question answers list AND reminds about pending confirmation
    const midReply = await sendDm("llm-cmd-mid", adminId, "mostrami i membri");
    expect(midReply).toContain("Membri e nuclei");
    expect(midReply).toContain("Modifica in attesa di conferma: esecuzione di 2 modifiche in staging");

    // 3. Confirm applies all ops in D1 silently (0 group messages)
    const confirmReply = await sendDm("llm-cmd-ok", adminId, "confermo");
    expect(confirmReply).toContain("Elena Test (+390001119999)");
    expect(confirmReply).toContain("(secondo contatto)");
    expect(confirmReply).toContain("segnato come esentato");
    expect(confirmReply).toContain("Nessun messaggio inviato al gruppo");
    const mElena = await localRepo.getMemberByExternalUser(group.id, "700002@lid");
    expect(mElena?.householdId).toBe(hAlpha.id);
    expect(mElena?.isPrimaryContact).toBe(false);
    expect(mElena?.displayName).toBe("Elena Test");
    const mLuca = await localRepo.getMemberByExternalUser(group.id, "700003@lid");
    expect(mLuca?.censusStatus).toBe("exempt");
    expect((await localRepo.getGroupById(group.id))?.pendingActionJson).toBeNull();
    expect(waAdapter.groupMessages).toHaveLength(0);

    // 4. Second mutation preview + "annulla" leaves D1 unchanged
    const preview2 = await sendDm(
      "llm-cmd-2",
      adminId,
      "imposta città Verona (AMIA) e lascialo zitto"
    );
    expect(preview2).toContain("Conferma modifiche in staging");
    expect(preview2).toContain("Verona (AMIA)");
    const cancelReply = await sendDm("llm-cmd-cancel", adminId, "annulla");
    expect(cancelReply).toContain("annullat");
    const groupAfterCancel = await localRepo.getGroupById(group.id);
    expect(groupAfterCancel?.municipality).toBeNull();
    expect(groupAfterCancel?.pendingActionJson).toBeNull();

    // 5. Read-only LLM-mapped command runs immediately without confirmation
    const linkReply = await sendDm("llm-cmd-read", adminId, "passami l'indirizzo web");
    expect(linkReply).toContain("Link calendario per");
    expect((await localRepo.getGroupById(group.id))?.pendingActionJson).toBeNull();

    // 6. Waste question does NOT call parseAdminStagingCommands
    const callsBeforeWaste = routerCalls.length;
    const wasteReply = await sendDm("llm-cmd-waste", adminId, "dove butto la plastica?");
    expect(wasteReply).toContain("plastica");
    expect(routerCalls.length).toBe(callsBeforeWaste);
    expect(wasteCalls.length).toBeGreaterThan(0);

    // 7. Non-admin NEVER calls parseAdminStagingCommands and gets DM privacy block
    const callsBeforeNonAdmin = routerCalls.length;
    const nonAdminReply = await sendDm(
      "llm-cmd-unauth",
      nonAdminId,
      "tieni presente che il 9999 è Elena Test e vive da me"
    );
    expect(routerCalls.length).toBe(callsBeforeNonAdmin);
    expect(nonAdminReply).toContain("Informazioni condominiali non disponibili in chat privata");
    expect(waAdapter.groupMessages).toHaveLength(0);
  });

  it("extends selected staging TTL to 24h and safely auto-resumes expired admin sessions with confirmation preview", async () => {
    const localDb = createInMemoryD1();
    const localRepo = new CondoRepository(localDb);
    const analytics = new AnalyticsService(localDb, "autoresume-salt");
    const adminAuth = new AdminAuthService(localDb, {
      publicBaseUrl: "https://ecoturni.example.com",
      sessionSecret: "autoresume-session-secret",
      analyticsSalt: "autoresume-salt",
      allowlist: {
        telegramUserIds: [],
        telegramUsernames: [],
        whatsappNumbers: ["390001112222"],
      },
    });

    const { group } = await localRepo.findOrCreateGroup({
      channel: "whatsapp",
      externalChatId: "120363000000000104@g.us",
      name: "Condominio Esempio - Scala Q",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
      initialOnboardingState: "active",
      remindersMuted: true,
    });

    const hAlpha = await localRepo.createHousehold({
      groupId: group.id,
      label: "Famiglia Alpha",
      participates: true,
      rotationOrder: 0,
    });
    await localRepo.upsertParticipants(group.id, [
      { externalUserId: "800001@lid", displayName: "Admin Example", phoneOrHandle: "390001112222" },
      { externalUserId: "800002@lid", displayName: "800002000002", phoneOrHandle: "390001114444" },
    ]);
    const adminMember = (await localRepo.getMemberByExternalUser(group.id, "800001@lid"))!;
    await localRepo.assignMemberToHousehold({
      memberId: adminMember.id,
      groupId: group.id,
      householdId: hAlpha.id,
      participates: true,
      isPrimaryContact: true,
      censusStatus: "confirmed",
    });

    const now = new Date("2026-12-30T20:19:00.000Z");
    const adminId = "390001112222@s.whatsapp.net";
    const nonAdminId = "390009998888@s.whatsapp.net";

    // Seed an EXPIRED staging session (expired 2 hours ago)
    await localRepo.upsertAdminSilentStaging({
      channel: "whatsapp",
      adminUserId: adminId,
      targetGroupId: group.id,
      armedSilentJoin: false,
      expiresAtIso: new Date(now.getTime() - 2 * 60 * 60_000).toISOString(),
    });

    const wasteCalls: string[] = [];
    const mockLlm: LLMClient = {
      isConfigured: true,
      async parseCensusReply() { throw new Error("unused"); },
      async extractMunicipalSchedule() { throw new Error("unused"); },
      async extractExistingCalendar() { throw new Error("unused"); },
      async extractWasteRegulation() { throw new Error("unused"); },
      async summarizeWasteRegulation() { return "summary"; },
      async classifyWasteItem(params) {
        wasteCalls.push(params.queryText);
        return "La plastica va nel bidone giallo.";
      },
      async parseUserIntent() {
        return {
          intent: "census_status",
          targetHouseholdHint: null,
          wasteItemQuery: null,
          binFilter: null,
          targetDateIso: null,
          municipalityName: null,
          regulationText: null,
          conversationalReply: null,
        };
      },
    };

    const waAdapter = new MockAdapter();
    const orch = new BotOrchestrator(
      localRepo,
      mockLlm,
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 3,
      },
      analytics,
      adminAuth
    );

    const sendDm = async (eventId: string, senderId: string, text: string) => {
      await orch.handleEvent(
        {
          type: "message",
          channel: "whatsapp",
          eventId,
          chatId: senderId,
          isGroup: false,
          senderId,
          senderName: "Admin",
          text,
          isMentioningBot: false,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        waAdapter,
        now
      );
      return waAdapter.directMessages.at(-1)?.text ?? "";
    };

    // 1. Expired staging + member action -> auto-resumes, renews 24h TTL, asks for confirmation (NO D1 write yet)
    const resumedPreview = await sendDm(
      "ar-1",
      adminId,
      "Chiara Test +39 000 111 4444 è nel mio nucleo"
    );
    expect(resumedPreview).toContain('Sessione staging riaperta su "Condominio Esempio - Scala Q"');
    expect(resumedPreview).toContain("Conferma modifiche in staging");
    expect(resumedPreview).toContain("Chiara Test (+390001114444)");
    expect(resumedPreview).toContain("secondo contatto");
    expect(resumedPreview).not.toContain("Informazioni condominiali non disponibili");
    expect((await localRepo.getMemberByExternalUser(group.id, "800002@lid"))?.householdId).toBeNull();

    const renewed = await localRepo.getActiveAdminSilentStaging("whatsapp", adminId, now.toISOString());
    expect(renewed?.targetGroupId).toBe(group.id);
    const ttlMs = Date.parse(renewed!.expiresAt) - now.getTime();
    expect(ttlMs).toBeGreaterThan(23 * 60 * 60_000);

    // Confirm applies mutation silently
    const confirmReply = await sendDm("ar-confirm", adminId, "confermo");
    expect(confirmReply).toContain("Chiara Test (+390001114444)");
    expect(confirmReply).toContain("Nessun messaggio inviato al gruppo");
    const mChiara = await localRepo.getMemberByExternalUser(group.id, "800002@lid");
    expect(mChiara?.householdId).toBe(hAlpha.id);
    expect(mChiara?.isPrimaryContact).toBe(false);
    expect(mChiara?.displayName).toBe("Chiara Test");
    expect(waAdapter.groupMessages).toHaveLength(0);

    // 2. Normal waste question with expired staging does NOT auto-resume staging
    await localRepo.clearAdminSilentStaging("whatsapp", adminId);
    const wasteReply = await sendDm("ar-waste", adminId, "dove butto la plastica?");
    expect(wasteReply).toContain("plastica");
    expect(wasteCalls.length).toBeGreaterThan(0);
    expect(await localRepo.getActiveAdminSilentStaging("whatsapp", adminId, now.toISOString())).toBeNull();

    // 3. No staging row + SOLE muted group -> auto-resumes read-only
    const soleReply = await sendDm("ar-sole", adminId, "mostrami i membri non associati");
    expect(soleReply).toContain('Sessione staging riaperta su "Condominio Esempio - Scala Q"');
    expect(soleReply).toContain("Membri e nuclei");

    // 4. No staging row + TWO muted groups -> prompts selection instead of privacy block
    await localRepo.clearAdminSilentStaging("whatsapp", adminId);
    await localRepo.findOrCreateGroup({
      channel: "whatsapp",
      externalChatId: "120363000000000105@g.us",
      name: "Condominio Esempio - Scala P",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
      initialOnboardingState: "active",
      remindersMuted: true,
    });
    const ambigReply = await sendDm("ar-ambig", adminId, "mostrami i membri non associati");
    expect(ambigReply).toContain("/silenzioso gruppi");
    expect(ambigReply).toContain("/silenzioso seleziona");
    expect(ambigReply).not.toContain("Informazioni condominiali non disponibili");

    // 5. Non-admin remains strictly blocked by DM privacy
    const deniedReply = await sendDm(
      "ar-unauth",
      nonAdminId,
      "Chiara Test +39 000 111 4444 è nel mio nucleo"
    );
    expect(deniedReply).toContain("Informazioni condominiali non disponibili in chat privata");
    expect(deniedReply).not.toContain("Scala Q");
    expect(waAdapter.groupMessages).toHaveLength(0);
  });

  it("supports remove_member (bot self-ID and /silenzioso rimuovi) with confirmation and defers unmatched identity sentences to E4 LLM router", async () => {
    const localDb = createInMemoryD1();
    const localRepo = new CondoRepository(localDb);
    const analytics = new AnalyticsService(localDb, "remove-member-salt");
    const adminAuth = new AdminAuthService(localDb, {
      publicBaseUrl: "https://ecoturni.example.com",
      sessionSecret: "remove-member-session-secret",
      analyticsSalt: "remove-member-salt",
      allowlist: {
        telegramUserIds: [],
        telegramUsernames: [],
        whatsappNumbers: ["390001112222"],
      },
    });

    const { group } = await localRepo.findOrCreateGroup({
      channel: "whatsapp",
      externalChatId: "120363000000000106@g.us",
      name: "Condominio Esempio - Scala N",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
      initialOnboardingState: "active",
      remindersMuted: true,
    });

    await localRepo.createHousehold({
      groupId: group.id,
      label: "Famiglia Alpha",
      participates: true,
      rotationOrder: 0,
    });

    // Ordered members: M1=+390001110033, M2=+390001110088, M3=+390001119999
    await localRepo.upsertParticipants(group.id, [
      { externalUserId: "900001@lid", displayName: "900001000001", phoneOrHandle: "390001110033" },
      { externalUserId: "900002@lid", displayName: "900002000002", phoneOrHandle: "390001110088" },
      { externalUserId: "900003@lid", displayName: "900003000003", phoneOrHandle: "390001119999" },
    ]);

    const now = new Date("2026-12-30T20:50:00.000Z");
    const adminId = "390001112222@s.whatsapp.net";
    await localRepo.upsertAdminSilentStaging({
      channel: "whatsapp",
      adminUserId: adminId,
      targetGroupId: group.id,
      armedSilentJoin: false,
      expiresAtIso: new Date(now.getTime() + 24 * 60 * 60_000).toISOString(),
    });

    const llmCalls: string[] = [];
    const mockLlm: LLMClient = {
      isConfigured: true,
      async parseCensusReply() { throw new Error("unused"); },
      async extractMunicipalSchedule() { throw new Error("unused"); },
      async extractExistingCalendar() { throw new Error("unused"); },
      async extractWasteRegulation() { throw new Error("unused"); },
      async summarizeWasteRegulation() { return "summary"; },
      async classifyWasteItem() { return "ok"; },
      async parseUserIntent() { throw new Error("unused"); },
      async parseAdminStagingCommands(params) {
        llmCalls.push(params.messageText);
        if (/amministratore/i.test(params.messageText)) {
          return {
            understood: true,
            commands: [{ command: "exempt_member", memberSelector: "M2" }],
            clarificationQuestion: null,
          };
        }
        return {
          understood: false,
          commands: [{ command: "unknown" }],
          clarificationQuestion: null,
        };
      },
    };

    const waAdapter = new MockAdapter();
    const orch = new BotOrchestrator(
      localRepo,
      mockLlm,
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 3,
      },
      analytics,
      adminAuth
    );

    const sendDm = async (eventId: string, text: string) => {
      await orch.handleEvent(
        {
          type: "message",
          channel: "whatsapp",
          eventId,
          chatId: adminId,
          isGroup: false,
          senderId: adminId,
          senderName: "Admin",
          text,
          isMentioningBot: false,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        waAdapter,
        now
      );
      return waAdapter.directMessages.at(-1)?.text ?? "";
    };

    // 1. "M2 è il numero del bot" -> previews remove_member, keeps row in D1 until confirmed
    const botPreview = await sendDm("rm-bot-1", "M2 è il numero del bot");
    expect(botPreview).toContain("Conferma modifiche in staging");
    expect(botPreview).toContain("Rimuovi *+390001110088* dall'elenco membri del gruppo");
    expect(await localRepo.getMemberByExternalUser(group.id, "900002@lid")).not.toBeNull();

    const botConfirm = await sendDm("rm-bot-ok", "confermo");
    expect(botConfirm).toContain("rimosso dall'elenco membri del gruppo");
    expect(await localRepo.getMemberByExternalUser(group.id, "900002@lid")).toBeNull();
    expect(waAdapter.groupMessages).toHaveLength(0);

    // 2. After deletion, ordered members are: M1=+390001110033, M2=+390001119999
    //    Send loose identity sentence referencing M2 whose RHS is NOT a household -> defers to E4 LLM router
    const handoffPreview = await sendDm("rm-handoff", "M2 è l'amministratore del palazzo");
    expect(llmCalls).toEqual(["M2 è l'amministratore del palazzo"]);
    expect(handoffPreview).not.toContain("Nessun nucleo trovato");
    expect(handoffPreview).toContain("Conferma modifiche in staging");
    expect(handoffPreview).toContain("Esenta");

    await sendDm("rm-handoff-ok", "confermo");
    expect((await localRepo.getMemberByExternalUser(group.id, "900003@lid"))?.censusStatus).toBe("exempt");
    expect(waAdapter.groupMessages).toHaveLength(0);

    // 3. /silenzioso rimuovi M1 stages remove_member preview and deletes only after confirmation
    const slashPreview = await sendDm("rm-slash-1", "/silenzioso rimuovi M1");
    expect(slashPreview).toContain("Conferma modifiche in staging");
    expect(slashPreview).toContain("Rimuovi *+390001110033* dall'elenco membri del gruppo");
    expect(await localRepo.getMemberByExternalUser(group.id, "900001@lid")).not.toBeNull();

    const slashConfirm = await sendDm("rm-slash-ok", "confermo");
    expect(slashConfirm).toContain("rimosso dall'elenco membri del gruppo");
    expect(await localRepo.getMemberByExternalUser(group.id, "900001@lid")).toBeNull();
    expect(waAdapter.groupMessages).toHaveLength(0);
  });

  it("sends deduplicated DM-only reminders before and at expiry for staging operations, armed joins, and staging sessions", async () => {
    const localDb = createInMemoryD1();
    const localRepo = new CondoRepository(localDb);
    const analytics = new AnalyticsService(localDb, "staging-expiry-salt");
    const adminAuth = new AdminAuthService(localDb, {
      publicBaseUrl: "https://ecoturni.example.com",
      sessionSecret: "staging-expiry-secret",
      analyticsSalt: "staging-expiry-salt",
      allowlist: {
        telegramUserIds: ["77001122"],
        telegramUsernames: [],
        whatsappNumbers: ["390001112222"],
      },
    });
    const baseNow = new Date("2026-12-30T10:00:00Z");
    const min = (m: number) => new Date(baseNow.getTime() + m * 60_000);
    const adminWaId = "390001112222@s.whatsapp.net";
    const adminTgId = "77001122";

    const { group } = await localRepo.findOrCreateGroup({
      channel: "whatsapp",
      externalChatId: "120363000000000120@g.us",
      name: "Condominio Test Scadenze",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
      initialOnboardingState: "active",
      remindersMuted: true,
    });
    await localRepo.upsertParticipants(group.id, [
      { externalUserId: "900101@lid", displayName: "Demo Uno", phoneOrHandle: "390001110033" },
    ]);
    await localRepo.upsertAdminSilentStaging({
      channel: "whatsapp",
      adminUserId: adminWaId,
      targetGroupId: group.id,
      armedSilentJoin: false,
      expiresAtIso: min(24 * 60).toISOString(),
    });

    const mockLlm: LLMClient = {
      isConfigured: true,
      async parseCensusReply() { throw new Error("unused"); },
      async extractMunicipalSchedule() { throw new Error("unused"); },
      async extractExistingCalendar() {
        return {
          municipality: "Verona",
          households: ["Famiglia Alpha", "Famiglia Beta"],
          rules: [],
          holidays: [],
          explicitShifts: [
            { shiftDate: "2027-01-04", binName: "Umido", householdLabel: "Famiglia Alpha" },
          ],
          weeklyAssignments: [],
        };
      },
      async extractWasteRegulation() { throw new Error("unused"); },
      async summarizeWasteRegulation() { return "summary"; },
      async classifyWasteItem() { return "ok"; },
      async parseUserIntent() { throw new Error("unused"); },
    };

    const waAdapter = new MockAdapter();
    const tgAdapter = new MockAdapter();
    const orch = new BotOrchestrator(
      localRepo,
      mockLlm,
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 3,
      },
      analytics,
      adminAuth
    );
    const resolve = (ch: string) => (ch === "whatsapp" ? waAdapter : tgAdapter);

    // 1. Pending admin_staging_commands (/silenzioso rimuovi M1)
    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "exp-rm-1",
        chatId: adminWaId,
        isGroup: false,
        senderId: adminWaId,
        senderName: "Admin",
        text: "/silenzioso rimuovi M1",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: baseNow.toISOString(),
      },
      waAdapter,
      baseNow
    );
    waAdapter.directMessages.length = 0;

    // +10m: no warning yet
    expect((await orch.runScheduledTick(resolve, min(10))).stagingRemindersSent).toBe(0);
    expect(waAdapter.directMessages).toHaveLength(0);

    // +18m (12m left): 1 pre-expiry warning DM
    expect((await orch.runScheduledTick(resolve, min(18))).stagingRemindersSent).toBe(1);
    expect(waAdapter.directMessages).toHaveLength(1);
    expect(waAdapter.directMessages[0]!.text).toContain("Promemoria staging");
    expect(waAdapter.directMessages[0]!.text).toContain("confermo");
    expect(waAdapter.groupMessages).toHaveLength(0);

    // +25m (5m left): deduplicated
    expect((await orch.runScheduledTick(resolve, min(25))).stagingRemindersSent).toBe(0);
    expect(waAdapter.directMessages).toHaveLength(1);

    // +31m (expired): cleared in D1 + 1 expiry DM
    expect((await orch.runScheduledTick(resolve, min(31))).stagingRemindersSent).toBe(1);
    expect(waAdapter.directMessages).toHaveLength(2);
    expect(waAdapter.directMessages[1]!.text).toContain("Operazione in staging scaduta");
    expect((await localRepo.getGroupById(group.id))?.pendingActionJson).toBeNull();
    expect(waAdapter.groupMessages).toHaveLength(0);

    // +45m: deduplicated
    expect((await orch.runScheduledTick(resolve, min(45))).stagingRemindersSent).toBe(0);
    expect(waAdapter.directMessages).toHaveLength(2);

    // 2. Staging DM import_calendar triggers pre-expiry & expiry DMs
    waAdapter.directMessages.length = 0;
    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "exp-imp-dm",
        chatId: adminWaId,
        isGroup: false,
        senderId: adminWaId,
        senderName: "Admin",
        text: "/importa\n04/01 Umido - Famiglia Alpha",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: min(50).toISOString(),
      },
      waAdapter,
      min(50)
    );
    waAdapter.directMessages.length = 0;

    expect((await orch.runScheduledTick(resolve, min(68))).stagingRemindersSent).toBe(1);
    expect(waAdapter.directMessages[0]!.text).toContain("importazione calendario esistente");
    expect((await orch.runScheduledTick(resolve, min(81))).stagingRemindersSent).toBe(1);
    expect(waAdapter.directMessages[1]!.text).toContain("Operazione in staging scaduta");
    expect((await localRepo.getGroupById(group.id))?.pendingActionJson).toBeNull();
    expect(waAdapter.groupMessages).toHaveLength(0);

    // 3. Non-staging in-group import_calendar does NOT send admin staging expiry DMs
    const { group: normalGroup } = await localRepo.findOrCreateGroup({
      channel: "whatsapp",
      externalChatId: "120363000000000121@g.us",
      name: "Condominio Normale",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
      initialOnboardingState: "active",
      remindersMuted: false,
    });
    await localRepo.updateGroupOnboarding(normalGroup.id, {
      pendingActionJson: JSON.stringify({
        type: "import_calendar",
        calendar: {
          municipality: "Verona",
          households: ["Famiglia Gamma"],
          rules: [],
          explicitShifts: [
            { shiftDate: "2027-01-04", binName: "Umido", householdLabel: "Famiglia Gamma" },
          ],
          weeklyAssignments: [],
        },
        requestedBy: "Condomino",
        requestedByUserId: "900999@lid",
        createdAtIso: min(100).toISOString(),
      }),
    });
    waAdapter.directMessages.length = 0;
    waAdapter.groupMessages.length = 0;
    expect((await orch.runScheduledTick(resolve, min(118))).stagingRemindersSent).toBe(0);
    expect((await orch.runScheduledTick(resolve, min(131))).stagingRemindersSent).toBe(0);
    expect(waAdapter.directMessages).toHaveLength(0);
    expect(waAdapter.groupMessages).toHaveLength(0);

    // 4. Armed silent join (60m TTL) on Telegram + active staging session (24h TTL) on WhatsApp
    await localRepo.upsertAdminSilentStaging({
      channel: "telegram",
      adminUserId: adminTgId,
      targetGroupId: null,
      armedSilentJoin: true,
      expiresAtIso: min(200 + 60).toISOString(),
    });
    await localRepo.upsertAdminSilentStaging({
      channel: "whatsapp",
      adminUserId: adminWaId,
      targetGroupId: group.id,
      armedSilentJoin: false,
      expiresAtIso: min(200 + 24 * 60).toISOString(),
    });
    waAdapter.directMessages.length = 0;
    tgAdapter.directMessages.length = 0;

    // +30m into armed join: 0 reminders
    expect((await orch.runScheduledTick(resolve, min(230))).stagingRemindersSent).toBe(0);
    // +48m (12m left on armed join): 1 TG pre-expiry DM
    expect((await orch.runScheduledTick(resolve, min(248))).stagingRemindersSent).toBe(1);
    expect(tgAdapter.directMessages).toHaveLength(1);
    expect(tgAdapter.directMessages[0]!.text).toContain("Promemoria ingresso silenzioso");
    // +55m: deduplicated
    expect((await orch.runScheduledTick(resolve, min(255))).stagingRemindersSent).toBe(0);
    // +62m: 1 TG expiry DM and armedSilentJoin disarmed
    expect((await orch.runScheduledTick(resolve, min(262))).stagingRemindersSent).toBe(1);
    expect(tgAdapter.directMessages).toHaveLength(2);
    expect(tgAdapter.directMessages[1]!.text).toContain("Ingresso silenzioso scaduto");
    expect((await localRepo.getLastAdminSilentStaging("telegram", adminTgId))?.armedSilentJoin).toBe(false);
    // +75m: deduplicated
    expect((await orch.runScheduledTick(resolve, min(275))).stagingRemindersSent).toBe(0);
    expect(tgAdapter.groupMessages).toHaveLength(0);

    // Active 24h WA staging session: +22h no reminder
    expect((await orch.runScheduledTick(resolve, min(200 + 22 * 60))).stagingRemindersSent).toBe(0);
    // +23h15m (45m left): 1 WA pre-expiry DM
    expect((await orch.runScheduledTick(resolve, min(200 + 23 * 60 + 15))).stagingRemindersSent).toBe(1);
    expect(waAdapter.directMessages).toHaveLength(1);
    expect(waAdapter.directMessages[0]!.text).toContain("Promemoria sessione staging");
    // +23h40m: deduplicated
    expect((await orch.runScheduledTick(resolve, min(200 + 23 * 60 + 40))).stagingRemindersSent).toBe(0);
    // +24h05m: 1 WA expiry DM, targetGroupId preserved for auto-resume
    expect((await orch.runScheduledTick(resolve, min(200 + 24 * 60 + 5))).stagingRemindersSent).toBe(1);
    expect(waAdapter.directMessages).toHaveLength(2);
    expect(waAdapter.directMessages[1]!.text).toContain("Sessione staging scaduta");
    expect((await localRepo.getLastAdminSilentStaging("whatsapp", adminWaId))?.targetGroupId).toBe(group.id);
    // +24h20m: deduplicated
    expect((await orch.runScheduledTick(resolve, min(200 + 24 * 60 + 20))).stagingRemindersSent).toBe(0);
    expect(waAdapter.groupMessages).toHaveLength(0);

    // 5. Refreshing staging resets reminder flags; ancient expired row (>60m late) stays silent
    await localRepo.upsertAdminSilentStaging({
      channel: "telegram",
      adminUserId: adminTgId,
      targetGroupId: null,
      armedSilentJoin: true,
      expiresAtIso: min(300).toISOString(),
    });
    const refreshed = await localRepo.getLastAdminSilentStaging("telegram", adminTgId);
    expect(refreshed?.expiryWarningSentAt).toBeNull();
    expect(refreshed?.expiredNotifiedAt).toBeNull();

    tgAdapter.directMessages.length = 0;
    // Run tick 2 hours past expiry (outside 60m grace cutoff)
    expect((await orch.runScheduledTick(resolve, min(420))).stagingRemindersSent).toBe(0);
    expect(tgAdapter.directMessages).toHaveLength(0);
    const stale = await localRepo.getLastAdminSilentStaging("telegram", adminTgId);
    expect(stale?.armedSilentJoin).toBe(false);
    expect(stale?.expiredNotifiedAt).not.toBeNull();
  });

  it("auto-prunes isBot members, creates new households cleanly in staging, deduplicates displayNameHint by phone, and blocks hallucinated self-links", async () => {
    const localDb = createInMemoryD1();
    const localRepo = new CondoRepository(localDb);
    const analytics = new AnalyticsService(localDb, "self-guard-salt");
    const adminAuth = new AdminAuthService(localDb, {
      publicBaseUrl: "https://ecoturni.example.com",
      sessionSecret: "self-guard-secret",
      analyticsSalt: "self-guard-salt",
      allowlist: {
        telegramUserIds: [],
        telegramUsernames: [],
        whatsappNumbers: ["390001112222"],
      },
    });
    const now = new Date("2026-12-30T21:15:00Z");
    const adminId = "900200@lid";

    const { group } = await localRepo.findOrCreateGroup({
      channel: "whatsapp",
      externalChatId: "120363000000000200@g.us",
      name: "Condominio Test Nuclei",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
      initialOnboardingState: "active",
      remindersMuted: true,
    });
    const adminHousehold = await localRepo.createHousehold({
      groupId: group.id,
      label: "Admin Demo",
      participates: true,
    });
    await localRepo.createHousehold({
      groupId: group.id,
      label: "Famiglia Uno",
      participates: true,
    });

    // Seed an existing imported shift to ensure create_household leaves it untouched
    await localRepo.replaceFutureShifts(group.id, "2027-01-04", [
      {
        groupId: group.id,
        shiftDate: "2027-01-04",
        binName: "Umido",
        householdId: adminHousehold.id,
        status: "scheduled",
        note: null,
      },
    ]);

    // Seed participants including a stale bot row that existed before isBot filtering
    await localRepo.upsertParticipants(group.id, [
      { externalUserId: adminId, displayName: "Admin", phoneOrHandle: "390001112222" },
      { externalUserId: "90020001@lid", displayName: "90020001", phoneOrHandle: "390001110044" },
      { externalUserId: "90020002@lid", displayName: "90020002", phoneOrHandle: "390001110077" },
      { externalUserId: "90020099@lid", displayName: "90020099", phoneOrHandle: "390001119999" },
    ]);
    const adminMember = (await localRepo.getMemberByExternalUser(group.id, adminId))!;
    await localRepo.assignMemberToHousehold({
      memberId: adminMember.id,
      groupId: group.id,
      householdId: adminHousehold.id,
      participates: true,
      isPrimaryContact: true,
      censusStatus: "confirmed",
    });

    // 1. Auto-prune stale bot participant when upsertParticipants sees isBot: true
    expect(await localRepo.getMemberByExternalUser(group.id, "90020099@lid")).not.toBeNull();
    await localRepo.upsertParticipants(group.id, [
      { externalUserId: "90020099@lid", displayName: "Bot", phoneOrHandle: "390001119999", isBot: true },
    ]);
    expect(await localRepo.getMemberByExternalUser(group.id, "90020099@lid")).toBeNull();

    // Activate staging session
    await localRepo.upsertAdminSilentStaging({
      channel: "whatsapp",
      adminUserId: adminId,
      targetGroupId: group.id,
      armedSilentJoin: false,
      expiresAtIso: new Date(now.getTime() + 24 * 60 * 60_000).toISOString(),
    });

    let llmMode: "hallucinate_self" | "hallucinate_admin_n1" | "create_and_link" | "explicit_self" =
      "hallucinate_self";
    const mockLlm: LLMClient = {
      isConfigured: true,
      async parseCensusReply() { throw new Error("unused"); },
      async extractMunicipalSchedule() { throw new Error("unused"); },
      async extractExistingCalendar() { throw new Error("unused"); },
      async extractWasteRegulation() { throw new Error("unused"); },
      async summarizeWasteRegulation() { return "summary"; },
      async classifyWasteItem() { return "ok"; },
      async parseUserIntent() { throw new Error("unused"); },
      async parseAdminStagingCommands() {
        if (llmMode === "hallucinate_self") {
          return {
            understood: true,
            commands: [
              { command: "link_member", memberSelector: "M1", householdSelector: "__SELF__", displayNameHint: "Mario Rossi" },
              { command: "link_member", memberSelector: "M2", householdSelector: "__SELF__", displayNameHint: "Mario Rossi" },
            ],
            clarificationQuestion: null,
          };
        }
        if (llmMode === "hallucinate_admin_n1") {
          return {
            understood: true,
            commands: [
              { command: "link_member", memberSelector: "M1", householdSelector: "N1", displayNameHint: "Mario Rossi" },
              { command: "link_member", memberSelector: "M2", householdSelector: "N1", displayNameHint: "Mario Rossi" },
            ],
            clarificationQuestion: null,
          };
        }
        if (llmMode === "explicit_self") {
          return {
            understood: true,
            commands: [
              { command: "link_member", memberSelector: "M1", householdSelector: "__SELF__" },
            ],
            clarificationQuestion: null,
          };
        }
        return {
          understood: true,
          commands: [
            { command: "create_household", householdLabel: "Mario Rossi (+39 000 111 0044)", participates: true },
            { command: "link_member", memberSelector: "M1", householdSelector: "Mario Rossi", displayNameHint: "Mario Rossi" },
            { command: "link_member", memberSelector: "M2", householdSelector: "Mario Rossi", displayNameHint: "Mario Rossi" },
          ],
          clarificationQuestion: null,
        };
      },
    };

    const waAdapter = new MockAdapter();
    const orch = new BotOrchestrator(
      localRepo,
      mockLlm,
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 3,
      },
      analytics,
      adminAuth
    );

    const sendDm = async (eventId: string, text: string) => {
      await orch.handleEvent(
        {
          type: "message",
          channel: "whatsapp",
          eventId,
          chatId: adminId,
          isGroup: false,
          senderId: adminId,
          senderHandle: "390001112222",
          senderName: "Admin",
          text,
          isMentioningBot: false,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        waAdapter,
        now
      );
      return waAdapter.directMessages.at(-1)?.text ?? "";
    };

    // 2. Reject hallucinated __SELF__ for third-person phrasing
    const rejectSelf = await sendDm(
      "sg-1",
      "M1 e M2 appartengono allo stesso nucleo familiare: Mario Rossi (+39 000 111 0044)"
    );
    expect(rejectSelf).toContain('non hai indicato "nel mio nucleo"');
    expect((await localRepo.getGroupById(group.id))?.pendingActionJson).toBeNull();

    // 3. Reject hallucinated admin household index N1 for third-person phrasing
    llmMode = "hallucinate_admin_n1";
    const rejectN1 = await sendDm(
      "sg-2",
      "M1 e M2 appartengono allo stesso nucleo familiare: Mario Rossi (+39 000 111 0044)"
    );
    expect(rejectN1).toContain('non hai indicato "nel mio nucleo"');
    expect((await localRepo.getGroupById(group.id))?.pendingActionJson).toBeNull();

    // 4. create_household + link_member batch with phone-scoped displayNameHint deduplication
    llmMode = "create_and_link";
    const preview = await sendDm(
      "sg-3",
      "M1 e M2 appartengono allo stesso nucleo familiare: Mario Rossi (+39 000 111 0044)"
    );
    expect(preview).toContain("Conferma modifiche in staging");
    expect(preview).toContain("Crea nuovo nucleo *Mario Rossi*");
    expect(preview).not.toContain("+39 000 111 0044)*");
    expect(preview).toContain('Associa *Mario Rossi (+390001110044)* al nucleo *Mario Rossi* _(salverò il nome "Mario Rossi")_');
    expect(preview).toContain("Associa *+390001110077* al nucleo *Mario Rossi* (secondo contatto)");
    expect(preview).not.toContain("Mario Rossi (+390001110077)");

    // Confirm with trailing punctuation
    const confirmReply = await sendDm("sg-4", "confermo!");
    expect(confirmReply).toContain("Nuovo nucleo *Mario Rossi* creato");
    expect(confirmReply).toContain("Mario Rossi (+390001110044)");
    expect(confirmReply).toContain("secondo contatto");
    expect(waAdapter.groupMessages).toHaveLength(0);

    const householdsAfter = await localRepo.listHouseholds(group.id);
    const createdHh = householdsAfter.find((h) => h.label === "Mario Rossi");
    expect(createdHh).toBeDefined();

    const m1After = await localRepo.getMemberByExternalUser(group.id, "90020001@lid");
    const m2After = await localRepo.getMemberByExternalUser(group.id, "90020002@lid");
    expect(m1After?.householdId).toBe(createdHh!.id);
    expect(m1After?.displayName).toBe("Mario Rossi");
    expect(m1After?.isPrimaryContact).toBe(true);
    expect(m2After?.householdId).toBe(createdHh!.id);
    expect(m2After?.displayName).toBe("90020002");
    expect(m2After?.isPrimaryContact).toBe(false);

    // Existing imported shift remains untouched
    const shiftsAfter = await localRepo.getShiftsOnDate(group.id, "2027-01-04");
    expect(shiftsAfter).toHaveLength(1);
    expect(shiftsAfter[0]!.householdId).toBe(adminHousehold.id);
    expect(shiftsAfter[0]!.binName).toBe("Umido");

    // 5. Explicit first-person phrasing ("nel mio nucleo") still works via E3a fast path
    llmMode = "explicit_self";
    const selfReply = await sendDm("sg-5", "M1 è nel mio nucleo");
    expect(selfReply).toContain("associato silenziosamente al nucleo *Admin Demo*");
    expect(selfReply).toContain("Admin Demo");
  });

  it("handles confirm/cancel typos in staging without falling back to waste classifier", async () => {
    const localDb = createInMemoryD1();
    const localRepo = new CondoRepository(localDb);
    const analytics = new AnalyticsService(localDb, "typo-salt");
    const adminAuth = new AdminAuthService(localDb, {
      publicBaseUrl: "https://ecoturni.example.com",
      sessionSecret: "typo-secret",
      analyticsSalt: "typo-salt",
      allowlist: {
        telegramUserIds: [],
        telegramUsernames: [],
        whatsappNumbers: ["390001112222"],
      },
    });
    const now = new Date("2026-12-30T21:25:00Z");
    const adminId = "390001112222@s.whatsapp.net";

    const { group } = await localRepo.findOrCreateGroup({
      channel: "whatsapp",
      externalChatId: "120363000000000250@g.us",
      name: "Condominio Test Typo",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
      initialOnboardingState: "active",
      remindersMuted: true,
    });
    await localRepo.upsertParticipants(group.id, [
      { externalUserId: "90030001@lid", displayName: "90030001", phoneOrHandle: "390001110055" },
      { externalUserId: "90030002@lid", displayName: "90030002", phoneOrHandle: "390001110066" },
    ]);
    await localRepo.upsertAdminSilentStaging({
      channel: "whatsapp",
      adminUserId: adminId,
      targetGroupId: group.id,
      armedSilentJoin: false,
      expiresAtIso: new Date(now.getTime() + 24 * 60 * 60_000).toISOString(),
    });

    const wasteCalls: string[] = [];
    const mockLlm: LLMClient = {
      isConfigured: true,
      async parseCensusReply() { throw new Error("unused"); },
      async extractMunicipalSchedule() { throw new Error("unused"); },
      async extractExistingCalendar() { throw new Error("unused"); },
      async extractWasteRegulation() { throw new Error("unused"); },
      async summarizeWasteRegulation() { return "summary"; },
      async classifyWasteItem(params) {
        wasteCalls.push(params.queryText);
        return "Batterie -> ecocentro";
      },
      async parseUserIntent() {
        return {
          intent: "waste_question",
          targetHouseholdHint: null,
          wasteItemQuery: "batterie",
          binFilter: null,
          targetDateIso: null,
          municipalityName: null,
          regulationText: null,
          conversationalReply: null,
        };
      },
      async parseAdminStagingCommands() {
        return { understood: false, commands: [{ command: "unknown" }], clarificationQuestion: null };
      },
    };

    const waAdapter = new MockAdapter();
    const orch = new BotOrchestrator(
      localRepo,
      mockLlm,
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 3,
      },
      analytics,
      adminAuth
    );

    const sendDm = async (eventId: string, text: string) => {
      await orch.handleEvent(
        {
          type: "message",
          channel: "whatsapp",
          eventId,
          chatId: adminId,
          isGroup: false,
          senderId: adminId,
          senderName: "Admin",
          text,
          isMentioningBot: false,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        waAdapter,
        now
      );
      return waAdapter.directMessages.at(-1)?.text ?? "";
    };

    // Stage remove_member on M1 (390001110055)
    const preview1 = await sendDm("tp-prev-1", "/silenzioso rimuovi M1");
    expect(preview1).toContain("Conferma modifiche in staging");

    // 2-char typo ("confrrmoo") and short ack ("ok") re-prompt without calling waste classifier
    const nearTypo = await sendDm("tp-near", "confrrmoo");
    expect(nearTypo).toContain("Modifica in attesa di conferma");
    const ackReply = await sendDm("tp-ok", "ok");
    expect(ackReply).toContain("Modifica in attesa di conferma");
    expect(wasteCalls).toHaveLength(0);

    // Genuine waste question still routes to classifyWasteItem
    const wasteReply = await sendDm("tp-waste", "dove butto le batterie?");
    expect(wasteReply).toContain("Batterie -> ecocentro");
    expect(wasteCalls).toHaveLength(1);

    // 1-char typo ("Comfermo") confirms and deletes M1 cleanly
    const confirmReply = await sendDm("tp-comf", "Comfermo");
    expect(confirmReply).toContain("rimosso dall'elenco membri del gruppo");
    expect(await localRepo.getMemberByExternalUser(group.id, "90030001@lid")).toBeNull();
    expect(wasteCalls).toHaveLength(1);
    expect(waAdapter.groupMessages).toHaveLength(0);

    // Stage remove_member on remaining M1 (390001110066), cancel via 1-char typo ("Anulla")
    const preview2 = await sendDm("tp-prev-2", "/silenzioso rimuovi M1");
    expect(preview2).toContain("Conferma modifiche in staging");
    const cancelReply = await sendDm("tp-anul", "Anulla");
    expect(cancelReply).toContain("annullat");
    expect(await localRepo.getMemberByExternalUser(group.id, "90030002@lid")).not.toBeNull();
    expect(wasteCalls).toHaveLength(1);
    expect(waAdapter.groupMessages).toHaveLength(0);
  });

  it("supports confirmed send_group_welcome in admin staging (preserving pending unmute_group), respects annulla, and prevents group-question privacy fallthrough", async () => {
    const localDb = createInMemoryD1();
    const localRepo = new CondoRepository(localDb);
    const analytics = new AnalyticsService(localDb, "welcome-staging-salt");
    const adminAuth = new AdminAuthService(localDb, {
      publicBaseUrl: "https://ecoturni.example.com",
      sessionSecret: "welcome-session-secret",
      analyticsSalt: "welcome-staging-salt",
      allowlist: {
        telegramUserIds: [],
        telegramUsernames: [],
        whatsappNumbers: ["390001112222"],
      },
    });
    const { group } = await localRepo.findOrCreateGroup({
      channel: "whatsapp",
      externalChatId: "120363000000000299@g.us",
      name: "Condominio Benvenuto Test",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    await localRepo.updateGroupOnboarding(group.id, {
      onboardingState: "active",
      remindersMuted: true,
      municipality: "Verona",
    });
    await localRepo.upsertParticipants(group.id, [
      { externalUserId: "90040001@lid", displayName: "Mario Rossi", phoneOrHandle: "390001110077" },
    ]);

    const now = new Date("2027-01-02T20:00:00.000Z");
    const adminId = "390001112222@s.whatsapp.net";
    await localRepo.upsertAdminSilentStaging({
      channel: "whatsapp",
      adminUserId: adminId,
      targetGroupId: group.id,
      armedSilentJoin: false,
      expiresAtIso: new Date(now.getTime() + 60 * 60_000).toISOString(),
    });

    const mockLlm: LLMClient = {
      ...createMockLLM(),
      async parseUserIntent() {
        throw new Error("parseUserIntent must not be called for admin staging group questions");
      },
      async parseAdminStagingCommands({ messageText }) {
        if (/attivalo/i.test(messageText)) {
          return {
            understood: true,
            commands: [{ command: "unmute_group" }],
            clarificationQuestion: null,
          };
        }
        if (/benvenuto/i.test(messageText)) {
          return {
            understood: true,
            commands: [{ command: "send_group_welcome", customNote: "Buon inizio!" }],
            clarificationQuestion: null,
          };
        }
        return {
          understood: false,
          commands: [{ command: "unknown" }],
          clarificationQuestion: null,
        };
      },
    };

    const waAdapter = new MockAdapter();
    const orch = new BotOrchestrator(
      localRepo,
      mockLlm,
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 2,
      },
      analytics,
      adminAuth
    );

    const sendDm = async (eventId: string, text: string) => {
      await orch.handleEvent(
        {
          type: "message",
          channel: "whatsapp",
          eventId,
          chatId: adminId,
          isGroup: false,
          senderId: adminId,
          senderName: "Mario Rossi",
          text,
          isMentioningBot: false,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        waAdapter,
        now
      );
      return waAdapter.directMessages.at(-1)?.text ?? "";
    };

    // 1. Stage unmute_group
    const unmutePreview = await sendDm("wl-1", "attivalo nel gruppo");
    expect(unmutePreview).toContain("Attiva risposte e promemoria in *Condominio Benvenuto Test*");
    expect(waAdapter.groupMessages).toHaveLength(0);

    // 2. Ask an unsupported question mentioning the group -> in-context staging reply (never privacy block)
    const fallbackReply = await sendDm("wl-2", "Puoi cambiare la foto del gruppo?");
    expect(fallbackReply).toContain("Stai gestendo in modalità admin *Condominio Benvenuto Test*");
    expect(fallbackReply).toContain("Modifica in attesa di conferma");
    expect(fallbackReply).not.toContain("non ho accesso a informazioni sui gruppi");
    expect(waAdapter.groupMessages).toHaveLength(0);

    // 3. Follow up requesting welcome message while unmute_group is pending -> preview preserves BOTH ops
    const welcomePreview = await sendDm(
      "wl-3",
      "Puoi scrivere un messaggio di benvenuto appena ti attivo nel gruppo?"
    );
    expect(welcomePreview).toContain("Invia messaggio di benvenuto in *Condominio Benvenuto Test*");
    expect(welcomePreview).toContain("Attiva risposte e promemoria in *Condominio Benvenuto Test*");
    expect(welcomePreview).toContain("Ciao a tutti! Sono EcoTurni");
    expect(welcomePreview).toContain("https://ecoturni.example.com/c/");
    expect(welcomePreview).toContain("Buon inizio!");
    expect(welcomePreview).toContain("applicare e inviare il messaggio nel gruppo");
    expect(waAdapter.groupMessages).toHaveLength(0);

    // 4. Confirm -> unmutes group AND sends exactly 1 welcome message to the group
    const confirmReply = await sendDm("wl-4", "Confermo");
    expect(confirmReply).toContain("attivato");
    expect(confirmReply).toContain("Messaggio di benvenuto inviato in *Condominio Benvenuto Test*");
    expect(confirmReply).not.toContain("Nessun messaggio inviato al gruppo");
    expect(waAdapter.groupMessages).toHaveLength(1);
    expect(waAdapter.groupMessages[0]?.chatId).toBe(group.externalChatId);
    expect(waAdapter.groupMessages[0]?.text).toContain("Ciao a tutti! Sono EcoTurni");
    expect((await localRepo.getGroupById(group.id))?.remindersMuted).toBe(false);

    // 5. On an already active group, send_group_welcome can be previewed and cancelled cleanly
    const activePreview = await sendDm("wl-5", "manda un messaggio di benvenuto");
    expect(activePreview).toContain("Invia messaggio di benvenuto");
    const cancelReply = await sendDm("wl-6", "annulla");
    expect(cancelReply).toContain("invio del messaggio di benvenuto nel gruppo");
    expect(waAdapter.groupMessages).toHaveLength(1);
  });

  it("persists and propagates per-channel bot display names from WhatsApp webhook events and Telegram getBotDisplayName", async () => {
    const localDb = createInMemoryD1();
    const localRepo = new CondoRepository(localDb);
    const analytics = new AnalyticsService(localDb, "bot-name-salt");
    const adminAuth = new AdminAuthService(localDb, {
      publicBaseUrl: "https://ecoturni.example.com",
      sessionSecret: "bot-name-secret",
      analyticsSalt: "bot-name-salt",
      allowlist: {
        telegramUserIds: [],
        telegramUsernames: [],
        whatsappNumbers: ["390001112222"],
      },
    });
    const seenPromptBotNames: string[] = [];
    const spyLlm: LLMClient = {
      ...createMockLLM(),
      async classifyWasteItem(params) {
        if (params.botName) seenPromptBotNames.push(`waste:${params.botName}`);
        return "♻️ *Batterie -> ecocentro*";
      },
      async parseUserIntent(params) {
        if (params.botName) seenPromptBotNames.push(`intent:${params.botName}`);
        return {
          intent: "chat",
          targetHouseholdHint: null,
          wasteItemQuery: null,
          binFilter: null,
          targetDateIso: null,
          municipalityName: null,
          regulationText: null,
          conversationalReply: "Ciao!",
        };
      },
      async parseAdminStagingCommands(params) {
        if (params.botName) seenPromptBotNames.push(`staging:${params.botName}`);
        return {
          understood: true,
          commands: [{ command: "send_group_welcome" }],
          clarificationQuestion: null,
        };
      },
    };

    const waAdapter = new MockAdapter();
    const tgDms: Array<{ userId: string; text: string }> = [];
    const tgAdapter: ChannelAdapter = {
      channel: "telegram",
      async sendMessage() { return true; },
      async sendDirectMessage(userId, text) {
        tgDms.push({ userId, text });
        return true;
      },
      async fetchGroupParticipants() { return []; },
      async getBotDisplayName() { return "Assistente TG Test"; },
    };

    const orch = new BotOrchestrator(
      localRepo,
      spyLlm,
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 2,
        yearEndRecapTime: "18:00",
        yearEndRecapsPerTick: 10,
      },
      analytics,
      adminAuth
    );

    const { group: waGroup } = await localRepo.findOrCreateGroup({
      channel: "whatsapp",
      externalChatId: "120363000000000399@g.us",
      name: "Condominio Scala A Test",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    await localRepo.updateGroupOnboarding(waGroup.id, { onboardingState: "active" });
    await localRepo.upsertParticipants(waGroup.id, [
      { externalUserId: "90050001@lid", displayName: "Mario Rossi", phoneOrHandle: "390001110088" },
    ]);
    const hhWa = await localRepo.createHousehold({
      groupId: waGroup.id,
      label: "Mario Rossi",
      participates: true,
      rotationOrder: 0,
    });
    const mWa = (await localRepo.getMemberByExternalUser(waGroup.id, "90050001@lid"))!;
    await localRepo.assignMemberToHousehold({
      memberId: mWa.id,
      householdId: hhWa.id,
      participates: true,
      isPrimaryContact: true,
      censusStatus: "confirmed",
    });
    await localRepo.replaceFutureShifts(waGroup.id, "2026-01-01", [
      { groupId: waGroup.id, shiftDate: "2026-12-14", binName: "carta", householdId: hhWa.id, status: "completed", note: null },
    ]);

    const now = new Date("2026-12-31T17:30:00.000Z");
    const adminId = "390001112222@s.whatsapp.net";
    await localRepo.upsertAdminSilentStaging({
      channel: "whatsapp",
      adminUserId: adminId,
      targetGroupId: waGroup.id,
      armedSilentJoin: false,
      expiresAtIso: new Date(now.getTime() + 60 * 60_000).toISOString(),
    });

    const sendWaDm = async (eventId: string, text: string) => {
      await orch.handleEvent(
        {
          type: "message",
          channel: "whatsapp",
          eventId,
          chatId: adminId,
          isGroup: false,
          senderId: adminId,
          senderName: "Mario Rossi",
          botName: "Assistente Scala A",
          text,
          isMentioningBot: false,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        waAdapter,
        now
      );
      return waAdapter.directMessages.at(-1)?.text ?? "";
    };

    // 1. /aiuto DM syncs & uses WhatsApp botName
    const helpText = await sendWaDm("bn-1", "/aiuto");
    expect(helpText).toContain("*Assistente Scala A — Chat privata*");
    expect(await localRepo.getBotProfileName("whatsapp")).toBe("Assistente Scala A");

    // 2. Bot-info reply uses WhatsApp botName
    const metaText = await sendWaDm("bn-2", "Messaggi simili invece?");
    expect(metaText).toContain("Messaggi automatici di Assistente Scala A");

    // 3. Welcome preview + staging router receive WhatsApp botName
    const welcomeText = await sendWaDm("bn-3", "manda il benvenuto");
    expect(welcomeText).toContain("Ciao a tutti! Sono Assistente Scala A");

    // 4. Waste classification & intent router receive WhatsApp botName
    await sendWaDm("bn-4", "dove butto le batterie?");
    expect(seenPromptBotNames).toContain("staging:Assistente Scala A");
    expect(seenPromptBotNames).toContain("waste:Assistente Scala A");

    // 5. Telegram adapter fetches its own profile name independently
    await orch.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "bn-tg-1",
        chatId: "555000111",
        isGroup: false,
        senderId: "555000111",
        senderName: "Luca",
        text: "come funzioni?",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      tgAdapter,
      now
    );
    expect(await localRepo.getBotProfileName("telegram")).toBe("Assistente TG Test");
    expect(seenPromptBotNames).toContain("intent:Assistente TG Test");

    // 6. Automatic Dec 31 recap uses persisted WhatsApp botName
    const tick = await orch.runScheduledTick(
      (ch) => (ch === "whatsapp" ? waAdapter : tgAdapter),
      now
    );
    expect(tick.yearEndRecapsSent).toBe(1);
    const recapDm = waAdapter.directMessages.find((m) => m.userId === "90050001@lid");
    expect(recapDm?.text).toContain("Com'è andato il tuo 2026 con Assistente Scala A");
    expect(await localRepo.getBotProfileName("whatsapp")).toBe("Assistente Scala A");
    expect(tgDms.length).toBeGreaterThanOrEqual(1);
  });
});
