import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  deriveDomainSecret,
  signCanonicalBridgePayload,
  signHmacSha256,
  verifyCanonicalBridgePayload,
} from "../src/adapters/crypto.js";
import { CondoRepository } from "../src/db/repository.js";
import worker from "../src/index.js";
import { AdminAuthService } from "../src/services/adminAuth.js";
import {
  AMIA_PRESENTATION_FILENAME,
  AMIA_PRESENTATION_HTML,
  AMIA_PRESENTATION_SCRIPT_CSP_HASH,
  renderAmiaPresentationAdminHtml,
} from "../src/web/amiaPresentationDeck.js";
import { verifyCalendarWebAccess } from "../src/web/calendarAuth.js";
import { buildSignedCalendarUrls } from "../src/web/calendarAuth.js";
import { CALENDAR_PRINT_SCRIPT_CSP_HASH } from "../src/web/calendarPage.js";
import { createTestD1 } from "./helpers/d1.js";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));

function makeCtx(): { ctx: ExecutionContext; pending: Promise<unknown>[] } {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
  return { ctx, pending };
}

function makeEnv(overrides?: Record<string, unknown>): { env: Env; db: D1Database } {
  const { db } = createTestD1();
  const env = {
    DB: db,
    DEFAULT_TIMEZONE: "Europe/Rome",
    DEFAULT_REMINDER_TIME: "09:00",
    PUBLIC_BASE_URL: "https://ecoturni.example.com",
    BRIDGE_SHARED_SECRET: "bridge-secret-123",
    WHATSAPP_BRIDGE_URL: "https://bridge.example.com",
    TELEGRAM_BOT_TOKEN: "123:test-token",
    TELEGRAM_WEBHOOK_SECRET: "tg-secret-456",
    ANALYTICS_DASHBOARD_TOKEN: "dash-token-789",
    ANALYTICS_SALT: "salt-abc",
    ADMIN_TELEGRAM_USER_IDS: "42",
    ADMIN_SESSION_SECRET: "session-secret-xyz",
    CALENDAR_SIGNING_SECRET: "calendar-secret-uvw",
    ...overrides,
  } as unknown as Env;
  return { env, db };
}

describe("Security, Webhooks & Hardening", () => {
  it("verifies HMAC v2 canonical signatures, rejects skew > 300s, and derives distinct domain secrets", async () => {
    const s1 = await deriveDomainSecret("master", "calendar-signing");
    const s2 = await deriveDomainSecret("master", "admin-session");
    expect(s1).not.toBe(s2);
    expect(s1).toMatch(/^[0-9a-f]{64}$/);

    const nowMs = 1767000000_000;
    const ts = Math.floor(nowMs / 1000);
    const body = '{"ok":true}';
    const sig = await signCanonicalBridgePayload("sec", ts, "POST", "/webhook/bridge/whatsapp", body);
    expect(
      await verifyCanonicalBridgePayload({
        secret: "sec",
        timestampHeader: String(ts),
        method: "POST",
        path: "/webhook/bridge/whatsapp",
        rawBody: body,
        signatureHeader: sig,
        nowMs,
      })
    ).toBe(true);

    // Expired timestamp (>300s skew) rejected
    expect(
      await verifyCanonicalBridgePayload({
        secret: "sec",
        timestampHeader: String(ts - 301),
        method: "POST",
        path: "/webhook/bridge/whatsapp",
        rawBody: body,
        signatureHeader: await signCanonicalBridgePayload("sec", ts - 301, "POST", "/webhook/bridge/whatsapp", body),
        nowMs,
      })
    ).toBe(false);

    // Path mismatch rejected
    expect(
      await verifyCanonicalBridgePayload({
        secret: "sec",
        timestampHeader: String(ts),
        method: "POST",
        path: "/webhook/bridge/other",
        rawBody: body,
        signatureHeader: sig,
        nowMs,
      })
    ).toBe(false);
  });

  it("enforces fail-closed calendarAuth when signingSecret is empty", async () => {
    const { db } = createTestD1();
    const repo = new CondoRepository(db);
    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-10050",
      name: "Test",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    const res = await verifyCalendarWebAccess({
      group,
      expParam: String(Math.floor(Date.now() / 1000) + 3600),
      sigParam: "deadbeef",
      signingSecret: "",
    });
    expect(res).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("blocks cross-origin CSRF POSTs, rejects ?token= everywhere, and revokes D1 session on logout", async () => {
    const { env, db } = makeEnv();
    const { ctx } = makeCtx();

    // Cross-origin POST -> 403
    const csrfRes = await worker.fetch(
      new Request("https://ecoturni.example.com/admin/whatsapp/qr", {
        method: "POST",
        headers: {
          Origin: "https://evil.example.net",
          "Sec-Fetch-Site": "cross-site",
        },
      }),
      env,
      ctx
    );
    expect(csrfRes.status).toBe(403);

    // Origin: null without Sec-Fetch-Site: same-origin -> 403
    const nullOriginBlocked = await worker.fetch(
      new Request("https://ecoturni.example.com/admin/whatsapp/qr", {
        method: "POST",
        headers: {
          Origin: "null",
        },
      }),
      env,
      ctx
    );
    expect(nullOriginBlocked.status).toBe(403);

    // ?token= rejected on all admin/analytics endpoints
    for (const path of [
      "/admin/analytics?token=dash-token-789",
      "/admin/whatsapp?token=dash-token-789",
      "/admin/presentation?token=dash-token-789",
      "/admin/presentation/download?token=dash-token-789",
      "/api/analytics?token=dash-token-789",
      "/api/analytics/annual?token=dash-token-789",
      "/api/analytics/export?token=dash-token-789",
    ]) {
      const r = await worker.fetch(new Request(`https://ecoturni.example.com${path}`), env, ctx);
      expect(r.status).toBe(401);
    }

    // Issue magic link -> GET returns Referrer-Policy: same-origin -> POST with Origin: null + Sec-Fetch-Site: same-origin succeeds
    const adminAuth = new AdminAuthService(db, {
      publicBaseUrl: "https://ecoturni.example.com",
      sessionSecret: "session-secret-xyz",
      analyticsSalt: "salt-abc",
      allowlist: { telegramUserIds: ["42"], telegramUsernames: [], whatsappNumbers: [] },
    });
    const link = await adminAuth.issueMagicLink({ channel: "telegram", senderId: "42" });
    const token = new URL(link.url).searchParams.get("m")!;

    const loginPageRes = await worker.fetch(new Request(link.url), env, ctx);
    expect(loginPageRes.status).toBe(200);
    expect(loginPageRes.headers.get("Referrer-Policy")).toBe("same-origin");

    const loginRes = await worker.fetch(
      new Request("https://ecoturni.example.com/admin/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: "null",
          "Sec-Fetch-Site": "same-origin",
        },
        body: new URLSearchParams({ m: token }).toString(),
      }),
      env,
      ctx
    );
    expect(loginRes.status).toBe(303);
    const cookie = loginRes.headers.get("Set-Cookie")!.split(";")[0]!;
    const okRes = await worker.fetch(
      new Request("https://ecoturni.example.com/api/analytics", {
        headers: { Cookie: cookie },
      }),
      env,
      ctx
    );
    expect(okRes.status).toBe(200);

    const logoutRes = await worker.fetch(
      new Request("https://ecoturni.example.com/admin/logout", {
        method: "POST",
        headers: { Cookie: cookie, Origin: "https://ecoturni.example.com" },
      }),
      env,
      ctx
    );
    expect(logoutRes.status).toBe(302);

    const revokedRes = await worker.fetch(
      new Request("https://ecoturni.example.com/api/analytics", {
        headers: { Cookie: cookie },
      }),
      env,
      ctx
    );
    expect(revokedRes.status).toBe(401);
  });

  it("hardens Telegram webhook (fail-closed 503, 413 cap, 400 invalid JSON, duplicate event dedup)", async () => {
    const { env: missingSecretEnv } = makeEnv({ TELEGRAM_WEBHOOK_SECRET: "" });
    const { ctx } = makeCtx();
    const failClosed = await worker.fetch(
      new Request("https://ecoturni.example.com/webhook/telegram", {
        method: "POST",
        body: "{}",
      }),
      missingSecretEnv,
      ctx
    );
    expect(failClosed.status).toBe(503);

    const { env } = makeEnv();
    const tooLarge = await worker.fetch(
      new Request("https://ecoturni.example.com/webhook/telegram", {
        method: "POST",
        headers: {
          "X-Telegram-Bot-Api-Secret-Token": "tg-secret-456",
          "Content-Length": "3000000",
        },
        body: "{}",
      }),
      env,
      ctx
    );
    expect(tooLarge.status).toBe(413);

    const badJson = await worker.fetch(
      new Request("https://ecoturni.example.com/webhook/telegram", {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": "tg-secret-456" },
        body: "{not-json",
      }),
      env,
      ctx
    );
    expect(badJson.status).toBe(400);

    const updatePayload = JSON.stringify({
      update_id: 777001,
      message: {
        message_id: 1,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 99, type: "private" },
        from: { id: 99, is_bot: false, first_name: "Test" },
        text: "/aiuto",
      },
    });
    const first = await worker.fetch(
      new Request("https://ecoturni.example.com/webhook/telegram", {
        method: "POST",
        headers: {
          "X-Telegram-Bot-Api-Secret-Token": "tg-secret-456",
          "Content-Type": "application/json",
        },
        body: updatePayload,
      }),
      env,
      ctx
    );
    expect(first.status).toBe(200);
    expect((await first.json()) as { duplicate?: boolean }).not.toHaveProperty("duplicate");

    const dup = await worker.fetch(
      new Request("https://ecoturni.example.com/webhook/telegram", {
        method: "POST",
        headers: {
          "X-Telegram-Bot-Api-Secret-Token": "tg-secret-456",
          "Content-Type": "application/json",
        },
        body: updatePayload,
      }),
      env,
      ctx
    );
    expect(dup.status).toBe(200);
    expect(await dup.json()).toEqual({ ok: true, duplicate: true });
  });

  it("hardens bridge webhook (allowlist 404, channel mismatch 400, HMAC v2 required flag, dedup)", async () => {
    const { env } = makeEnv({ BRIDGE_REQUIRE_V2_HMAC: "true" });
    const { ctx } = makeCtx();

    const unsupported = await worker.fetch(
      new Request("https://ecoturni.example.com/webhook/bridge/slack", {
        method: "POST",
        body: "{}",
      }),
      env,
      ctx
    );
    expect(unsupported.status).toBe(404);

    const eventBody = JSON.stringify({
      type: "message",
      channel: "whatsapp",
      eventId: "wa-sec-1",
      chatId: "123@s.whatsapp.net",
      isGroup: false,
      senderId: "123@s.whatsapp.net",
      senderName: "Tester",
      text: "/aiuto",
      isMentioningBot: false,
      isReplyToBot: false,
      timestampIso: new Date().toISOString(),
    });

    // V1-only rejected when BRIDGE_REQUIRE_V2_HMAC=true
    const v1Rejected = await worker.fetch(
      new Request("https://ecoturni.example.com/webhook/bridge/whatsapp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-EcoTurni-Signature": await signHmacSha256("bridge-secret-123", eventBody),
        },
        body: eventBody,
      }),
      env,
      ctx
    );
    expect(v1Rejected.status).toBe(401);

    // V2 accepted, second delivery deduplicated
    const ts = Math.floor(Date.now() / 1000);
    const sigV2 = await signCanonicalBridgePayload(
      "bridge-secret-123",
      ts,
      "POST",
      "/webhook/bridge/whatsapp",
      eventBody
    );
    const v2First = await worker.fetch(
      new Request("https://ecoturni.example.com/webhook/bridge/whatsapp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-EcoTurni-Timestamp": String(ts),
          "X-EcoTurni-Signature-V2": sigV2,
        },
        body: eventBody,
      }),
      env,
      ctx
    );
    expect(v2First.status).toBe(202);

    const v2Dup = await worker.fetch(
      new Request("https://ecoturni.example.com/webhook/bridge/whatsapp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-EcoTurni-Timestamp": String(ts),
          "X-EcoTurni-Signature-V2": sigV2,
        },
        body: eventBody,
      }),
      env,
      ctx
    );
    expect(v2Dup.status).toBe(202);
    expect(await v2Dup.json()).toEqual({ ok: true, duplicate: true });
  });

  it("reports D1 readiness in /health and applies exact CSP script hash on /c/:token", async () => {
    const { env, db } = makeEnv();
    const { ctx } = makeCtx();

    const okHealth = await worker.fetch(
      new Request("https://ecoturni.example.com/health"),
      env,
      ctx
    );
    expect(okHealth.status).toBe(200);
    expect(okHealth.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(okHealth.headers.get("Strict-Transport-Security")).toContain("max-age=31536000");
    expect((await okHealth.json()) as { db: boolean }).toMatchObject({ status: "ok", db: true });

    const brokenDbEnv = {
      ...(env as unknown as Record<string, unknown>),
      DB: {
        prepare: () => ({
          first: async () => {
            throw new Error("d1_down");
          },
        }),
      },
    } as unknown as Env;
    const degraded = await worker.fetch(
      new Request("https://ecoturni.example.com/health"),
      brokenDbEnv,
      ctx
    );
    expect(degraded.status).toBe(503);
    expect((await degraded.json()) as { status: string; db: boolean }).toMatchObject({
      status: "degraded",
      db: false,
    });

    const repo = new CondoRepository(db);
    const { group } = await repo.findOrCreateGroup({
      channel: "telegram",
      externalChatId: "-10088",
      name: "CSP Group",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
    });
    const urls = await buildSignedCalendarUrls({
      baseUrl: "https://ecoturni.example.com",
      group,
      signingSecret: "calendar-secret-uvw",
    });
    const calRes = await worker.fetch(new Request(urls.webUrl), env, ctx);
    expect(calRes.status).toBe(200);
    expect(calRes.headers.get("Content-Security-Policy")).toContain(
      `script-src ${CALENDAR_PRINT_SCRIPT_CSP_HASH}`
    );
    expect(calRes.headers.get("Content-Security-Policy")).toContain("base-uri 'none'");
  });

  it("keeps AMIA presentation deck synced offline, enforces auth & CSP hash, supports magic-link redirect, and serves downloadable HTML", async () => {
    // 1. Byte-for-byte sync with docs/amia-presentation-deck.html and zero external URLs
    const diskHtml = readFileSync(
      resolve(TEST_DIR, "../../docs/amia-presentation-deck.html"),
      "utf8"
    );
    expect(AMIA_PRESENTATION_HTML).toBe(diskHtml);
    expect(AMIA_PRESENTATION_HTML).not.toMatch(/https?:\/\//i);

    // 2. Exact CSP script hash against admin viewer variant (exactly 1 inline <script>)
    const adminVariant = renderAmiaPresentationAdminHtml();
    const scripts = [...adminVariant.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
    expect(scripts).toHaveLength(1);
    const computedHash = `'sha256-${createHash("sha256").update(scripts[0]![1]!, "utf8").digest("base64")}'`;
    expect(computedHash).toBe(AMIA_PRESENTATION_SCRIPT_CSP_HASH);

    const { env, db } = makeEnv();
    const { ctx } = makeCtx();

    // 3. Unauthenticated access returns 401 on both inline view and download
    const unauthView = await worker.fetch(
      new Request("https://ecoturni.example.com/admin/presentation"),
      env,
      ctx
    );
    expect(unauthView.status).toBe(401);
    const unauthDownload = await worker.fetch(
      new Request("https://ecoturni.example.com/admin/presentation/download"),
      env,
      ctx
    );
    expect(unauthDownload.status).toBe(401);

    // 4. Magic link with redirectPath: "/admin/presentation" confirms and redirects cleanly
    const adminAuth = new AdminAuthService(db, {
      publicBaseUrl: "https://ecoturni.example.com",
      sessionSecret: "session-secret-xyz",
      analyticsSalt: "salt-abc",
      allowlist: { telegramUserIds: ["42"], telegramUsernames: [], whatsappNumbers: [] },
    });
    const link = await adminAuth.issueMagicLink({
      channel: "telegram",
      senderId: "42",
      redirectPath: "/admin/presentation",
    });
    const token = new URL(link.url).searchParams.get("m")!;

    const confirmGet = await worker.fetch(new Request(link.url), env, ctx);
    expect(confirmGet.status).toBe(200);
    expect(await confirmGet.text()).toContain('name="next" value="/admin/presentation"');

    const loginRes = await worker.fetch(
      new Request("https://ecoturni.example.com/admin/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: "https://ecoturni.example.com",
        },
        body: new URLSearchParams({ m: token, next: "/admin/presentation" }).toString(),
      }),
      env,
      ctx
    );
    expect(loginRes.status).toBe(303);
    expect(loginRes.headers.get("Location")).toBe("/admin/presentation");
    const sessionCookie = loginRes.headers.get("Set-Cookie")!.split(";")[0]!;

    // 5. Both /admin/analytics and /admin/whatsapp expose view and download links
    for (const adminPath of ["/admin/analytics", "/admin/whatsapp"]) {
      const pageRes = await worker.fetch(
        new Request(`https://ecoturni.example.com${adminPath}`, {
          headers: { Cookie: sessionCookie },
        }),
        env,
        ctx
      );
      expect(pageRes.status).toBe(200);
      const html = await pageRes.text();
      expect(html).toContain('href="/admin/presentation"');
      expect(html).toContain('href="/admin/presentation/download"');
    }

    // 6. Authenticated GET /admin/presentation serves admin viewer with strict privacy & CSP headers
    const viewRes = await worker.fetch(
      new Request("https://ecoturni.example.com/admin/presentation", {
        headers: { Cookie: sessionCookie },
      }),
      env,
      ctx
    );
    expect(viewRes.status).toBe(200);
    expect(viewRes.headers.get("Cache-Control")).toBe("private, no-store");
    expect(viewRes.headers.get("X-Robots-Tag")).toContain("noindex");
    expect(viewRes.headers.get("Content-Security-Policy")).toContain(
      `script-src ${AMIA_PRESENTATION_SCRIPT_CSP_HASH}`
    );
    const viewHtml = await viewRes.text();
    expect(viewHtml).toContain('href="/admin/analytics"');
    expect(viewHtml).toContain('href="/admin/presentation/download"');
    expect(viewHtml).toContain('data-slide="10"');
    expect(viewHtml).toContain('<meta name="robots" content="noindex, nofollow" />');

    // 7. Authenticated download routes return the pure standalone offline HTML attachment
    for (const dlPath of ["/admin/presentation/download", "/admin/presentation?download=1"]) {
      const dlRes = await worker.fetch(
        new Request(`https://ecoturni.example.com${dlPath}`, {
          headers: { Cookie: sessionCookie },
        }),
        env,
        ctx
      );
      expect(dlRes.status).toBe(200);
      expect(dlRes.headers.get("Cache-Control")).toBe("private, no-store");
      expect(dlRes.headers.get("Content-Disposition")).toBe(
        `attachment; filename="${AMIA_PRESENTATION_FILENAME}"`
      );
      const dlBody = await dlRes.text();
      expect(dlBody).toBe(AMIA_PRESENTATION_HTML);
      expect(dlBody).not.toContain('href="/admin/analytics"');
    }
  });
});
