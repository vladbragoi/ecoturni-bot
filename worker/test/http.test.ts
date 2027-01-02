import { describe, expect, it, vi } from "vitest";
import { deriveDomainSecret, signHmacSha256 } from "../src/adapters/crypto.js";
import {
  escapeTelegramMarkdownTokens,
  extractTelegramMediaRef,
  normalizeTelegramMarkdown,
  parseTelegramUpdate,
  splitTelegramMessage,
} from "../src/adapters/telegram.js";
import worker from "../src/index.js";
import type { CondoGroup, Household, ShiftWithHousehold } from "../src/types/domain.js";
import { CondoRepository } from "../src/db/repository.js";
import { AnalyticsService } from "../src/services/analytics.js";
import { buildSignedCalendarUrls } from "../src/web/calendarAuth.js";
import {
  CALENDAR_PRINT_SCRIPT,
  CALENDAR_PRINT_SCRIPT_CSP_HASH,
  renderCalendarHtml,
} from "../src/web/calendarPage.js";
import { createTestD1 } from "./helpers/d1.js";

function createTestEnv(): { env: Env; waitPromises: Promise<unknown>[] } {
  const { db } = createTestD1();

  const env = {
    DB: db,
    DEFAULT_TIMEZONE: "Europe/Rome",
    DEFAULT_REMINDER_TIME: "09:00",
    GEMINI_MODEL: "gemini-helium",
    OPENROUTER_MODEL: "openrouter/free",
    CENSUS_DMS_PER_TICK: "3",
    PUBLIC_BASE_URL: "https://ecoturni.example.com",
    BRIDGE_SHARED_SECRET: "test-hmac-secret",
    WHATSAPP_BRIDGE_URL: "https://bridge.example.com",
  } as unknown as Env;

  return { env, waitPromises: [] };
}

function makeCtx(waitPromises: Promise<unknown>[]): ExecutionContext {
  return {
    waitUntil(p: Promise<unknown>) {
      waitPromises.push(p);
    },
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
}

describe("Cloudflare Worker HTTP Routes", () => {
  it("serves GET /health with structured JSON telemetry and without exposing group count", async () => {
    const { env, waitPromises } = createTestEnv();
    const res = await worker.fetch(
      new Request("https://ecoturni.example.com/health"),
      env,
      makeCtx(waitPromises)
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe("ok");
    expect(body.service).toBe("ecoturni-bot");
    expect(body).not.toHaveProperty("groups");
  });

  it("rejects unsigned or tampered bridge webhooks with 401 and accepts valid HMAC-SHA256 webhooks", async () => {
    const { env, waitPromises } = createTestEnv();
    const payload = JSON.stringify({
      type: "message",
      channel: "whatsapp",
      eventId: "e-1",
      chatId: "120363@g.us",
      isGroup: true,
      senderId: "393331@s.whatsapp.net",
      senderName: "Mario",
      text: "ciao a tutti",
      isMentioningBot: false,
      isReplyToBot: false,
    });

    const badRes = await worker.fetch(
      new Request("https://ecoturni.example.com/webhook/bridge/whatsapp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-EcoTurni-Signature": "sha256=invalid",
        },
        body: payload,
      }),
      env,
      makeCtx(waitPromises)
    );
    expect(badRes.status).toBe(401);

    const validSig = await signHmacSha256("test-hmac-secret", payload);
    const okRes = await worker.fetch(
      new Request("https://ecoturni.example.com/webhook/bridge/whatsapp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-EcoTurni-Signature": validSig,
        },
        body: payload,
      }),
      env,
      makeCtx(waitPromises)
    );
    expect(okRes.status).toBe(202);
    await Promise.all(waitPromises);
  });

  it("returns 404 for unknown public calendar tokens", async () => {
    const { env, waitPromises } = createTestEnv();
    const res = await worker.fetch(
      new Request("https://ecoturni.example.com/c/nonexistent"),
      env,
      makeCtx(waitPromises)
    );
    expect(res.status).toBe(404);
  });

  it("rejects wrong secret on POST /admin/telegram/sync-webhook with 401", async () => {
    const { env, waitPromises } = createTestEnv();
    const tgEnv = {
      ...env,
      TELEGRAM_BOT_TOKEN: "dummy-token",
      TELEGRAM_WEBHOOK_SECRET: "real-secret",
    } as unknown as Env;
    const res = await worker.fetch(
      new Request("https://ecoturni.example.com/admin/telegram/sync-webhook", {
        method: "POST",
        headers: {
          "X-Telegram-Bot-Api-Secret-Token": "wrong-secret",
        },
      }),
      tgEnv,
      makeCtx(waitPromises)
    );
    expect(res.status).toBe(401);
  });

  it("requires auth on POST /admin/telegram/sync-webhook (401) and returns 503 when authenticated with missing Telegram secrets", async () => {
    const { env, waitPromises } = createTestEnv();
    const unauthRes = await worker.fetch(
      new Request("https://ecoturni.example.com/admin/telegram/sync-webhook", {
        method: "POST",
      }),
      env,
      makeCtx(waitPromises)
    );
    expect(unauthRes.status).toBe(401);

    const authedEnv = {
      ...(env as unknown as Record<string, unknown>),
      ANALYTICS_DASHBOARD_TOKEN: "sync-admin-token",
    } as unknown as Env;
    const missingSecretsRes = await worker.fetch(
      new Request("https://ecoturni.example.com/admin/telegram/sync-webhook", {
        method: "POST",
        headers: { Authorization: "Bearer sync-admin-token" },
      }),
      authedEnv,
      makeCtx(waitPromises)
    );
    expect(missingSecretsRes.status).toBe(503);
  });

  it("parses Telegram my_chat_member join transitions into group_joined events", () => {
    const event = parseTelegramUpdate({
      update_id: 901,
      my_chat_member: {
        chat: { id: -100123456, type: "supergroup", title: "Condominio Test" },
        from: { id: 42, first_name: "Mario", last_name: "Rossi", username: "mario" },
        date: 1766670000,
        old_chat_member: { status: "left" },
        new_chat_member: { status: "member", user: { is_bot: true } },
      },
    });
    expect(event).not.toBeNull();
    expect(event?.type).toBe("group_joined");
    if (event?.type === "group_joined") {
      expect(event.chatId).toBe("-100123456");
      expect(event.chatName).toBe("Condominio Test");
      expect(event.participants).toHaveLength(1);
      expect(event.participants[0]?.displayName).toBe("Mario Rossi");
    }
  });

  it("strips @botUsername from Telegram mentions when not a slash command", () => {
    const event = parseTelegramUpdate(
      {
        update_id: 902,
        message: {
          message_id: 55,
          date: 1766670100,
          text: "@ecoturni_bot partecipo da solo",
          chat: { id: -100123456, type: "supergroup", title: "EcoTurni" },
          from: { id: 42, first_name: "Mario" },
        },
      },
      "ecoturni_bot"
    );
    expect(event).not.toBeNull();
    expect(event?.type).toBe("message");
    if (event?.type === "message") {
      expect(event.isMentioningBot).toBe(true);
      expect(event.text).toBe("partecipo da solo");
    }
  });

  it("extracts Telegram PDF documents and highest-resolution photos", () => {
    const pdfRef = extractTelegramMediaRef({
      update_id: 903,
      message: {
        message_id: 56,
        date: 1766670200,
        caption: "Calendario attuale",
        chat: { id: -100123456, type: "supergroup" },
        document: {
          file_id: "pdf-file-1",
          file_name: "calendario.pdf",
          mime_type: "application/pdf",
          file_size: 4700,
        },
      },
    });
    expect(pdfRef).toEqual({
      fileId: "pdf-file-1",
      mimeType: "application/pdf",
      filename: "calendario.pdf",
      kind: "document",
    });

    const photoRef = extractTelegramMediaRef({
      update_id: 904,
      message: {
        message_id: 57,
        date: 1766670300,
        chat: { id: -100123456, type: "supergroup" },
        photo: [
          { file_id: "small", width: 90, height: 90 },
          { file_id: "large", width: 1280, height: 960 },
        ],
      },
    });
    expect(photoRef).toEqual({
      fileId: "large",
      mimeType: "image/jpeg",
      filename: "photo.jpg",
      kind: "image",
    });
  });

  it("parses Telegram migrate_to_chat_id into chat_migrated events", () => {
    const event = parseTelegramUpdate({
      update_id: 905,
      message: {
        message_id: 58,
        date: 1766670400,
        chat: { id: -5562383439, type: "group", title: "EcoTurni" },
        migrate_to_chat_id: -1005629433670,
      },
    });
    expect(event).not.toBeNull();
    expect(event?.type).toBe("chat_migrated");
    if (event?.type === "chat_migrated") {
      expect(event.oldChatId).toBe("-5562383439");
      expect(event.newChatId).toBe("-1005629433670");
    }
  });

  it("extracts Telegram PDF ref from reply_to_message.document when replying with text only", () => {
    const replyPdfRef = extractTelegramMediaRef({
      update_id: 906,
      message: {
        message_id: 59,
        date: 1766670500,
        text: "@ecoturni_bot calendario attuale",
        chat: { id: -100123456, type: "supergroup", title: "EcoTurni" },
        reply_to_message: {
          caption: "Calendario attuale",
          document: {
            file_id: "replied-pdf-1",
            file_name: "4_5868216127217212586.pdf",
            mime_type: "application/pdf",
            file_size: 4700,
          },
        },
      },
    });
    expect(replyPdfRef).toEqual({
      fileId: "replied-pdf-1",
      mimeType: "application/pdf",
      filename: "4_5868216127217212586.pdf",
      kind: "document",
    });
  });

  it("splits long multiline Telegram messages at newline boundaries without dropping content", () => {
    const lines = Array.from({ length: 100 }, (_, i) =>
      `Riga ${i + 1}: regola raccolta differenziata numero ${i + 1}`
    );
    const fullText = lines.join("\n");
    expect(fullText.length).toBeGreaterThan(4500);

    const chunks = splitTelegramMessage(fullText, 3900);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(3900);
    }
    expect(chunks.join("\n")).toBe(fullText);
  });

  it("strips @botUsername from slash commands regardless of position", () => {
    const trailing = parseTelegramUpdate(
      {
        update_id: 907,
        message: {
          message_id: 60,
          date: 1766670600,
          text: "/regolamento sintesi @ecoturni_bot",
          chat: { id: -100123456, type: "supergroup", title: "EcoTurni" },
          from: { id: 42, first_name: "Mario" },
        },
      },
      "ecoturni_bot"
    );
    expect(trailing?.type).toBe("message");
    if (trailing?.type === "message") {
      expect(trailing.text).toBe("/regolamento sintesi");
      expect(trailing.isMentioningBot).toBe(true);
    }

    const attached = parseTelegramUpdate(
      {
        update_id: 908,
        message: {
          message_id: 61,
          date: 1766670601,
          text: "/regolamento@ecoturni_bot completo",
          chat: { id: -100123456, type: "supergroup", title: "EcoTurni" },
          from: { id: 42, first_name: "Mario" },
        },
      },
      "ecoturni_bot"
    );
    expect(attached?.type).toBe("message");
    if (attached?.type === "message") {
      expect(attached.text).toBe("/regolamento completo");
      expect(attached.isMentioningBot).toBe(true);
    }
  });

  it("normalizes CommonMark headings, bullets, and bold syntax to Telegram Markdown", () => {
    const raw = [
      "### Scheda Pratica",
      "* **Carta e Cartone**: giornali e scatole",
      "  * **Non conferire**: scontrini",
    ].join("\n");
    expect(normalizeTelegramMarkdown(raw)).toBe(
      [
        "*Scheda Pratica*",
        "• *Carta e Cartone*: giornali e scatole",
        "  • *Non conferire*: scontrini",
      ].join("\n")
    );
  });

  it("normalizes dash bullets, bold headings, double underscores, and extra blank lines, and escapes underscores only in handles/URLs", () => {
    const raw = [
      "### **📍 Orari Isole Ecologiche**",
      "",
      "",
      "",
      "- **Basso Acquar**: lun–sab 7:30–12:30",
      "  - __Nota__: verifica sul sito",
      "",
    ].join("\n");
    expect(normalizeTelegramMarkdown(raw)).toBe(
      [
        "*📍 Orari Isole Ecologiche*",
        "",
        "• *Basso Acquar*: lun–sab 7:30–12:30",
        "  • _Nota_: verifica sul sito",
      ].join("\n")
    );

    const escaped = escapeTelegramMarkdownTokens(
      "Scrivi a @ecoturni_bot o apri https://example.com/my_page_1 in _corsivo_."
    );
    expect(escaped).toBe(
      "Scrivi a @ecoturni\\_bot o apri https://example.com/my\\_page\\_1 in _corsivo_."
    );
  });

  it("promotes quoted human message text when replying with bare @botUsername", () => {
    const event = parseTelegramUpdate(
      {
        update_id: 909,
        message: {
          message_id: 62,
          date: 1766670700,
          text: "@ecoturni_bot",
          chat: { id: -100123456, type: "supergroup", title: "EcoTurni" },
          from: { id: 42, first_name: "Mario" },
          reply_to_message: {
            from: { is_bot: false },
            text: "A chi tocca il prossimo turno?",
          },
        },
      },
      "ecoturni_bot"
    );
    expect(event?.type).toBe("message");
    if (event?.type === "message") {
      expect(event.isMentioningBot).toBe(true);
      expect(event.text).toBe("A chi tocca il prossimo turno?");
      expect(event.replyToText).toBeUndefined();
    }
  });

  it("preserves replyToText when replying to a human or bot message with additional text, and trims leading punctuation", () => {
    const withQuestion = parseTelegramUpdate(
      {
        update_id: 910,
        message: {
          message_id: 63,
          date: 1766670710,
          text: "@ecoturni_bot, dove lo butto?",
          chat: { id: -100123456, type: "supergroup", title: "EcoTurni" },
          from: { id: 42, first_name: "Mario" },
          reply_to_message: {
            from: { is_bot: false },
            text: "Cartone pizza sporco",
          },
        },
      },
      "ecoturni_bot"
    );
    expect(withQuestion?.type).toBe("message");
    if (withQuestion?.type === "message") {
      expect(withQuestion.text).toBe("dove lo butto?");
      expect(withQuestion.replyToText).toBe("Cartone pizza sporco");
    }

    const replyToBotBare = parseTelegramUpdate(
      {
        update_id: 911,
        message: {
          message_id: 64,
          date: 1766670720,
          text: "@ecoturni_bot",
          chat: { id: -100123456, type: "supergroup", title: "EcoTurni" },
          from: { id: 42, first_name: "Mario" },
          reply_to_message: {
            from: { is_bot: true },
            text: "Ecco il riepilogo turni",
          },
        },
      },
      "ecoturni_bot"
    );
    expect(replyToBotBare?.type).toBe("message");
    if (replyToBotBare?.type === "message") {
      expect(replyToBotBare.isReplyToBot).toBe(true);
      expect(replyToBotBare.text).toBe("");
      expect(replyToBotBare.replyToText).toBe("Ecco il riepilogo turni");
    }
  });
});

function makeGroup(overrides: Partial<CondoGroup> = {}): CondoGroup {
  return {
    id: "g-1",
    channel: "telegram",
    externalChatId: "-1001",
    name: "EcoTurni",
    publicToken: "tok123",
    municipality: "Verona (AMIA)",
    timezone: "Europe/Rome",
    reminderTime: "09:00",
    onboardingState: "active",
    pendingScheduleJson: null,
    pendingActionJson: null,
    wasteRulesText: null,
    wasteRulesSummary: null,
    lastReminderDate: null,
    ...overrides,
  };
}

describe("Public Web Calendar Rendering", () => {
  it("deduplicates title when group name is EcoTurni and keeps custom names prefixed", () => {
    const defaultHtml = renderCalendarHtml({
      group: makeGroup({ name: "EcoTurni", municipality: "Verona (AMIA)" }),
      households: [],
      shifts: [],
      icsUrl: "https://example.com/c/tok123.ics",
    });
    expect(defaultHtml).not.toContain("EcoTurni — EcoTurni");
    expect(defaultHtml).toContain("<h1>EcoTurni</h1>");
    expect(defaultHtml).toContain("<title>EcoTurni — Verona (AMIA)</title>");
    expect(defaultHtml).toContain('<meta name="color-scheme" content="light dark" />');

    const customHtml = renderCalendarHtml({
      group: makeGroup({ name: "Condominio Aurora" }),
      households: [],
      shifts: [],
      icsUrl: "https://example.com/c/tok123.ics",
    });
    expect(customHtml).toContain("<h1>Condominio Aurora</h1>");
    expect(customHtml).toContain("<title>EcoTurni — Condominio Aurora</title>");
  });

  it("renders next-shift highlight, Italian weekdays, monthly groups, bin classes, and household chips", () => {
    const households: Household[] = [
      { id: "h-1", groupId: "g-1", label: "Rossi", participates: true, rotationOrder: 1, notifyAllMembers: false },
      { id: "h-2", groupId: "g-1", label: "Bianchi", participates: true, rotationOrder: 2, notifyAllMembers: false },
      { id: "h-3", groupId: "g-1", label: "Escluso", participates: false, rotationOrder: 3, notifyAllMembers: false },
    ];
    const shifts: ShiftWithHousehold[] = [
      {
        id: "s-1",
        groupId: "g-1",
        shiftDate: "2026-12-28",
        binName: "plastica",
        householdId: "h-1",
        householdLabel: "Rossi",
        status: "scheduled",
        note: "Esposizione serale",
      },
      {
        id: "s-2",
        groupId: "g-1",
        shiftDate: "2026-12-29",
        binName: "carta",
        householdId: "h-2",
        householdLabel: "Bianchi",
        status: "completed",
        note: null,
      },
      {
        id: "s-3",
        groupId: "g-1",
        shiftDate: "2027-01-04",
        binName: "umido",
        householdId: "h-1",
        householdLabel: "Rossi",
        status: "scheduled",
        note: null,
      },
    ];

    const html = renderCalendarHtml({
      group: makeGroup(),
      households,
      shifts,
      icsUrl: "https://example.com/c/tok123.ics",
    });

    expect(html).toContain("Prossima esposizione");
    expect(html).toContain('<time class="next-date" datetime="2026-12-28">Lunedì 28 Dicembre 2026</time>');
    expect(html).toContain('<span class="wd">Lun</span> <span class="dt">28/12/2026</span>');
    expect(html).toContain("Dicembre 2026");
    expect(html).toContain("Gennaio 2027");
    expect(html).toContain("2 turni");
    expect(html).toContain("1 turno");
    expect(html).toContain("bin-plastic");
    expect(html).toContain("bin-paper");
    expect(html).toContain("bin-organic");
    expect(html).toContain("Plastica");
    expect(html).toContain("Nuclei in rotazione (2)");
    expect(html).not.toContain(">Escluso<");
    const scripts = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) ?? [];
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toBe(`<script>${CALENDAR_PRINT_SCRIPT}</script>`);
    expect(CALENDAR_PRINT_SCRIPT_CSP_HASH).toMatch(/^'sha256-[A-Za-z0-9+/=]+'$/);
    expect(html).not.toContain('onclick="window.print()"');
  });

  it("parses structured waste rules into non-exclusive details accordions without headings in summary", () => {
    const html = renderCalendarHtml({
      group: makeGroup({
        wasteRulesText: [
          "Regolamento AMIA Verona 2025:",
          "- CARTA E CARTONE (azzurro): giornali, riviste, Tetra Pak. NO: scontrini termici, carta forno.",
          "- MULTI PLASTICA E METALLI (arancione): bottiglie e lattine. NO: posate in plastica.",
          "- RACCOLTE DEDICATE AMIA VERONA: Farmaci scaduti e RAEE all'Ecocentro.",
        ].join("\n"),
      }),
      households: [],
      shifts: [],
      icsUrl: "https://example.com/c/tok123.ics",
    });

    expect(html).toContain('<details class="rule-item">');
    expect(html).not.toMatch(/<details[^>]+name=/);
    expect(html).not.toMatch(/<summary>[\s\S]*?<h[1-6]/);
    expect(html).toContain("Carta e cartone (azzurro)");
    expect(html).toContain("Raccolte dedicate AMIA Verona");
    expect(html).toContain("<strong>Cosa conferire:</strong>");
    expect(html).toContain("<strong>Non conferire:</strong>");
    expect(html).toContain("bin-paper");
    expect(html).toContain("bin-plastic");
  });

  it("handles plain-text fallback rules, omits section when empty, and escapes malicious HTML everywhere", () => {
    const emptyHtml = renderCalendarHtml({
      group: makeGroup({ wasteRulesText: null, wasteRulesSummary: null }),
      households: [],
      shifts: [],
      icsUrl: "https://example.com/c/tok123.ics",
    });
    expect(emptyHtml).not.toContain('id="rules-heading"');

    const fallbackHtml = renderCalendarHtml({
      group: makeGroup({
        name: "Condo <b>X</b>",
        wasteRulesText: "Regola semplice <script>alert(1)</script>",
      }),
      households: [
        { id: "h-1", groupId: "g-1", label: "<img src=x>", participates: true, rotationOrder: 1, notifyAllMembers: false },
      ],
      shifts: [
        {
          id: "s-1",
          groupId: "g-1",
          shiftDate: "2026-12-28",
          binName: "<svg/onload=alert(1)>",
          householdId: "h-1",
          householdLabel: "<img src=x>",
          status: "scheduled",
          note: "<script>bad()</script>",
        },
      ],
      icsUrl: "https://example.com/c/tok123.ics",
    });

    expect(fallbackHtml).toContain("Consulta il regolamento");
    expect(fallbackHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(fallbackHtml).toContain("&lt;script&gt;bad()&lt;/script&gt;");
    expect(fallbackHtml).toContain("&lt;img src=x&gt;");
    expect(fallbackHtml).toContain("&lt;svg/onload=alert(1)&gt;");
    const fallbackScripts = fallbackHtml.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) ?? [];
    expect(fallbackScripts).toHaveLength(1);
    expect(fallbackScripts[0]).toBe(`<script>${CALENDAR_PRINT_SCRIPT}</script>`);
    expect(fallbackHtml).not.toContain("<img src=x>");
  });
});

describe("Signed Group-Only Calendar Access & Privacy Headers", () => {
  it("blocks unsigned, expired, and cross-group forged calendar links while allowing valid signed web and .ics URLs", async () => {
    const { env, waitPromises } = createTestEnv();
    const repo = new CondoRepository((env as unknown as { DB: D1Database }).DB);
    const { group: groupA } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100111",
      name: "Scala A",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    const { group: groupB } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100222",
      name: "Scala B",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });

    const signingSecret = await deriveDomainSecret("test-hmac-secret", "calendar-signing"); // domain-separated fallback in createTestEnv

    // Unsigned HTML -> 403 + strict privacy headers
    const unsignedWeb = await worker.fetch(
      new Request(`https://ecoturni.example.com/c/${groupA.publicToken}`),
      env,
      makeCtx(waitPromises)
    );
    expect(unsignedWeb.status).toBe(403);
    expect(unsignedWeb.headers.get("Cache-Control")).toBe("private, no-store");
    expect(unsignedWeb.headers.get("X-Robots-Tag")).toContain("noindex");
    expect(unsignedWeb.headers.get("X-Frame-Options")).toBe("DENY");

    // Unsigned .ics -> 403
    const unsignedIcs = await worker.fetch(
      new Request(`https://ecoturni.example.com/c/${groupA.publicToken}.ics`),
      env,
      makeCtx(waitPromises)
    );
    expect(unsignedIcs.status).toBe(403);

    // Expired link -> 403 with Italian expiry message
    const expiredUrls = await buildSignedCalendarUrls({
      baseUrl: "https://ecoturni.example.com",
      group: groupA,
      signingSecret,
      nowMs: Date.now() - 10 * 24 * 60 * 60 * 1000,
      ttlSeconds: 60,
    });
    const expiredRes = await worker.fetch(new Request(expiredUrls.webUrl), env, makeCtx(waitPromises));
    expect(expiredRes.status).toBe(403);
    expect(await expiredRes.text()).toContain("scaduto");

    // Cross-group forged signature (groupA signature on groupB token) -> 403
    const validUrlsA = await buildSignedCalendarUrls({
      baseUrl: "https://ecoturni.example.com",
      group: groupA,
      signingSecret,
    });
    const parsedA = new URL(validUrlsA.webUrl);
    const forgedUrlB = `https://ecoturni.example.com/c/${groupB.publicToken}?exp=${parsedA.searchParams.get("exp")}&sig=${parsedA.searchParams.get("sig")}`;
    const forgedRes = await worker.fetch(new Request(forgedUrlB), env, makeCtx(waitPromises));
    expect(forgedRes.status).toBe(403);

    // Valid signed web -> 200 with noindex, strict headers, and signed .ics link embedded
    const okWeb = await worker.fetch(new Request(validUrlsA.webUrl), env, makeCtx(waitPromises));
    expect(okWeb.status).toBe(200);
    expect(okWeb.headers.get("Cache-Control")).toBe("private, no-store");
    expect(okWeb.headers.get("X-Robots-Tag")).toContain("noindex");
    expect(okWeb.headers.get("X-Frame-Options")).toBe("DENY");
    const html = await okWeb.text();
    expect(html).toContain('<meta name="robots" content="noindex, nofollow" />');
    expect(html).toContain(`${groupA.publicToken}.ics?sig=`);

    // Valid signed .ics -> 200
    const okIcs = await worker.fetch(new Request(validUrlsA.icsUrl), env, makeCtx(waitPromises));
    expect(okIcs.status).toBe(200);
    expect(okIcs.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await okIcs.text()).toContain("BEGIN:VCALENDAR");
  });
});

describe("Separate Anonymous Analytics Dashboard & API", () => {
  it("enforces token auth (503 unconfigured, 401 invalid, 302 cookie redirect from ?token=) and renders zero-PII dashboard", async () => {
    const { env, waitPromises } = createTestEnv();

    // 503 when ANALYTICS_DASHBOARD_TOKEN is not configured
    const unconfigured = await worker.fetch(
      new Request("https://ecoturni.example.com/admin/analytics"),
      env,
      makeCtx(waitPromises)
    );
    expect(unconfigured.status).toBe(503);

    const authedEnv = {
      ...env,
      ANALYTICS_DASHBOARD_TOKEN: "super-secret-analytics-token",
    } as unknown as Env;

    // Seed anonymous telemetry
    const analytics = new AnalyticsService(
      (authedEnv as unknown as { DB: D1Database }).DB,
      "super-secret-analytics-token"
    );
    await analytics.record({
      eventType: "command",
      channel: "telegram",
      chatScope: "group",
      rawUserId: "999888777",
      rawGroupId: "grp-secret-1",
      action: "cmd_oggi",
      status: "ok",
      latencyMs: 42,
    });

    // 401 without token or with wrong token
    const missingAuth = await worker.fetch(
      new Request("https://ecoturni.example.com/admin/analytics"),
      authedEnv,
      makeCtx(waitPromises)
    );
    expect(missingAuth.status).toBe(401);

    const wrongApiAuth = await worker.fetch(
      new Request("https://ecoturni.example.com/api/analytics", {
        headers: { Authorization: "Bearer wrong" },
      }),
      authedEnv,
      makeCtx(waitPromises)
    );
    expect(wrongApiAuth.status).toBe(401);

    // Query-string ?token= is strictly rejected (prevents URL/Referer/log leakage)
    const queryRejected = await worker.fetch(
      new Request("https://ecoturni.example.com/admin/analytics?token=super-secret-analytics-token&hours=24"),
      authedEnv,
      makeCtx(waitPromises)
    );
    expect(queryRejected.status).toBe(401);

    // 200 HTML using X-Analytics-Token header
    const dashRes = await worker.fetch(
      new Request("https://ecoturni.example.com/admin/analytics?hours=24", {
        headers: { "X-Analytics-Token": "super-secret-analytics-token" },
      }),
      authedEnv,
      makeCtx(waitPromises)
    );
    expect(dashRes.status).toBe(200);
    expect(dashRes.headers.get("Cache-Control")).toBe("private, no-store");
    expect(dashRes.headers.get("X-Robots-Tag")).toContain("noindex");
    const html = await dashRes.text();
    expect(html).toContain("Dashboard Analytics &amp; Debug (Anonima)");
    expect(html).toContain('<meta name="color-scheme" content="light dark" />');
    expect(html).toContain('role="region"');
    expect(html).toContain("cmd_oggi");
    expect(html).not.toContain("999888777");
    expect(html).not.toContain("grp-secret-1");
    expect(html).not.toContain("<script>");

    // 200 JSON API via Bearer token
    const apiRes = await worker.fetch(
      new Request("https://ecoturni.example.com/api/analytics?hours=24", {
        headers: { Authorization: "Bearer super-secret-analytics-token" },
      }),
      authedEnv,
      makeCtx(waitPromises)
    );
    expect(apiRes.status).toBe(200);
    expect(apiRes.headers.get("Cache-Control")).toBe("private, no-store");
    const json = (await apiRes.json()) as {
      totals: { totalEvents: number; uniqueUsers: number; uniqueGroups: number };
      recentEvents: Array<{ anonUserId: string; anonGroupId: string }>;
    };
    expect(json.totals.totalEvents).toBe(1);
    expect(json.totals.uniqueUsers).toBe(1);
    expect(json.totals.uniqueGroups).toBe(1);
    expect(json.recentEvents[0]?.anonUserId).toMatch(/^u_[0-9a-f]{16}$/);
    expect(json.recentEvents[0]?.anonGroupId).toMatch(/^g_[0-9a-f]{16}$/);
  });

  it("persists sanitized metadata and permanent monthly rollups that survive raw event pruning, and serves zero-PII annual API & CSV/JSON exports", async () => {
    const { env, waitPromises } = createTestEnv();
    const authedEnv = {
      ...env,
      ANALYTICS_DASHBOARD_TOKEN: "annual-secret-token",
    } as unknown as Env;
    const db = (authedEnv as unknown as { DB: D1Database }).DB;
    const repo = new CondoRepository(db);
    const analytics = new AnalyticsService(db, "annual-secret-token");

    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-100999",
      name: "Condominio Privato Alpha",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    const hh1 = await repo.createHousehold({
      groupId: group.id,
      label: "Famiglia Segreta Rossi",
      participates: true,
      rotationOrder: 0,
    });
    const hh2 = await repo.createHousehold({
      groupId: group.id,
      label: "Famiglia Segreta Verdi",
      participates: true,
      rotationOrder: 1,
    });
    const testYear = new Date().getUTCFullYear();
    await repo.replaceFutureShifts(group.id, `${testYear}-01-01`, [
      { groupId: group.id, shiftDate: `${testYear}-02-02`, binName: "plastica", householdId: hh1.id, status: "completed", note: null },
      { groupId: group.id, shiftDate: `${testYear}-02-09`, binName: "Plastica", householdId: hh1.id, status: "scheduled", note: null },
      { groupId: group.id, shiftDate: `${testYear}-03-02`, binName: "carta", householdId: hh2.id, status: "completed", note: null },
    ]);
    const swap = await repo.createShiftSwap({
      groupId: group.id,
      requesterHouseholdId: hh1.id,
      targetHouseholdId: hh2.id,
      requesterWeekStart: `${testYear}-02-02`,
      targetWeekStart: `${testYear}-03-02`,
    });
    await repo.applySwap(swap);

    await analytics.record({
      eventType: "natural_language",
      channel: "telegram",
      chatScope: "dm",
      rawUserId: "555111222",
      rawGroupId: group.id,
      action: "future_feature_x",
      status: "ok",
      latencyMs: 120,
      metadata: {
        "Feature-Flag!": "Beta Mode",
        score: 9.126,
        enabled: true,
      },
    });
    await analytics.record({
      eventType: "natural_language",
      channel: "telegram",
      chatScope: "dm",
      rawUserId: "555111222",
      action: "waste_question",
      status: "ok",
      latencyMs: 80,
    });
    await analytics.recordAnnualRecapSnapshot({
      channel: "telegram",
      rawUserId: "555111222",
      year: testYear,
      schemaVersion: 2,
      deliveryStatus: "sent",
      metrics: {
        totalShifts: 2,
        completedShifts: 1,
        ecoTitle: "Eco-Cittadino Attivo",
        displayName: "Mario Rossi",
        groupName: "Condominio Privato Alpha",
      },
    });
    await repo.markYearEndRecapStatus({
      channel: "telegram",
      externalUserId: "555111222",
      year: testYear,
      status: "sent",
    });

    // Check raw event metadata sanitization
    const dashBeforePrune = await analytics.getDashboardData({ hours: 8760, action: "future_feature_x" });
    expect(dashBeforePrune.recentEvents).toHaveLength(1);
    expect(dashBeforePrune.recentEvents[0]?.metadata).toEqual({
      feature_flag: "beta_mode",
      score: 9.13,
      enabled: true,
    });

    // Simulate aging & pruning ALL raw analytics_events
    await db
      .prepare("UPDATE analytics_events SET created_at = datetime('now', '-500 days')")
      .run();
    const pruned = await analytics.pruneOldEvents(400);
    expect(pruned).toBe(2);

    // Permanent monthly rollups preserve annual counts even after raw pruning
    const countsAfterPrune = await analytics.getUserYearInteractionCounts({
      channel: "telegram",
      rawUserId: "555111222",
      year: testYear,
    });
    expect(countsAfterPrune).toEqual({ totalInteractions: 2, wasteQuestions: 1 });

    // Unauthorized access to new endpoints returns 401
    expect(
      (await worker.fetch(new Request(`https://ecoturni.example.com/api/analytics/annual?year=${testYear}`), authedEnv, makeCtx(waitPromises))).status
    ).toBe(401);
    expect(
      (await worker.fetch(new Request(`https://ecoturni.example.com/api/analytics/export?year=${testYear}&format=csv`), authedEnv, makeCtx(waitPromises))).status
    ).toBe(401);

    // Authorized annual report API includes rollups, future features, domain metrics, and snapshots with zero PII
    const annualRes = await worker.fetch(
      new Request(`https://ecoturni.example.com/api/analytics/annual?year=${testYear}`, {
        headers: { Authorization: "Bearer annual-secret-token" },
      }),
      authedEnv,
      makeCtx(waitPromises)
    );
    expect(annualRes.status).toBe(200);
    const annualText = await annualRes.text();
    expect(annualText).not.toContain("555111222");
    expect(annualText).not.toContain("Condominio Privato Alpha");
    expect(annualText).not.toContain("Famiglia Segreta Rossi");
    expect(annualText).not.toContain("Mario Rossi");
    const annualJson = JSON.parse(annualText) as {
      year: number;
      monthlyTrend: Array<{ yearMonth: string; totalShifts: number; completedShifts: number }>;
      featureBreakdown: Array<{ action: string; count: number }>;
      domainMetrics: {
        activeGroups: number;
        activeHouseholds: number;
        totalShifts: number;
        completedShifts: number;
        completionRatePct: number;
        swapsAccepted: number;
        topBins: Array<{ binName: string; count: number }>;
      };
      recapDelivery: { sent: number; snapshotsCount: number; schemaVersions: number[] };
    };
    expect(annualJson.year).toBe(testYear);
    expect(annualJson.monthlyTrend).toHaveLength(12);
    expect(annualJson.monthlyTrend[1]?.totalShifts).toBe(2);
    expect(annualJson.featureBreakdown.some((f) => f.action === "future_feature_x")).toBe(true);
    expect(annualJson.domainMetrics.activeGroups).toBe(1);
    expect(annualJson.domainMetrics.activeHouseholds).toBe(2);
    expect(annualJson.domainMetrics.totalShifts).toBe(3);
    expect(annualJson.domainMetrics.completedShifts).toBe(2);
    expect(annualJson.domainMetrics.completionRatePct).toBe(67);
    expect(annualJson.domainMetrics.swapsAccepted).toBe(1);
    expect(annualJson.domainMetrics.topBins[0]).toEqual({
      binName: "Plastica/Metalli",
      count: 2,
    });
    expect(annualJson.recapDelivery.sent).toBe(1);
    expect(annualJson.recapDelivery.snapshotsCount).toBe(1);
    expect(annualJson.recapDelivery.schemaVersions).toEqual([2]);

    // CSV exports for rollups and snapshots
    const rollupsCsvRes = await worker.fetch(
      new Request(`https://ecoturni.example.com/api/analytics/export?year=${testYear}&dataset=rollups&format=csv`, {
        headers: { Authorization: "Bearer annual-secret-token" },
      }),
      authedEnv,
      makeCtx(waitPromises)
    );
    expect(rollupsCsvRes.status).toBe(200);
    expect(rollupsCsvRes.headers.get("Content-Type")).toContain("text/csv");
    expect(rollupsCsvRes.headers.get("Content-Disposition")).toContain(`ecoturni-analytics-${testYear}-rollups.csv`);
    const rollupsCsv = await rollupsCsvRes.text();
    expect(rollupsCsv).toContain("year_month,event_type,action,channel");
    expect(rollupsCsv).toContain("future_feature_x");
    expect(rollupsCsv).not.toContain("555111222");

    const snapshotsCsvRes = await worker.fetch(
      new Request(`https://ecoturni.example.com/api/analytics/export?year=${testYear}&dataset=snapshots&format=csv`, {
        headers: { Authorization: "Bearer annual-secret-token" },
      }),
      authedEnv,
      makeCtx(waitPromises)
    );
    expect(snapshotsCsvRes.status).toBe(200);
    const snapshotsCsv = await snapshotsCsvRes.text();
    expect(snapshotsCsv).toContain("recap_year,anon_user_id,channel,schema_version,delivery_status");
    expect(snapshotsCsv).toContain("Eco-Cittadino Attivo");
    expect(snapshotsCsv).not.toContain("Mario Rossi");
    expect(snapshotsCsv).not.toContain("Condominio Privato Alpha");

    // Full JSON export
    const allJsonRes = await worker.fetch(
      new Request(`https://ecoturni.example.com/api/analytics/export?year=${testYear}&dataset=all&format=json`, {
        headers: { Authorization: "Bearer annual-secret-token" },
      }),
      authedEnv,
      makeCtx(waitPromises)
    );
    expect(allJsonRes.status).toBe(200);
    const allJson = (await allJsonRes.json()) as {
      rollups: unknown[];
      snapshots: unknown[];
      summary: { year: number };
    };
    expect(allJson.summary.year).toBe(testYear);
    expect(allJson.rollups.length).toBeGreaterThanOrEqual(2);
    expect(allJson.snapshots).toHaveLength(1);

    // Dashboard HTML renders annual section & export links with zero <script>
    const htmlRes = await worker.fetch(
      new Request(`https://ecoturni.example.com/admin/analytics?year=${testYear}`, {
        headers: { Authorization: "Bearer annual-secret-token" },
      }),
      authedEnv,
      makeCtx(waitPromises)
    );
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain(`Analisi Annuale, Riepiloghi &amp; Feature (${testYear})`);
    expect(html).toContain("Export Rollup CSV");
    expect(html).toContain("Export Snapshot CSV");
    expect(html).toContain("Export Completo JSON");
    expect(html).toContain("future_feature_x");
    expect(html).toContain("schema v2");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("Condominio Privato Alpha");
  });
});

describe("TelegramAdapter reply_to_message_id and inline mentions", () => {
  it("passes reply_to_message_id on first chunk and preserves tg://user?id= mentions", async () => {
    const sentPayloads: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      sentPayloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { TelegramAdapter } = await import("../src/adapters/telegram.js");
      const adapter = new TelegramAdapter("dummy-bot-token");
      await adapter.sendMessage({
        chatId: "-100999",
        text: "👉 [Marco Rossi](tg://user?id=12345), tocca a te!",
        replyToEventId: "77",
      });
      expect(sentPayloads).toHaveLength(1);
      expect(sentPayloads[0]?.reply_to_message_id).toBe(77);
      expect(sentPayloads[0]?.allow_sending_without_reply).toBe(true);
      expect(String(sentPayloads[0]?.text)).toContain("[Marco Rossi](tg://user?id=12345)");
      expect(sentPayloads[0]?.link_preview_options).toBeUndefined();

      await adapter.sendDirectMessage(
        "12345",
        "Apri https://ecoturni.example.com/admin/login?m=abcdef"
      );
      expect(sentPayloads).toHaveLength(2);
      expect(sentPayloads[1]?.link_preview_options).toEqual({ is_disabled: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("Passwordless Admin Magic Link Auth (Telegram & WhatsApp)", () => {
  it("issues one-time magic links in DM for Telegram username/ID and WhatsApp number, blocks unauthorized & group requests, redeems once without static token, and supports logout", async () => {
    const { env, waitPromises } = createTestEnv();
    const magicEnv = {
      ...env,
      PUBLIC_BASE_URL: "https://ecoturni.example.com",
      TELEGRAM_BOT_TOKEN: "dummy-tg-token",
      TELEGRAM_WEBHOOK_SECRET: "tg-webhook-secret",
      ADMIN_TELEGRAM_USERNAMES: "@Admin_User_Test",
      ADMIN_WHATSAPP_NUMBERS: "+39 000 123 4567",
      ADMIN_SESSION_SECRET: "session-signing-secret-xyz",
    } as unknown as Env;

    const { BotOrchestrator } = await import("../src/services/orchestrator.js");
    const { AdminAuthService, parseAdminAllowlist } = await import(
      "../src/services/adminAuth.js"
    );
    const { FreeLLMRouter } = await import("../src/llm/router.js");

    const db = (magicEnv as unknown as { DB: D1Database }).DB;
    const repo = new CondoRepository(db);
    const analytics = new AnalyticsService(db, "magic-test-salt");
    const adminAuth = new AdminAuthService(db, {
      publicBaseUrl: "https://ecoturni.example.com",
      sessionSecret: "session-signing-secret-xyz",
      analyticsSalt: "magic-test-salt",
      allowlist: parseAdminAllowlist({
        ADMIN_TELEGRAM_USERNAMES: "@Admin_User_Test",
        ADMIN_WHATSAPP_NUMBERS: "+39 000 123 4567",
      }),
    });
    const orch = new BotOrchestrator(
      repo,
      new FreeLLMRouter({}),
      {
        defaultTimezone: "Europe/Rome",
        defaultReminderTime: "09:00",
        publicBaseUrl: "https://ecoturni.example.com",
        censusDmsPerTick: 2,
      },
      analytics,
      adminAuth
    );

    const dms: Array<{ userId: string; text: string }> = [];
    const groupMsgs: Array<{ chatId: string; text: string }> = [];
    const adapter = {
      channel: "telegram" as const,
      async sendMessage(msg: { chatId: string; text: string }) {
        groupMsgs.push({ chatId: msg.chatId, text: msg.text });
        return true;
      },
      async sendDirectMessage(userId: string, text: string) {
        dms.push({ userId, text });
        return true;
      },
      async fetchGroupParticipants() {
        return [];
      },
    };

    const now = new Date();

    // 1. Authorized Telegram username (case-insensitive) gets magic link even with ZERO groups in DB
    await orch.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "1",
        chatId: "777001",
        isGroup: false,
        senderId: "777001",
        senderName: "Admin Synthetic",
        senderHandle: "admin_user_test",
        text: "/admin",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      adapter,
      now
    );
    expect(dms).toHaveLength(1);
    const tgReply = dms[0]!.text;
    expect(tgReply).toContain("https://ecoturni.example.com/admin/login?m=");
    expect(tgReply).toContain("ADMIN_TELEGRAM_USER_IDS");
    expect(tgReply).toContain("777001");
    const tokenMatch = tgReply.match(/\/admin\/login\?m=([0-9a-f]{64})/);
    expect(tokenMatch).not.toBeNull();
    const magicToken = tokenMatch![1]!;

    // 2. Authorized WhatsApp number gets magic link in DM
    await orch.handleEvent(
      {
        type: "message",
        channel: "whatsapp",
        eventId: "2",
        chatId: "390001234567@s.whatsapp.net",
        isGroup: false,
        senderId: "390001234567@s.whatsapp.net",
        senderName: "WA Admin",
        senderHandle: "390001234567",
        text: "/admin",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      { ...adapter, channel: "whatsapp" },
      now
    );
    expect(dms).toHaveLength(2);
    expect(dms[1]!.text).toContain("https://ecoturni.example.com/admin/login?m=");

    // 3. Unauthorized user in DM is rejected
    await orch.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "3",
        chatId: "999999",
        isGroup: false,
        senderId: "999999",
        senderName: "Stranger",
        senderHandle: "random_user",
        text: "/admin",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      adapter,
      now
    );
    expect(dms[2]!.text).toContain("Accesso non autorizzato");

    // 4. /admin inside a group chat never issues a magic link
    await orch.handleEvent(
      {
        type: "message",
        channel: "telegram",
        eventId: "4",
        chatId: "-100888",
        chatName: "Test Group",
        isGroup: true,
        senderId: "777001",
        senderName: "Admin Synthetic",
        senderHandle: "admin_user_test",
        text: "/admin",
        isMentioningBot: false,
        isReplyToBot: false,
        timestampIso: now.toISOString(),
      },
      adapter,
      now
    );
    expect(groupMsgs.at(-1)?.text).toContain("solo in chat privata");
    expect(groupMsgs.at(-1)?.text).not.toContain("/admin/login");

    // 5. Passive GETs (e.g. Telegram link-preview crawler + user browser) show confirmation form and do NOT burn the token
    for (let i = 0; i < 2; i++) {
      const previewGet = await worker.fetch(
        new Request(`https://ecoturni.example.com/admin/login?m=${magicToken}`),
        magicEnv,
        makeCtx(waitPromises)
      );
      expect(previewGet.status).toBe(200);
      expect(previewGet.headers.get("Content-Security-Policy")).toContain("form-action 'self'");
      const confirmHtml = await previewGet.text();
      expect(confirmHtml).toContain('<form method="post" action="/admin/login"');
      expect(confirmHtml).toContain(`name="m" value="${magicToken}"`);
      expect(confirmHtml).not.toContain("<script>");
    }

    // 6. Explicit POST /admin/login redeems the token atomically (NO ANALYTICS_DASHBOARD_TOKEN configured!)
    const loginRes = await worker.fetch(
      new Request("https://ecoturni.example.com/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `m=${magicToken}`,
      }),
      magicEnv,
      makeCtx(waitPromises)
    );
    expect(loginRes.status).toBe(303);
    expect(loginRes.headers.get("Location")).toBe("/admin/analytics");
    const setCookie = loginRes.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toContain("ecoturni_admin_session=v1.");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");
    const sessionCookieHeader = setCookie.split(";")[0]!;

    // 7. Session cookie grants access to dashboard, API, annual API, and CSV export
    for (const path of [
      "/admin/analytics?year=2026",
      "/api/analytics?hours=24",
      "/api/analytics/annual?year=2026",
      "/api/analytics/export?year=2026&dataset=rollups&format=csv",
    ]) {
      const res = await worker.fetch(
        new Request(`https://ecoturni.example.com${path}`, {
          headers: { Cookie: sessionCookieHeader },
        }),
        magicEnv,
        makeCtx(waitPromises)
      );
      expect(res.status, `expected 200 for ${path}`).toBe(200);
    }

    // 8. After redemption, both GET and POST replay return 401
    const replayGet = await worker.fetch(
      new Request(`https://ecoturni.example.com/admin/login?m=${magicToken}`),
      magicEnv,
      makeCtx(waitPromises)
    );
    expect(replayGet.status).toBe(401);

    const replayPost = await worker.fetch(
      new Request("https://ecoturni.example.com/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `m=${magicToken}`,
      }),
      magicEnv,
      makeCtx(waitPromises)
    );
    expect(replayPost.status).toBe(401);

    // 9. Invalid token format returns 401
    const badRes = await worker.fetch(
      new Request("https://ecoturni.example.com/admin/login?m=not-a-valid-token"),
      magicEnv,
      makeCtx(waitPromises)
    );
    expect(badRes.status).toBe(401);

    // 10. POST /admin/logout clears session cookie
    const logoutRes = await worker.fetch(
      new Request("https://ecoturni.example.com/admin/logout", { method: "POST" }),
      magicEnv,
      makeCtx(waitPromises)
    );
    expect(logoutRes.status).toBe(302);
    expect(logoutRes.headers.get("Set-Cookie") ?? "").toContain("Max-Age=0");
    expect(logoutRes.headers.get("Set-Cookie") ?? "").toContain("SameSite=Lax");
  });

  it("protects /admin/whatsapp, sanitizes redirects, proxies HMAC pairing actions, and alerts on bridge_disconnected", async () => {
    const { env, waitPromises } = createTestEnv();
    const { HttpBridgeAdapter } = await import("../src/adapters/bridge.js");
    const { AdminAuthService, parseAdminAllowlist } = await import(
      "../src/services/adminAuth.js"
    );
    const { BotOrchestrator } = await import("../src/services/orchestrator.js");
    const { FreeLLMRouter } = await import("../src/llm/router.js");
    const { isSafeInlineQrSvg } = await import("../src/web/whatsappAdminPage.js");

    expect(isSafeInlineQrSvg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path fill="#111827" d="M1 1h2v1h-2z"/></svg>')).toBe(true);
    expect(isSafeInlineQrSvg('<svg onload="alert(1)"></svg>')).toBe(false);
    expect(isSafeInlineQrSvg('<svg><script>alert(1)</script></svg>')).toBe(false);

    const waSecrets = {
      PUBLIC_BASE_URL: "https://ecoturni.example.com",
      ADMIN_TELEGRAM_USER_IDS: "555001",
      ADMIN_SESSION_SECRET: "session-signing-secret-wa",
      ANALYTICS_SALT: "wa-test-salt",
      WHATSAPP_BRIDGE_URL: "https://bridge.example.test",
      BRIDGE_SHARED_SECRET: "bridge-hmac-secret-test",
      TELEGRAM_BOT_TOKEN: "tg-test-token",
    };
    const waEnv = {
      ...env,
      ...waSecrets,
    } as unknown as Env;

    const bridgeCalls: Array<{ url: string; sig: string | null; body: string }> = [];
    const tgCalls: Array<{ url: string; body: string }> = [];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      if (url.startsWith("https://bridge.example.test/")) {
        const hdrs = new Headers(init?.headers);
        bridgeCalls.push({ url, sig: hdrs.get("X-EcoTurni-Signature"), body: bodyStr });
        if (url.endsWith("/api/pairing/status")) {
          return new Response(
            JSON.stringify({
              status: "awaiting_qr",
              paired: false,
              connected: false,
              qrSvg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path fill="#111827" d="M4 4h2v1h-2z"/></svg>',
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url.endsWith("/api/pairing/code")) {
          return new Response(
            JSON.stringify({ status: "awaiting_code", paired: false, connected: false, pairCode: "AB12-CD34" }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({ status: "idle", paired: false, connected: false }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.startsWith("https://api.telegram.org/")) {
        tgCalls.push({ url, body: bodyStr });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unexpected", { status: 500 });
    });

    try {
      // 1. Unauthenticated /admin/whatsapp returns 401
      const unauth = await worker.fetch(
        new Request("https://ecoturni.example.com/admin/whatsapp"),
        waEnv,
        makeCtx(waitPromises)
      );
      expect(unauth.status).toBe(401);

      // 2. Magic link with next=/admin/whatsapp redirects safely; malicious next falls back to /admin/analytics
      const adminAuth = new AdminAuthService(env.DB, {
        publicBaseUrl: waSecrets.PUBLIC_BASE_URL,
        sessionSecret: waSecrets.ADMIN_SESSION_SECRET,
        analyticsSalt: waSecrets.ANALYTICS_SALT,
        allowlist: parseAdminAllowlist({ ADMIN_TELEGRAM_USER_IDS: waSecrets.ADMIN_TELEGRAM_USER_IDS }),
      });
      const waLink = await adminAuth.issueMagicLink({
        channel: "telegram",
        senderId: "555001",
        redirectPath: "/admin/whatsapp",
      });
      expect(waLink.url).toContain("next=%2Fadmin%2Fwhatsapp");
      const parsedWaUrl = new URL(waLink.url);
      const waToken = parsedWaUrl.searchParams.get("m")!;

      const confirmGet = await worker.fetch(
        new Request(waLink.url),
        waEnv,
        makeCtx(waitPromises)
      );
      expect(confirmGet.status).toBe(200);
      expect(await confirmGet.text()).toContain('name="next" value="/admin/whatsapp"');

      const loginRes = await worker.fetch(
        new Request("https://ecoturni.example.com/admin/login", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: `m=${waToken}&next=%2Fadmin%2Fwhatsapp`,
        }),
        waEnv,
        makeCtx(waitPromises)
      );
      expect(loginRes.status).toBe(303);
      expect(loginRes.headers.get("Location")).toBe("/admin/whatsapp");
      const sessionCookie = (loginRes.headers.get("Set-Cookie") ?? "").split(";")[0]!;

      const evilLink = await adminAuth.issueMagicLink({
        channel: "telegram",
        senderId: "555001",
      });
      const evilToken = new URL(evilLink.url).searchParams.get("m")!;
      const evilRedeem = await worker.fetch(
        new Request("https://ecoturni.example.com/admin/login", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: `m=${evilToken}&next=${encodeURIComponent("https://evil.example/steal")}`,
        }),
        waEnv,
        makeCtx(waitPromises)
      );
      expect(evilRedeem.status).toBe(303);
      expect(evilRedeem.headers.get("Location")).toBe("/admin/analytics");

      // 3. Authenticated GET /admin/whatsapp renders inline QR SVG with strict CSP and zero <script>
      const pageRes = await worker.fetch(
        new Request("https://ecoturni.example.com/admin/whatsapp", {
          headers: { Cookie: sessionCookie },
        }),
        waEnv,
        makeCtx(waitPromises)
      );
      expect(pageRes.status).toBe(200);
      expect(pageRes.headers.get("Cache-Control")).toContain("no-store");
      expect(pageRes.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
      expect(pageRes.headers.get("Content-Security-Policy")).toContain("img-src data:");
      expect(pageRes.headers.get("Content-Security-Policy")).not.toContain("script-src");
      const pageHtml = await pageRes.text();
      expect(pageHtml).toContain('src="data:image/svg+xml;base64,');
      expect(pageHtml).not.toContain("<svg ");
      expect(pageHtml).not.toContain("<script");
      expect(bridgeCalls.at(-1)?.sig).toMatch(/^sha256=[0-9a-f]{64}$/);

      // 4. POST /admin/whatsapp/qr, pair-code, and logout issue HMAC-signed calls and PRG 303 redirects
      const qrPost = await worker.fetch(
        new Request("https://ecoturni.example.com/admin/whatsapp/qr", {
          method: "POST",
          headers: { Cookie: sessionCookie },
        }),
        waEnv,
        makeCtx(waitPromises)
      );
      expect(qrPost.status).toBe(303);
      expect(qrPost.headers.get("Location")).toBe("/admin/whatsapp?notice=qr_ready");

      const badCodePost = await worker.fetch(
        new Request("https://ecoturni.example.com/admin/whatsapp/pair-code", {
          method: "POST",
          headers: { Cookie: sessionCookie, "Content-Type": "application/x-www-form-urlencoded" },
          body: "phone=123",
        }),
        waEnv,
        makeCtx(waitPromises)
      );
      expect(badCodePost.status).toBe(303);
      expect(badCodePost.headers.get("Location")).toBe("/admin/whatsapp?err=invalid_phone");

      const okCodePost = await worker.fetch(
        new Request("https://ecoturni.example.com/admin/whatsapp/pair-code", {
          method: "POST",
          headers: { Cookie: sessionCookie, "Content-Type": "application/x-www-form-urlencoded" },
          body: "phone=%2B390001234567",
        }),
        waEnv,
        makeCtx(waitPromises)
      );
      expect(okCodePost.status).toBe(303);
      expect(okCodePost.headers.get("Location")).toBe("/admin/whatsapp?notice=code_ready");

      const logoutWaPost = await worker.fetch(
        new Request("https://ecoturni.example.com/admin/whatsapp/logout", {
          method: "POST",
          headers: { Cookie: sessionCookie },
        }),
        waEnv,
        makeCtx(waitPromises)
      );
      expect(logoutWaPost.status).toBe(303);
      expect(logoutWaPost.headers.get("Location")).toBe("/admin/whatsapp?notice=logged_out");

      // 5. Signed bridge_disconnected webhook sends Telegram DM alert with /admin/whatsapp magic link
      const discPayload = JSON.stringify({
        type: "bridge_disconnected",
        channel: "whatsapp",
        eventId: "logout-1",
        reason: "logged_out_by_user",
        timestampIso: new Date().toISOString(),
      });
      const discSig = await signHmacSha256(waSecrets.BRIDGE_SHARED_SECRET, discPayload);
      const discRes = await worker.fetch(
        new Request("https://ecoturni.example.com/webhook/bridge/whatsapp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-EcoTurni-Signature": discSig,
          },
          body: discPayload,
        }),
        waEnv,
        makeCtx(waitPromises)
      );
      expect(discRes.status).toBe(202);
      await Promise.all(waitPromises);
      expect(tgCalls.length).toBeGreaterThanOrEqual(1);
      expect(tgCalls.at(-1)?.body).toContain("555001");
      expect(tgCalls.at(-1)?.body).toContain("next=%2Fadmin%2Fwhatsapp");

      // 6. DM /wa and /wa_code enforce admin authorization
      const repo = new CondoRepository(env.DB);
      const analytics = new AnalyticsService(env.DB, waSecrets.ANALYTICS_SALT);
      const bridgeAdapter = new HttpBridgeAdapter({
        channel: "whatsapp",
        bridgeUrl: waSecrets.WHATSAPP_BRIDGE_URL,
        sharedSecret: waSecrets.BRIDGE_SHARED_SECRET,
      });
      const orch = new BotOrchestrator(
        repo,
        new FreeLLMRouter({}),
        {
          defaultTimezone: "Europe/Rome",
          defaultReminderTime: "09:00",
          publicBaseUrl: waSecrets.PUBLIC_BASE_URL,
          censusDmsPerTick: 2,
        },
        analytics,
        adminAuth,
        bridgeAdapter
      );
      const dms: string[] = [];
      const mockAdapter = {
        channel: "telegram" as const,
        async sendMessage() {
          return true;
        },
        async sendDirectMessage(_userId: string, text: string) {
          dms.push(text);
          return true;
        },
        async fetchGroupParticipants() {
          return [];
        },
      };
      const now = new Date();
      await orch.handleEvent(
        {
          type: "message",
          channel: "telegram",
          eventId: "u1",
          chatId: "999000",
          isGroup: false,
          senderId: "999000",
          senderName: "Stranger",
          text: "/wa_code +390001234567",
          isMentioningBot: false,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        mockAdapter,
        now
      );
      expect(dms.at(-1)).toContain("Accesso non autorizzato");

      await orch.handleEvent(
        {
          type: "message",
          channel: "telegram",
          eventId: "a1",
          chatId: "555001",
          isGroup: false,
          senderId: "555001",
          senderName: "Admin",
          text: "/wa",
          isMentioningBot: false,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        mockAdapter,
        now
      );
      expect(dms.at(-1)).toContain("next=%2Fadmin%2Fwhatsapp");

      await orch.handleEvent(
        {
          type: "message",
          channel: "telegram",
          eventId: "a2",
          chatId: "555001",
          isGroup: false,
          senderId: "555001",
          senderName: "Admin",
          text: "/wa_code +390001234567",
          isMentioningBot: false,
          isReplyToBot: false,
          timestampIso: now.toISOString(),
        },
        mockAdapter,
        now
      );
      expect(dms.at(-1)).toContain("AB12-CD34");
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("supports sendTyping, sendMessageReturningId, and editMessage on TelegramAdapter and HttpBridgeAdapter", async () => {
    const { TelegramAdapter } = await import("../src/adapters/telegram.js");
    const { HttpBridgeAdapter } = await import("../src/adapters/bridge.js");

    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ url, body });

      if (url.includes("/sendChatAction")) {
        return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
      }
      if (url.includes("/sendMessage")) {
        if (body.parse_mode === "Markdown" && String(body.text).includes("FORCE_PLAIN")) {
          return new Response("bad markdown", { status: 400 });
        }
        return new Response(
          JSON.stringify({ ok: true, result: { message_id: 777 } }),
          { status: 200 }
        );
      }
      if (url.includes("/editMessageText")) {
        if (body.parse_mode === "Markdown" && String(body.text).includes("FORCE_PLAIN")) {
          return new Response("bad markdown", { status: 400 });
        }
        return new Response(JSON.stringify({ ok: true, result: { message_id: 777 } }), {
          status: 200,
        });
      }
      if (url.endsWith("/api/typing")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/api/send")) {
        return new Response(JSON.stringify({ ok: true, messageId: "WA-MSG-1" }), { status: 200 });
      }
      if (url.endsWith("/api/edit")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    try {
      const tg = new TelegramAdapter("dummy-token");
      await tg.sendTyping("12345");
      expect(calls.some((c) => c.url.endsWith("/sendChatAction") && c.body.action === "typing")).toBe(true);

      const id = await tg.sendMessageReturningId({
        chatId: "12345",
        text: "FORCE_PLAIN *attesa*",
        replyToEventId: "10",
      });
      expect(id).toBe("777");
      const plainSend = calls.filter((c) => c.url.endsWith("/sendMessage")).at(-1);
      expect(plainSend?.body.parse_mode).toBeUndefined();
      expect(plainSend?.body.reply_to_message_id).toBe(10);

      // Non-numeric ID rejected cleanly
      expect(await tg.editMessage("12345", "not-num", "ciao")).toBe(false);

      // Multi-chunk edit edits first chunk and sends remainder
      const longText = `${"a".repeat(3800)}\n\n${"b".repeat(400)}`;
      const edited = await tg.editMessage("12345", "777", longText);
      expect(edited).toBe(true);
      expect(calls.some((c) => c.url.endsWith("/editMessageText") && c.body.message_id === 777)).toBe(true);
      expect(calls.filter((c) => c.url.endsWith("/sendMessage") && String(c.body.text).includes("bbb")).length).toBe(1);

      const bridge = new HttpBridgeAdapter({
        channel: "whatsapp",
        bridgeUrl: "https://bridge.example.com",
        sharedSecret: "secret-123",
      });
      await bridge.sendTyping("393001@s.whatsapp.net");
      const waId = await bridge.sendMessageReturningId({
        chatId: "393001@s.whatsapp.net",
        text: "⏳ Ricevuto",
        replyToEventId: "IN1",
      });
      expect(waId).toBe("WA-MSG-1");
      const waEdited = await bridge.editMessage("393001@s.whatsapp.net", "WA-MSG-1", "✅ Fatto");
      expect(waEdited).toBe(true);

      expect(calls.some((c) => c.url.endsWith("/api/typing"))).toBe(true);
      expect(calls.some((c) => c.url.endsWith("/api/edit") && c.body.messageId === "WA-MSG-1")).toBe(true);
    } finally {
      fetchMock.mockRestore();
    }
  });
});

describe("Dynamic Bot Profile Branding on /c/:token", () => {
  it("renders default EcoTurni branding when bot_profiles is empty and channel profile name when persisted", async () => {
    const { env, waitPromises } = createTestEnv();
    const db = (env as unknown as { DB: D1Database }).DB;
    const repo = new CondoRepository(db);
    const { group } = await repo.findOrCreateGroup({
      channel: "whatsapp",
      externalChatId: "120363000000000499@g.us",
      name: "Condominio Test Brand",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    const signingSecret = await deriveDomainSecret("test-hmac-secret", "calendar-signing");
    const { webUrl } = await buildSignedCalendarUrls({
      baseUrl: "https://ecoturni.example.com",
      group,
      signingSecret,
    });

    const defaultRes = await worker.fetch(new Request(webUrl), env, makeCtx(waitPromises));
    expect(defaultRes.status).toBe(200);
    const defaultHtml = await defaultRes.text();
    expect(defaultHtml).toContain("<title>EcoTurni — Condominio Test Brand</title>");
    expect(defaultHtml).toContain("Generato automaticamente da EcoTurni AI");

    await repo.upsertBotProfileName("whatsapp", "Assistente Scala A");
    const customRes = await worker.fetch(new Request(webUrl), env, makeCtx(waitPromises));
    expect(customRes.status).toBe(200);
    const customHtml = await customRes.text();
    expect(customHtml).toContain("<title>Assistente Scala A — Condominio Test Brand</title>");
    expect(customHtml).toContain(">Assistente Scala A<");
    expect(customHtml).toContain("Generato automaticamente da Assistente Scala A");
  });
});


