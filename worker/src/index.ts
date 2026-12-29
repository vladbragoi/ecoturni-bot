/**
 * Cloudflare Worker Entrypoint (Hono HTTP routes + Cron Trigger scheduler).
 * Strictly uses wrangler-generated Env binding types plus runtime Wrangler secrets.
 */

import { Hono } from "hono";
import { HttpBridgeAdapter } from "./adapters/bridge.js";
import {
  deriveDomainSecret,
  timingSafeStringEqual,
  verifyCanonicalBridgePayload,
  verifyHmacSha256,
} from "./adapters/crypto.js";
import {
  TelegramAdapter,
  extractTelegramMediaRef,
  parseTelegramUpdate,
  type TelegramUpdate,
} from "./adapters/telegram.js";
import { getLocalDateTime } from "./calendar/engine.js";
import { generateIcalFeed } from "./calendar/ical.js";
import { CondoRepository } from "./db/repository.js";
import {
  FreeLLMRouter,
  parseProviderOrder,
  type WorkersAiRunner,
} from "./llm/router.js";
import {
  ADMIN_SESSION_COOKIE_NAME,
  ADMIN_SESSION_TTL_SECONDS,
  AdminAuthService,
  parseAdminAllowlist,
  sanitizeAdminRedirectPath,
} from "./services/adminAuth.js";
import {
  AnalyticsService,
  formatAnnualExportCsv,
  sanitizeErrorCode,
} from "./services/analytics.js";
import { IMPORT_CALENDAR_RE, REGULATION_KEYWORD_RE } from "./services/intentPatterns.js";
import { BotOrchestrator } from "./services/orchestrator.js";
import type { ChannelAdapter, ChannelWebhookEvent } from "./types/channel.js";
import { validateBridgeEvent } from "./types/validators.js";
import {
  renderAdminMagicLoginConfirmHtml,
  renderAnalyticsDashboardHtml,
  renderAnalyticsUnauthorizedHtml,
} from "./web/analyticsDashboard.js";
import {
  buildSignedCalendarUrls,
  renderCalendarAccessDeniedHtml,
  verifyCalendarIcsAccess,
  verifyCalendarWebAccess,
} from "./web/calendarAuth.js";
import {
  CALENDAR_PRINT_SCRIPT_CSP_HASH,
  renderCalendarHtml,
} from "./web/calendarPage.js";
import {
  AMIA_PRESENTATION_FILENAME,
  AMIA_PRESENTATION_HTML,
  AMIA_PRESENTATION_SCRIPT_CSP_HASH,
  renderAmiaPresentationAdminHtml,
} from "./web/amiaPresentationDeck.js";
import { renderWhatsappAdminPageHtml } from "./web/whatsappAdminPage.js";

/** Runtime secrets and optional bindings configured via Wrangler (never stored in plain text for secrets). */
export interface WorkerSecrets {
  GEMINI_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
  LLM_PROVIDER_ORDER?: string;
  BRIDGE_SHARED_SECRET?: string;
  BRIDGE_REQUIRE_V2_HMAC?: string;
  WHATSAPP_BRIDGE_URL?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  TELEGRAM_BOT_USERNAME?: string;
  ANALYTICS_DASHBOARD_TOKEN?: string;
  ANALYTICS_SALT?: string;
  CALENDAR_SIGNING_SECRET?: string;
  ADMIN_TELEGRAM_USER_IDS?: string;
  ADMIN_TELEGRAM_USERNAMES?: string;
  ADMIN_WHATSAPP_NUMBERS?: string;
  ADMIN_SESSION_SECRET?: string;
  AI?: WorkersAiRunner;
  WORKERS_AI_MODEL?: string;
  WORKERS_AI_TEXT_MODEL?: string;
  WORKERS_AI_FALLBACK_MODEL?: string;
}

export type AppEnv = Env & WorkerSecrets;

const DEFAULT_STRICT_CSP =
  "default-src 'none'; base-uri 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'";
const CALENDAR_HTML_CSP = `default-src 'none'; base-uri 'none'; style-src 'unsafe-inline'; script-src ${CALENDAR_PRINT_SCRIPT_CSP_HASH}; img-src data:; form-action 'self'; frame-ancestors 'none'`;
const WHATSAPP_ADMIN_CSP =
  "default-src 'none'; base-uri 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; frame-ancestors 'none'";
const PRESENTATION_HTML_CSP = `default-src 'none'; base-uri 'none'; style-src 'unsafe-inline'; script-src ${AMIA_PRESENTATION_SCRIPT_CSP_HASH}; img-src data:; form-action 'self'; frame-ancestors 'none'`;

const STRICT_PRIVACY_HEADERS: Record<string, string> = {
  "Cache-Control": "private, no-store",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
  "Referrer-Policy": "same-origin",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": DEFAULT_STRICT_CSP,
};

async function resolveCalendarSigningSecret(env: AppEnv): Promise<string> {
  const dedicated = env.CALENDAR_SIGNING_SECRET?.trim();
  if (dedicated) return dedicated;
  const fallback = (env.TELEGRAM_WEBHOOK_SECRET || env.BRIDGE_SHARED_SECRET || "").trim();
  if (!fallback) return "";
  return deriveDomainSecret(fallback, "calendar-signing");
}

async function resolveAnalyticsSalt(env: AppEnv): Promise<string> {
  const dedicated = env.ANALYTICS_SALT?.trim();
  if (dedicated) return dedicated;
  const fallback = (
    env.ANALYTICS_DASHBOARD_TOKEN ||
    env.TELEGRAM_WEBHOOK_SECRET ||
    env.BRIDGE_SHARED_SECRET ||
    ""
  ).trim();
  if (!fallback) return "ecoturni-anon-v1";
  return deriveDomainSecret(fallback, "analytics-salt");
}

async function resolveAdminSessionSecret(env: AppEnv): Promise<string> {
  const dedicated = env.ADMIN_SESSION_SECRET?.trim();
  if (dedicated) return dedicated;
  const fallback = (
    env.CALENDAR_SIGNING_SECRET ||
    env.TELEGRAM_WEBHOOK_SECRET ||
    env.BRIDGE_SHARED_SECRET ||
    env.ANALYTICS_DASHBOARD_TOKEN ||
    ""
  ).trim();
  if (!fallback) return "";
  return deriveDomainSecret(fallback, "admin-session");
}

async function buildAdminAuth(env: AppEnv): Promise<AdminAuthService> {
  const [sessionSecret, analyticsSalt] = await Promise.all([
    resolveAdminSessionSecret(env),
    resolveAnalyticsSalt(env),
  ]);
  return new AdminAuthService(env.DB, {
    publicBaseUrl: env.PUBLIC_BASE_URL || "http://localhost:8787",
    sessionSecret,
    analyticsSalt,
    allowlist: parseAdminAllowlist(env),
  });
}

function readCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

function isSameOriginPost(c: {
  req: {
    url: string;
    header: (name: string) => string | undefined;
  };
  env: AppEnv;
}): boolean {
  const secFetchSite = c.req.header("Sec-Fetch-Site")?.trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return false;
  }
  const originHeader = c.req.header("Origin")?.trim();
  if (!originHeader) {
    return true;
  }
  if (originHeader.toLowerCase() === "null") {
    return secFetchSite === "same-origin";
  }
  let parsedOrigin: string;
  try {
    parsedOrigin = new URL(originHeader).origin;
  } catch {
    return false;
  }
  const reqOrigin = new URL(c.req.url).origin;
  if (parsedOrigin === reqOrigin) return true;
  const publicBase = c.env.PUBLIC_BASE_URL?.trim();
  if (publicBase) {
    try {
      if (parsedOrigin === new URL(publicBase).origin) return true;
    } catch {
      // Ignore invalid PUBLIC_BASE_URL
    }
  }
  return false;
}

async function authenticateAnalyticsRequest(params: {
  env: AppEnv;
  adminAuth: AdminAuthService;
  authHeader?: string;
  tokenHeader?: string;
  cookieHeader?: string;
}): Promise<{ status: 200 } | { status: 401 | 503 }> {
  const expected = params.env.ANALYTICS_DASHBOARD_TOKEN?.trim() ?? "";
  const magicConfigured = params.adminAuth.isConfigured();
  if (!expected && !magicConfigured) {
    return { status: 503 };
  }

  // 1) Passwordless admin session cookie issued via one-time /admin magic link
  const sessionCookie = readCookieValue(params.cookieHeader, ADMIN_SESSION_COOKIE_NAME);
  if (sessionCookie && (await params.adminAuth.verifySessionCookie(sessionCookie))) {
    return { status: 200 };
  }

  // 2) Optional static API token fallback (headers or cookie only — query strings are rejected)
  if (!expected) {
    return { status: 401 };
  }

  let candidate = "";
  if (params.authHeader && /^Bearer\s+/i.test(params.authHeader)) {
    candidate = params.authHeader.replace(/^Bearer\s+/i, "").trim();
  } else if (params.tokenHeader && params.tokenHeader.trim()) {
    candidate = params.tokenHeader.trim();
  } else {
    const cookieVal = readCookieValue(params.cookieHeader, "ecoturni_analytics_token");
    if (cookieVal) {
      candidate = cookieVal;
    }
  }

  if (!candidate) {
    return { status: 401 };
  }

  const ok = await timingSafeStringEqual(candidate, expected);
  return ok ? { status: 200 } : { status: 401 };
}

function applyPrivacyHeaders(headers: Headers, cspOverride?: string): Headers {
  for (const [key, value] of Object.entries(STRICT_PRIVACY_HEADERS)) {
    headers.set(key, value);
  }
  if (cspOverride) {
    headers.set("Content-Security-Policy", cspOverride);
  }
  return headers;
}

async function buildOrchestrator(env: AppEnv): Promise<{
  repo: CondoRepository;
  analytics: AnalyticsService;
  adminAuth: AdminAuthService;
  orchestrator: BotOrchestrator;
}> {
  const [analyticsSalt, calendarSigningSecret, adminAuth] = await Promise.all([
    resolveAnalyticsSalt(env),
    resolveCalendarSigningSecret(env),
    buildAdminAuth(env),
  ]);
  const repo = new CondoRepository(env.DB);
  const analytics = new AnalyticsService(env.DB, analyticsSalt);
  const llm = new FreeLLMRouter({
    geminiApiKey: env.GEMINI_API_KEY,
    geminiModel: env.GEMINI_MODEL,
    workersAi: env.AI,
    workersAiModel: env.WORKERS_AI_MODEL,
    workersAiTextModel: env.WORKERS_AI_TEXT_MODEL,
    workersAiFallbackModel: env.WORKERS_AI_FALLBACK_MODEL,
    openRouterApiKey: env.OPENROUTER_API_KEY,
    openRouterModel: env.OPENROUTER_MODEL,
    providerOrder: parseProviderOrder(env.LLM_PROVIDER_ORDER),
    onTelemetry: (ev) =>
      analytics.record({
        eventType: "llm_call",
        channel: "llm",
        chatScope: "system",
        action: ev.operation,
        status: ev.status,
        llmProvider: ev.provider,
        llmModel: ev.model,
        latencyMs: ev.latencyMs,
        errorCode: ev.errorCode,
      }),
  });
  const whatsappBridge = resolveWhatsappBridge(env);
  const orchestrator = new BotOrchestrator(
    repo,
    llm,
    {
      defaultTimezone: env.DEFAULT_TIMEZONE || "Europe/Rome",
      defaultReminderTime: env.DEFAULT_REMINDER_TIME || "09:00",
      publicBaseUrl: env.PUBLIC_BASE_URL || "http://localhost:8787",
      censusDmsPerTick: Math.max(1, Number.parseInt(env.CENSUS_DMS_PER_TICK || "3", 10) || 3),
      calendarSigningSecret,
    },
    analytics,
    adminAuth,
    whatsappBridge
  );
  return { repo, analytics, adminAuth, orchestrator };
}

function resolveWhatsappBridge(env: AppEnv): HttpBridgeAdapter | null {
  if (!env.WHATSAPP_BRIDGE_URL || !env.BRIDGE_SHARED_SECRET) {
    return null;
  }
  return new HttpBridgeAdapter({
    channel: "whatsapp",
    bridgeUrl: env.WHATSAPP_BRIDGE_URL,
    sharedSecret: env.BRIDGE_SHARED_SECRET,
  });
}

function resolveAdapter(channel: string, env: AppEnv): ChannelAdapter | null {
  if (channel === "telegram") {
    return env.TELEGRAM_BOT_TOKEN ? new TelegramAdapter(env.TELEGRAM_BOT_TOKEN) : null;
  }
  if (channel === "whatsapp") {
    return resolveWhatsappBridge(env);
  }
  return null;
}

const app = new Hono<{ Bindings: AppEnv }>();

app.use("*", async (c, next) => {
  await next();
  if (!c.res.headers.has("X-Content-Type-Options")) {
    c.res.headers.set("X-Content-Type-Options", "nosniff");
  }
  if (!c.res.headers.has("Strict-Transport-Security")) {
    c.res.headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  if (!c.res.headers.has("Permissions-Policy")) {
    c.res.headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  }
});

app.get("/health", async (c) => {
  let dbOk = true;
  try {
    await c.env.DB.prepare("SELECT 1").first();
  } catch {
    dbOk = false;
  }
  return c.json(
    {
      status: dbOk ? "ok" : "degraded",
      service: "ecoturni-bot",
      db: dbOk,
      llmConfigured: Boolean(c.env.GEMINI_API_KEY || c.env.AI || c.env.OPENROUTER_API_KEY),
      llmProviderOrder: parseProviderOrder(c.env.LLM_PROVIDER_ORDER),
      geminiConfigured: Boolean(c.env.GEMINI_API_KEY),
      openRouterConfigured: Boolean(c.env.OPENROUTER_API_KEY),
      workersAi: Boolean(c.env.AI),
      channels: {
        whatsappBridge: Boolean(c.env.WHATSAPP_BRIDGE_URL && c.env.BRIDGE_SHARED_SECRET),
        telegram: Boolean(c.env.TELEGRAM_BOT_TOKEN),
      },
    },
    dbOk ? 200 : 503
  );
});

// Passwordless one-time magic link confirmation screen (read-only so link-preview crawlers cannot burn the token)
app.get("/admin/login", async (c) => {
  const adminAuth = await buildAdminAuth(c.env);
  if (!adminAuth.isConfigured()) {
    return new Response(
      "Accesso amministrativo Magic Link non configurato.",
      {
        status: 503,
        headers: applyPrivacyHeaders(new Headers({ "Content-Type": "text/plain; charset=utf-8" })),
      }
    );
  }

  const token = c.req.query("m")?.trim() ?? "";
  const safeNext = sanitizeAdminRedirectPath(c.req.query("next"));
  const result = await adminAuth.peekMagicLink(token);

  if (!result.ok) {
    return new Response(
      renderAnalyticsUnauthorizedHtml(
        "Link monouso non valido, già utilizzato o scaduto. Scrivi /admin in chat privata al bot per generarne uno nuovo."
      ),
      {
        status: 401,
        headers: applyPrivacyHeaders(new Headers({ "Content-Type": "text/html; charset=utf-8" })),
      }
    );
  }

  return new Response(renderAdminMagicLoginConfirmHtml(token.toLowerCase(), safeNext), {
    status: 200,
    headers: applyPrivacyHeaders(new Headers({ "Content-Type": "text/html; charset=utf-8" })),
  });
});

// Passwordless one-time magic link redemption (only POST consumes the token atomically)
app.post("/admin/login", async (c) => {
  if (!isSameOriginPost(c)) {
    return new Response("Richiesta cross-origin rifiutata.", {
      status: 403,
      headers: applyPrivacyHeaders(new Headers({ "Content-Type": "text/plain; charset=utf-8" })),
    });
  }
  const adminAuth = await buildAdminAuth(c.env);
  if (!adminAuth.isConfigured()) {
    return new Response(
      "Accesso amministrativo Magic Link non configurato.",
      {
        status: 503,
        headers: applyPrivacyHeaders(new Headers({ "Content-Type": "text/plain; charset=utf-8" })),
      }
    );
  }

  const analytics = new AnalyticsService(c.env.DB, await resolveAnalyticsSalt(c.env));
  const rawBody = await c.req.text();
  const formParams = new URLSearchParams(rawBody);
  const bodyToken = formParams.get("m")?.trim() ?? "";
  const token = bodyToken || c.req.query("m")?.trim() || "";
  const safeNext = sanitizeAdminRedirectPath(
    formParams.get("next") ?? c.req.query("next")
  );
  const result = await adminAuth.redeemMagicLink(token);

  if (!result.ok) {
    await analytics.record({
      eventType: "admin_auth",
      channel: "web",
      chatScope: "admin",
      action: "magic_link_invalid",
      status: "blocked",
      errorCode: result.reason,
    });
    return new Response(
      renderAnalyticsUnauthorizedHtml(
        "Link monouso non valido, già utilizzato o scaduto. Scrivi /admin in chat privata al bot per generarne uno nuovo."
      ),
      {
        status: 401,
        headers: applyPrivacyHeaders(new Headers({ "Content-Type": "text/html; charset=utf-8" })),
      }
    );
  }

  await analytics.record({
    eventType: "admin_auth",
    channel: "web",
    chatScope: "admin",
    anonUserId: result.anonAdminId,
    action: "magic_link_redeemed",
    status: "ok",
  });

  const headers = applyPrivacyHeaders(
    new Headers({
      Location: safeNext,
      "Set-Cookie": `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(result.sessionCookieValue)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${ADMIN_SESSION_TTL_SECONDS}`,
    })
  );
  return new Response(null, { status: 303, headers });
});

app.post("/admin/logout", async (c) => {
  if (!isSameOriginPost(c)) {
    return new Response("Richiesta cross-origin rifiutata.", {
      status: 403,
      headers: applyPrivacyHeaders(new Headers({ "Content-Type": "text/plain; charset=utf-8" })),
    });
  }
  const adminAuth = await buildAdminAuth(c.env);
  const sessionCookie = readCookieValue(c.req.header("Cookie"), ADMIN_SESSION_COOKIE_NAME);
  await adminAuth.revokeSessionCookie(sessionCookie);

  const headers = applyPrivacyHeaders(new Headers({ Location: "/admin/analytics" }));
  headers.append(
    "Set-Cookie",
    `${ADMIN_SESSION_COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`
  );
  headers.append(
    "Set-Cookie",
    "ecoturni_analytics_token=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0"
  );
  return new Response(null, { status: 302, headers });
});

app.get("/admin/whatsapp", async (c) => {
  const adminAuth = await buildAdminAuth(c.env);
  const auth = await authenticateAnalyticsRequest({
    env: c.env,
    adminAuth,
    authHeader: c.req.header("Authorization"),
    tokenHeader: c.req.header("X-Analytics-Token"),
    cookieHeader: c.req.header("Cookie"),
  });

  if (auth.status === 503) {
    return new Response(
      "Accesso amministrativo non configurato: imposta ADMIN_TELEGRAM_USER_IDS oppure ANALYTICS_DASHBOARD_TOKEN.",
      {
        status: 503,
        headers: applyPrivacyHeaders(new Headers({ "Content-Type": "text/plain; charset=utf-8" })),
      }
    );
  }
  if (auth.status === 401) {
    return new Response(
      renderAnalyticsUnauthorizedHtml(
        "Accesso richiesto per gestire WhatsApp Bridge. Invia /wa in chat privata al bot (da un account amministratore) per ricevere un link monouso."
      ),
      {
        status: 401,
        headers: applyPrivacyHeaders(
          new Headers({ "Content-Type": "text/html; charset=utf-8" }),
          WHATSAPP_ADMIN_CSP
        ),
      }
    );
  }

  const bridge = resolveWhatsappBridge(c.env);
  let snapshot = null;
  let bridgeError: string | undefined;
  if (bridge) {
    const res = await bridge.getPairingStatus();
    if (res.ok) {
      snapshot = res.data;
    } else {
      bridgeError = "Bridge WhatsApp non raggiungibile o firma non valida.";
    }
  }

  const html = renderWhatsappAdminPageHtml({
    snapshot,
    bridgeConfigured: Boolean(bridge),
    bridgeError,
    notice: c.req.query("notice") ?? undefined,
    errorCode: c.req.query("err") ?? undefined,
  });

  return new Response(html, {
    status: 200,
    headers: applyPrivacyHeaders(
      new Headers({ "Content-Type": "text/html; charset=utf-8" }),
      WHATSAPP_ADMIN_CSP
    ),
  });
});

app.post("/admin/whatsapp/qr", async (c) => {
  if (!isSameOriginPost(c)) {
    return new Response("Richiesta cross-origin rifiutata.", {
      status: 403,
      headers: applyPrivacyHeaders(new Headers({ "Content-Type": "text/plain; charset=utf-8" })),
    });
  }
  const adminAuth = await buildAdminAuth(c.env);
  const auth = await authenticateAnalyticsRequest({
    env: c.env,
    adminAuth,
    authHeader: c.req.header("Authorization"),
    tokenHeader: c.req.header("X-Analytics-Token"),
    cookieHeader: c.req.header("Cookie"),
  });
  if (auth.status !== 200) {
    return new Response(null, { status: auth.status });
  }
  const bridge = resolveWhatsappBridge(c.env);
  if (!bridge) {
    return new Response(null, {
      status: 303,
      headers: applyPrivacyHeaders(
        new Headers({ Location: "/admin/whatsapp?err=bridge_not_configured" })
      ),
    });
  }
  const res = await bridge.startQrPairing();
  const target = res.ok
    ? "/admin/whatsapp?notice=qr_ready"
    : res.error === "bridge_unreachable"
      ? "/admin/whatsapp?err=bridge_unreachable"
      : "/admin/whatsapp?err=pairing_failed";
  return new Response(null, {
    status: 303,
    headers: applyPrivacyHeaders(new Headers({ Location: target })),
  });
});

app.post("/admin/whatsapp/pair-code", async (c) => {
  if (!isSameOriginPost(c)) {
    return new Response("Richiesta cross-origin rifiutata.", {
      status: 403,
      headers: applyPrivacyHeaders(new Headers({ "Content-Type": "text/plain; charset=utf-8" })),
    });
  }
  const adminAuth = await buildAdminAuth(c.env);
  const auth = await authenticateAnalyticsRequest({
    env: c.env,
    adminAuth,
    authHeader: c.req.header("Authorization"),
    tokenHeader: c.req.header("X-Analytics-Token"),
    cookieHeader: c.req.header("Cookie"),
  });
  if (auth.status !== 200) {
    return new Response(null, { status: auth.status });
  }
  const bridge = resolveWhatsappBridge(c.env);
  if (!bridge) {
    return new Response(null, {
      status: 303,
      headers: applyPrivacyHeaders(
        new Headers({ Location: "/admin/whatsapp?err=bridge_not_configured" })
      ),
    });
  }
  const form = new URLSearchParams(await c.req.text());
  const phone = (form.get("phone") ?? "").trim();
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) {
    return new Response(null, {
      status: 303,
      headers: applyPrivacyHeaders(
        new Headers({ Location: "/admin/whatsapp?err=invalid_phone" })
      ),
    });
  }
  const res = await bridge.requestPairingCode(phone);
  const target = res.ok
    ? "/admin/whatsapp?notice=code_ready"
    : res.status === 409
      ? "/admin/whatsapp?err=already_paired"
      : res.status === 400
        ? "/admin/whatsapp?err=invalid_phone"
        : res.error === "bridge_unreachable"
          ? "/admin/whatsapp?err=bridge_unreachable"
          : "/admin/whatsapp?err=pairing_failed";
  return new Response(null, {
    status: 303,
    headers: applyPrivacyHeaders(new Headers({ Location: target })),
  });
});

app.post("/admin/whatsapp/logout", async (c) => {
  if (!isSameOriginPost(c)) {
    return new Response("Richiesta cross-origin rifiutata.", {
      status: 403,
      headers: applyPrivacyHeaders(new Headers({ "Content-Type": "text/plain; charset=utf-8" })),
    });
  }
  const adminAuth = await buildAdminAuth(c.env);
  const auth = await authenticateAnalyticsRequest({
    env: c.env,
    adminAuth,
    authHeader: c.req.header("Authorization"),
    tokenHeader: c.req.header("X-Analytics-Token"),
    cookieHeader: c.req.header("Cookie"),
  });
  if (auth.status !== 200) {
    return new Response(null, { status: auth.status });
  }
  const bridge = resolveWhatsappBridge(c.env);
  if (!bridge) {
    return new Response(null, {
      status: 303,
      headers: applyPrivacyHeaders(
        new Headers({ Location: "/admin/whatsapp?err=bridge_not_configured" })
      ),
    });
  }
  const res = await bridge.logoutPairing();
  const target = res.ok
    ? "/admin/whatsapp?notice=logged_out"
    : "/admin/whatsapp?err=logout_failed";
  return new Response(null, {
    status: 303,
    headers: applyPrivacyHeaders(new Headers({ Location: target })),
  });
});

async function handleAdminPresentation(
  c: {
    env: AppEnv;
    req: {
      header: (name: string) => string | undefined;
      query: (name: string) => string | undefined;
    };
  },
  forceDownload: boolean
): Promise<Response> {
  const adminAuth = await buildAdminAuth(c.env);
  const auth = await authenticateAnalyticsRequest({
    env: c.env,
    adminAuth,
    authHeader: c.req.header("Authorization"),
    tokenHeader: c.req.header("X-Analytics-Token"),
    cookieHeader: c.req.header("Cookie"),
  });

  if (auth.status === 503) {
    return new Response(
      "Accesso amministrativo non configurato: imposta ADMIN_TELEGRAM_USER_IDS oppure ANALYTICS_DASHBOARD_TOKEN.",
      {
        status: 503,
        headers: applyPrivacyHeaders(new Headers({ "Content-Type": "text/plain; charset=utf-8" })),
      }
    );
  }
  if (auth.status === 401) {
    return new Response(
      renderAnalyticsUnauthorizedHtml(
        "Accesso richiesto per aprire la Presentazione AMIA Verona. Scrivi /admin in chat privata al bot (da un account amministratore) per ricevere un link monouso."
      ),
      {
        status: 401,
        headers: applyPrivacyHeaders(new Headers({ "Content-Type": "text/html; charset=utf-8" })),
      }
    );
  }

  const downloadParam = (c.req.query("download") ?? "").trim().toLowerCase();
  const asAttachment = forceDownload || downloadParam === "1" || downloadParam === "true";

  if (asAttachment) {
    return new Response(AMIA_PRESENTATION_HTML, {
      status: 200,
      headers: applyPrivacyHeaders(
        new Headers({
          "Content-Type": "text/html; charset=utf-8",
          "Content-Disposition": `attachment; filename="${AMIA_PRESENTATION_FILENAME}"`,
        }),
        PRESENTATION_HTML_CSP
      ),
    });
  }

  return new Response(renderAmiaPresentationAdminHtml(), {
    status: 200,
    headers: applyPrivacyHeaders(
      new Headers({ "Content-Type": "text/html; charset=utf-8" }),
      PRESENTATION_HTML_CSP
    ),
  });
}

app.get("/admin/presentation", (c) => handleAdminPresentation(c, false));
app.get("/admin/presentation/download", (c) => handleAdminPresentation(c, true));

// Separate authenticated anonymous analytics & debugging dashboard
app.get("/admin/analytics", async (c) => {
  const adminAuth = await buildAdminAuth(c.env);
  const auth = await authenticateAnalyticsRequest({
    env: c.env,
    adminAuth,
    authHeader: c.req.header("Authorization"),
    tokenHeader: c.req.header("X-Analytics-Token"),
    cookieHeader: c.req.header("Cookie"),
  });

  if (auth.status === 503) {
    return new Response(
      "Dashboard analytics non configurata: imposta ADMIN_TELEGRAM_USER_IDS / ADMIN_TELEGRAM_USERNAMES oppure ANALYTICS_DASHBOARD_TOKEN.",
      {
        status: 503,
        headers: applyPrivacyHeaders(new Headers({ "Content-Type": "text/plain; charset=utf-8" })),
      }
    );
  }

  if (auth.status === 401) {
    return new Response(renderAnalyticsUnauthorizedHtml(), {
      status: 401,
      headers: applyPrivacyHeaders(new Headers({ "Content-Type": "text/html; charset=utf-8" })),
    });
  }

  const hoursRaw = Number.parseInt(c.req.query("hours") ?? "168", 10);
  const hours = Number.isFinite(hoursRaw) ? Math.min(8760, Math.max(1, hoursRaw)) : 168;
  const currentYear = new Date().getUTCFullYear();
  const yearRaw = Number.parseInt(c.req.query("year") ?? String(currentYear), 10);
  const year =
    Number.isFinite(yearRaw) && yearRaw >= 2020 && yearRaw <= 2100 ? yearRaw : currentYear;
  const statusFilter = c.req.query("status") || undefined;
  const eventTypeFilter = c.req.query("event_type") || undefined;
  const actionFilter = c.req.query("action") || undefined;
  const anonUserFilter = c.req.query("anon_user_id") || undefined;
  const anonGroupFilter = c.req.query("anon_group_id") || undefined;

  const analytics = new AnalyticsService(c.env.DB, await resolveAnalyticsSalt(c.env));
  const [data, annual] = await Promise.all([
    analytics.getDashboardData({
      hours,
      status: statusFilter,
      eventType: eventTypeFilter,
      action: actionFilter,
      anonUserId: anonUserFilter,
      anonGroupId: anonGroupFilter,
      limit: 50,
    }),
    analytics.getAnnualAnalytics({ year }),
  ]);

  const html = renderAnalyticsDashboardHtml({
    data,
    annual,
    selectedYear: year,
    hours,
    statusFilter,
    eventTypeFilter,
    actionFilter,
    anonUserFilter,
    anonGroupFilter,
  });

  return new Response(html, {
    status: 200,
    headers: applyPrivacyHeaders(new Headers({ "Content-Type": "text/html; charset=utf-8" })),
  });
});

app.get("/api/analytics", async (c) => {
  const adminAuth = await buildAdminAuth(c.env);
  const auth = await authenticateAnalyticsRequest({
    env: c.env,
    adminAuth,
    authHeader: c.req.header("Authorization"),
    tokenHeader: c.req.header("X-Analytics-Token"),
    cookieHeader: c.req.header("Cookie"),
  });

  if (auth.status === 503) {
    return new Response(JSON.stringify({ error: "analytics_not_configured" }), {
      status: 503,
      headers: applyPrivacyHeaders(new Headers({ "Content-Type": "application/json; charset=utf-8" })),
    });
  }
  if (auth.status === 401) {
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401,
      headers: applyPrivacyHeaders(new Headers({ "Content-Type": "application/json; charset=utf-8" })),
    });
  }

  const hoursRaw = Number.parseInt(c.req.query("hours") ?? "168", 10);
  const hours = Number.isFinite(hoursRaw) ? Math.min(8760, Math.max(1, hoursRaw)) : 168;
  const limitRaw = Number.parseInt(c.req.query("limit") ?? "50", 10);
  const limit = Number.isFinite(limitRaw) ? Math.min(100, Math.max(1, limitRaw)) : 50;

  const analytics = new AnalyticsService(c.env.DB, await resolveAnalyticsSalt(c.env));
  const data = await analytics.getDashboardData({
    hours,
    status: c.req.query("status") || undefined,
    eventType: c.req.query("event_type") || undefined,
    action: c.req.query("action") || undefined,
    anonUserId: c.req.query("anon_user_id") || undefined,
    anonGroupId: c.req.query("anon_group_id") || undefined,
    limit,
  });

  return new Response(JSON.stringify(data), {
    status: 200,
    headers: applyPrivacyHeaders(new Headers({ "Content-Type": "application/json; charset=utf-8" })),
  });
});

app.get("/api/analytics/annual", async (c) => {
  const adminAuth = await buildAdminAuth(c.env);
  const auth = await authenticateAnalyticsRequest({
    env: c.env,
    adminAuth,
    authHeader: c.req.header("Authorization"),
    tokenHeader: c.req.header("X-Analytics-Token"),
    cookieHeader: c.req.header("Cookie"),
  });

  if (auth.status === 503) {
    return new Response(JSON.stringify({ error: "analytics_not_configured" }), {
      status: 503,
      headers: applyPrivacyHeaders(new Headers({ "Content-Type": "application/json; charset=utf-8" })),
    });
  }
  if (auth.status === 401) {
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401,
      headers: applyPrivacyHeaders(new Headers({ "Content-Type": "application/json; charset=utf-8" })),
    });
  }

  const currentYear = new Date().getUTCFullYear();
  const yearRaw = Number.parseInt(c.req.query("year") ?? String(currentYear), 10);
  const year =
    Number.isFinite(yearRaw) && yearRaw >= 2020 && yearRaw <= 2100 ? yearRaw : currentYear;

  const analytics = new AnalyticsService(c.env.DB, await resolveAnalyticsSalt(c.env));
  const report = await analytics.getAnnualAnalytics({ year });

  return new Response(JSON.stringify(report), {
    status: 200,
    headers: applyPrivacyHeaders(new Headers({ "Content-Type": "application/json; charset=utf-8" })),
  });
});

app.get("/api/analytics/export", async (c) => {
  const adminAuth = await buildAdminAuth(c.env);
  const auth = await authenticateAnalyticsRequest({
    env: c.env,
    adminAuth,
    authHeader: c.req.header("Authorization"),
    tokenHeader: c.req.header("X-Analytics-Token"),
    cookieHeader: c.req.header("Cookie"),
  });

  if (auth.status === 503) {
    return new Response(JSON.stringify({ error: "analytics_not_configured" }), {
      status: 503,
      headers: applyPrivacyHeaders(new Headers({ "Content-Type": "application/json; charset=utf-8" })),
    });
  }
  if (auth.status === 401) {
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401,
      headers: applyPrivacyHeaders(new Headers({ "Content-Type": "application/json; charset=utf-8" })),
    });
  }

  const currentYear = new Date().getUTCFullYear();
  const yearRaw = Number.parseInt(c.req.query("year") ?? String(currentYear), 10);
  const year =
    Number.isFinite(yearRaw) && yearRaw >= 2020 && yearRaw <= 2100 ? yearRaw : currentYear;

  const rawDataset = (c.req.query("dataset") ?? "all").toLowerCase();
  const dataset =
    rawDataset === "rollups" || rawDataset === "snapshots" ? rawDataset : "all";
  const format = (c.req.query("format") ?? "json").toLowerCase() === "csv" ? "csv" : "json";

  const analytics = new AnalyticsService(c.env.DB, await resolveAnalyticsSalt(c.env));
  const exportData = await analytics.exportAnnualDataset({ year, dataset });

  if (format === "csv") {
    const csvDataset = dataset === "snapshots" ? "snapshots" : "rollups";
    const csv = formatAnnualExportCsv(exportData, csvDataset);
    return new Response(csv, {
      status: 200,
      headers: applyPrivacyHeaders(
        new Headers({
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="ecoturni-analytics-${year}-${csvDataset}.csv"`,
        })
      ),
    });
  }

  const payload =
    dataset === "rollups"
      ? { year, generatedAtIso: exportData.generatedAtIso, rollups: exportData.rollups }
      : dataset === "snapshots"
        ? { year, generatedAtIso: exportData.generatedAtIso, snapshots: exportData.snapshots }
        : exportData;

  return new Response(JSON.stringify(payload, null, 2), {
    status: 200,
    headers: applyPrivacyHeaders(
      new Headers({
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="ecoturni-analytics-${year}-${dataset}.json"`,
      })
    ),
  });
});

// Group-only signed iCal feed (/c/:token.ics?sig=...) and print-ready HTML calendar (/c/:token?exp=&sig=...)
app.get("/c/:tokenWithExt", async (c) => {
  const raw = c.req.param("tokenWithExt");
  const isIcs = raw.endsWith(".ics");
  const token = isIcs ? raw.slice(0, -4) : raw;

  const repo = new CondoRepository(c.env.DB);
  const [analyticsSalt, signingSecret] = await Promise.all([
    resolveAnalyticsSalt(c.env),
    resolveCalendarSigningSecret(c.env),
  ]);
  const analytics = new AnalyticsService(c.env.DB, analyticsSalt);
  const group = await repo.getGroupByPublicToken(token);
  if (!group) {
    await analytics.record({
      eventType: "calendar_access",
      channel: "web",
      chatScope: "calendar",
      action: isIcs ? "ics_not_found" : "web_not_found",
      status: "not_found",
    });
    return new Response("Calendario non trovato.", {
      status: 404,
      headers: applyPrivacyHeaders(new Headers({ "Content-Type": "text/plain; charset=utf-8" })),
    });
  }

  if (isIcs) {
    const check = await verifyCalendarIcsAccess({
      group,
      sigParam: c.req.query("sig") ?? null,
      signingSecret,
    });
    if (!check.ok) {
      await analytics.record({
        eventType: "privacy_blocked",
        channel: "web",
        chatScope: "calendar",
        rawGroupId: group.id,
        action: "calendar_ics_unauthorized",
        status: "blocked",
        errorCode: check.reason,
      });
      return new Response("Accesso negato: usa il link .ics firmato generato nel gruppo.", {
        status: 403,
        headers: applyPrivacyHeaders(new Headers({ "Content-Type": "text/plain; charset=utf-8" })),
      });
    }
  } else {
    const check = await verifyCalendarWebAccess({
      group,
      expParam: c.req.query("exp") ?? null,
      sigParam: c.req.query("sig") ?? null,
      signingSecret,
    });
    if (!check.ok) {
      await analytics.record({
        eventType: "privacy_blocked",
        channel: "web",
        chatScope: "calendar",
        rawGroupId: group.id,
        action: `calendar_web_${check.reason}`,
        status: "blocked",
        errorCode: check.reason,
      });
      return new Response(renderCalendarAccessDeniedHtml(check.reason), {
        status: 403,
        headers: applyPrivacyHeaders(new Headers({ "Content-Type": "text/html; charset=utf-8" })),
      });
    }
  }

  const { isoDate: todayIso } = getLocalDateTime(new Date(), group.timezone);
  const shifts = await repo.listUpcomingShifts(group.id, todayIso, 250);

  if (isIcs) {
    const ics = generateIcalFeed(group, shifts);
    await analytics.record({
      eventType: "calendar_access",
      channel: "web",
      chatScope: "calendar",
      rawGroupId: group.id,
      action: "ics_fetch",
      status: "ok",
    });
    return new Response(ics, {
      status: 200,
      headers: applyPrivacyHeaders(
        new Headers({
          "Content-Type": "text/calendar; charset=utf-8",
          "Content-Disposition": `inline; filename="ecoturni-${group.publicToken.slice(0, 8)}.ics"`,
        })
      ),
    });
  }

  const households = await repo.listHouseholds(group.id);
  const base = (c.env.PUBLIC_BASE_URL || new URL(c.req.url).origin).replace(/\/+$/, "");
  const { icsUrl } = await buildSignedCalendarUrls({
    baseUrl: base,
    group,
    signingSecret,
  });
  const html = renderCalendarHtml({
    group,
    households,
    shifts,
    icsUrl,
  });

  await analytics.record({
    eventType: "calendar_access",
    channel: "web",
    chatScope: "calendar",
    rawGroupId: group.id,
    action: "web_view",
    status: "ok",
  });

  return new Response(html, {
    status: 200,
    headers: applyPrivacyHeaders(
      new Headers({ "Content-Type": "text/html; charset=utf-8" }),
      CALENDAR_HTML_CSP
    ),
  });
});

// Generic signed webhook for WhatsApp Go Bridge (or any interchangeable channel bridge)
app.post("/webhook/bridge/:channel", async (c) => {
  const channel = c.req.param("channel");
  if (channel !== "whatsapp") {
    return c.json({ error: "unsupported_channel" }, 404);
  }
  const contentLength = Number.parseInt(c.req.header("Content-Length") ?? "0", 10);
  if (Number.isFinite(contentLength) && contentLength > 9_000_000) {
    return c.json({ error: "payload_too_large" }, 413);
  }

  const secret = c.env.BRIDGE_SHARED_SECRET ?? "";
  const rawBody = await c.req.text();
  const tsHeader = c.req.header("X-EcoTurni-Timestamp");
  const sigV2Header = c.req.header("X-EcoTurni-Signature-V2");
  const signature = c.req.header("X-EcoTurni-Signature");

  let valid = false;
  if (tsHeader && sigV2Header) {
    valid = await verifyCanonicalBridgePayload({
      secret,
      timestampHeader: tsHeader,
      method: "POST",
      path: new URL(c.req.url).pathname,
      rawBody,
      signatureHeader: sigV2Header,
    });
  } else if (c.env.BRIDGE_REQUIRE_V2_HMAC === "true") {
    valid = false;
  } else {
    valid = await verifyHmacSha256(secret, rawBody, signature);
  }

  if (!valid) {
    const analytics = new AnalyticsService(c.env.DB, await resolveAnalyticsSalt(c.env));
    await analytics.record({
      eventType: "webhook_error",
      channel,
      chatScope: "webhook",
      action: "invalid_bridge_signature",
      status: "blocked",
      errorCode: "http_401",
    });
    console.error(JSON.stringify({ message: "invalid_bridge_signature", channel }));
    return c.json({ error: "unauthorized" }, 401);
  }

  let parsedEvent: ChannelWebhookEvent;
  try {
    parsedEvent = validateBridgeEvent(JSON.parse(rawBody));
  } catch (err) {
    return c.json(
      { error: "invalid_payload", detail: err instanceof Error ? err.message : String(err) },
      400
    );
  }

  if (parsedEvent.channel !== channel) {
    return c.json({ error: "channel_mismatch" }, 400);
  }

  if (parsedEvent.type === "bridge_disconnected") {
    const analytics = new AnalyticsService(c.env.DB, await resolveAnalyticsSalt(c.env));
    const adminAuth = await buildAdminAuth(c.env);
    await analytics.record({
      eventType: "webhook_error",
      channel,
      chatScope: "webhook",
      action: "bridge_logged_out",
      status: "error",
      errorCode: parsedEvent.reason?.slice(0, 40) || "logged_out",
    });

    const tgToken = c.env.TELEGRAM_BOT_TOKEN?.trim();
    const adminTgIds = adminAuth.getTelegramAdminIds();
    if (tgToken && adminAuth.isConfigured() && adminTgIds.length > 0) {
      const tgAdapter = new TelegramAdapter(tgToken);
      c.executionCtx.waitUntil(
        (async () => {
          for (const adminId of adminTgIds) {
            const link = await adminAuth.issueMagicLink({
              channel: "telegram",
              senderId: adminId,
              redirectPath: "/admin/whatsapp",
            });
            await tgAdapter.sendDirectMessage(
              adminId,
              `⚠️ *WhatsApp Bridge disconnesso*\n\n` +
                `La sessione WhatsApp si è scollegata${parsedEvent.reason ? ` (\`${parsedEvent.reason}\`)` : ""}.\n\n` +
                `Apri questo link monouso entro *${link.expiresInMinutes} minuti* per ri-abbinarlo in sicurezza (QR SVG o codice 8 cifre, zero log):\n${link.url}`
            );
          }
        })().catch(() => {
          console.error(JSON.stringify({ message: "bridge_disconnect_alert_failed", channel }));
        })
      );
    }

    return c.json({ ok: true, alertQueued: Boolean(tgToken && adminTgIds.length > 0) }, 202);
  }

  const adapter = resolveAdapter(channel, c.env);
  if (!adapter) {
    return c.json({ error: "adapter_not_configured", channel }, 503);
  }

  const { repo, analytics, orchestrator } = await buildOrchestrator(c.env);
  const claimed = await repo.claimProcessedEvent(channel, parsedEvent.eventId);
  if (!claimed) {
    return c.json({ ok: true, duplicate: true }, 202);
  }

  c.executionCtx.waitUntil(
    orchestrator.handleEvent(parsedEvent, adapter).catch(async (err) => {
      const errorMsg = err instanceof Error ? err.message : String(err);
      const errorCode = sanitizeErrorCode(err);
      await analytics.record({
        eventType: "webhook_error",
        channel,
        chatScope: parsedEvent.type === "message" ? (parsedEvent.isGroup ? "group" : "dm") : "webhook",
        rawUserId: parsedEvent.type === "message" ? parsedEvent.senderId : null,
        action: "bridge_event_processing_failed",
        status: errorCode === "timeout" ? "timeout" : "error",
        errorCode,
      });
      console.error(
        JSON.stringify({
          message: "bridge_event_processing_failed",
          channel,
          error_code: errorCode,
        })
      );
      if (parsedEvent.type === "message") {
        const isTimeout =
          (err instanceof Error &&
            (err.name === "TimeoutError" || err.name === "AbortError")) ||
          /timeout|aborted/i.test(errorMsg);
        const userMessage = isTimeout
          ? "⏱️ Il servizio AI ha impiegato troppo tempo a rispondere. Riprova tra qualche secondo!"
          : errorMsg.includes("HTTP 429")
            ? "⚠️ Limite temporaneo del servizio AI raggiunto. Riprova tra un minuto."
            : "⚠️ Si è verificato un errore temporaneo nell'elaborazione della richiesta. Riprova tra poco.";
        await adapter
          .sendMessage({ chatId: parsedEvent.chatId, text: userMessage })
          .catch(() => {});
      }
    })
  );

  return c.json({ ok: true }, 202);
});

// Native 100% Serverless Telegram webhook
app.post("/webhook/telegram", async (c) => {
  const expectedSecret = c.env.TELEGRAM_WEBHOOK_SECRET?.trim() ?? "";
  if (!expectedSecret) {
    return c.json({ error: "telegram_webhook_secret_not_configured" }, 503);
  }
  const providedSecret = c.req.header("X-Telegram-Bot-Api-Secret-Token") ?? "";
  const ok = await timingSafeStringEqual(providedSecret, expectedSecret);
  if (!ok) {
    const analytics = new AnalyticsService(c.env.DB, await resolveAnalyticsSalt(c.env));
    await analytics.record({
      eventType: "webhook_error",
      channel: "telegram",
      chatScope: "webhook",
      action: "invalid_telegram_secret",
      status: "blocked",
      errorCode: "http_401",
    });
    return c.json({ error: "unauthorized" }, 401);
  }

  const contentLength = Number.parseInt(c.req.header("Content-Length") ?? "0", 10);
  if (Number.isFinite(contentLength) && contentLength > 2_000_000) {
    return c.json({ error: "payload_too_large" }, 413);
  }

  const adapter = resolveAdapter("telegram", c.env);
  if (!adapter) {
    return c.json({ error: "telegram_not_configured" }, 503);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_json" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: "invalid_payload" }, 400);
  }
  const update = body as TelegramUpdate;

  const event = parseTelegramUpdate(update, c.env.TELEGRAM_BOT_USERNAME);
  if (!event) {
    return c.json({ ok: true, ignored: true });
  }
  const mediaRef = extractTelegramMediaRef(update);

  const { repo, analytics, orchestrator } = await buildOrchestrator(c.env);
  const claimed = await repo.claimProcessedEvent("telegram", event.eventId);
  if (!claimed) {
    return c.json({ ok: true, duplicate: true });
  }

  const processEvent = async () => {
    try {
      if (event.type === "message") {
        const isAddressed =
          !event.isGroup ||
          event.text.trim().startsWith("/") ||
          event.isMentioningBot ||
          event.isReplyToBot;
        if (mediaRef) {
          let willProcess = isAddressed;
          if (
            !willProcess &&
            event.isGroup &&
            (mediaRef.kind === "document" ||
              (mediaRef.kind === "image" &&
                /calendario|raccolta|comune|volantino|bidon/i.test(event.text)))
          ) {
            const existing = await repo.getGroupByExternalChat("telegram", event.chatId);
            if (existing?.onboardingState === "awaiting_schedule") {
              willProcess = true;
            }
          }
          if (willProcess && adapter instanceof TelegramAdapter) {
            if (mediaRef.kind === "document") {
              const pdfHintText = [event.text, event.replyToText]
                .filter(Boolean)
                .join(" ");
              const isRegulationPdf =
                /^\/regolamento\b/i.test(pdfHintText) || REGULATION_KEYWORD_RE.test(pdfHintText);
              const isImportCalendarPdf =
                /^\/importa(?:_calendario)?\b/i.test(pdfHintText) ||
                IMPORT_CALENDAR_RE.test(pdfHintText);
              const ackText = isRegulationPdf
                ? "⏳ Ho ricevuto il PDF, sto leggendo il regolamento comunale dei rifiuti (può richiedere 15–30 secondi)..."
                : isImportCalendarPdf
                  ? "⏳ Ho ricevuto il PDF, sto importando il calendario condominiale dei turni (può richiedere 10–25 secondi)..."
                  : "⏳ Ho ricevuto il PDF, sto estraendo il calendario comunale (può richiedere 15–30 secondi)...";
              await adapter
                .sendMessage({
                  chatId: event.chatId,
                  text: ackText,
                  replyToEventId: event.eventId,
                })
                .catch(() => {});
            } else if (mediaRef.kind === "image") {
              await adapter.sendTypingAction(event.chatId).catch(() => {});
            }
            event.media = await adapter.downloadFile(mediaRef);
          }
        } else if (isAddressed && adapter instanceof TelegramAdapter) {
          await adapter.sendTypingAction(event.chatId).catch(() => {});
        }
      }
      await orchestrator.handleEvent(event, adapter);
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      const errorCode = sanitizeErrorCode(err);
      await analytics.record({
        eventType: "webhook_error",
        channel: "telegram",
        chatScope: event.type === "message" ? (event.isGroup ? "group" : "dm") : "webhook",
        rawUserId: event.type === "message" ? event.senderId : null,
        action: "telegram_event_processing_failed",
        status: errorCode === "timeout" ? "timeout" : "error",
        errorCode,
      });
      console.error(
        JSON.stringify({
          message: "telegram_event_processing_failed",
          error_code: errorCode,
        })
      );
      if (event.type === "message") {
        let userMessage: string;
        const isTimeout =
          (err instanceof Error &&
            (err.name === "TimeoutError" || err.name === "AbortError")) ||
          /timeout|aborted/i.test(errorMsg);
        if (isTimeout) {
          userMessage =
            "⏱️ Il servizio AI ha impiegato troppo tempo a rispondere. Riprova tra qualche secondo!";
        } else if (errorMsg.includes("HTTP 429")) {
          userMessage =
            "⚠️ Limite temporaneo del servizio AI raggiunto. Riprova tra un minuto.";
        } else {
          userMessage =
            "⚠️ Si è verificato un errore temporaneo nell'elaborazione della richiesta. Riprova tra poco.";
        }
        await adapter
          .sendMessage({ chatId: event.chatId, text: userMessage })
          .catch(() => {});
      }
    }
  };

  c.executionCtx.waitUntil(processEvent());
  return c.json({ ok: true });
});

async function syncTelegramWebhook(
  env: AppEnv,
  opts: { force: boolean }
): Promise<{ status: 200 | 400 | 502 | 503; body: Record<string, unknown> }> {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) {
    return {
      status: 503,
      body: { ok: false, error: "telegram_secrets_missing" },
    };
  }
  const base = (env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
  if (!base.startsWith("https://")) {
    return {
      status: 400,
      body: { ok: false, error: "https_public_base_url_required" },
    };
  }

  const expectedUrl = `${base}/webhook/telegram`;
  const adapter = new TelegramAdapter(env.TELEGRAM_BOT_TOKEN);
  const info = await adapter.getWebhookInfo();

  if (!opts.force && info && info.url) {
    return {
      status: 200,
      body: {
        ok: true,
        alreadyConfigured: true,
        matchesExpected: info.url === expectedUrl,
        url: info.url === expectedUrl ? expectedUrl : "(other)",
        pendingUpdateCount: info.pendingUpdateCount,
        lastErrorMessage: info.lastErrorMessage ?? null,
      },
    };
  }

  const res = await adapter.setWebhook(expectedUrl, env.TELEGRAM_WEBHOOK_SECRET);
  return {
    status: res.ok ? 200 : 502,
    body: {
      ok: res.ok,
      registered: res.ok,
      url: expectedUrl,
      description: res.description ?? null,
    },
  };
}

// Authenticated Telegram webhook registration (valid webhook secret header or admin auth required)
app.post("/admin/telegram/sync-webhook", async (c) => {
  const providedSecret = c.req.header("X-Telegram-Bot-Api-Secret-Token") ?? "";
  const expectedSecret = c.env.TELEGRAM_WEBHOOK_SECRET?.trim() ?? "";
  let authorized = false;
  let force = false;

  if (providedSecret && expectedSecret) {
    authorized = await timingSafeStringEqual(providedSecret, expectedSecret);
    force = authorized;
  }

  if (!authorized) {
    const adminAuth = await buildAdminAuth(c.env);
    const adminCheck = await authenticateAnalyticsRequest({
      env: c.env,
      adminAuth,
      authHeader: c.req.header("Authorization"),
      tokenHeader: c.req.header("X-Analytics-Token"),
      cookieHeader: c.req.header("Cookie"),
    });
    if (adminCheck.status === 200) {
      authorized = true;
      force = c.req.query("force") === "true";
    }
  }

  if (!authorized) {
    return c.json({ error: "unauthorized" }, 401);
  }

  const result = await syncTelegramWebhook(c.env, { force });
  return c.json(result.body, result.status);
});

app.onError((err, c) => {
  const safePath = new URL(c.req.url).pathname.replace(/^\/c\/[^/]+/, "/c/[redacted]");
  console.error(
    JSON.stringify({
      message: "unhandled_worker_error",
      path: safePath,
      error_code: sanitizeErrorCode(err),
    })
  );
  return c.json({ error: "internal_server_error" }, 500);
});

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> | Response {
    return app.fetch(request, env as AppEnv, ctx);
  },

  async scheduled(
    _controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    const appEnv = env as AppEnv;
    const { orchestrator } = await buildOrchestrator(appEnv);
    ctx.waitUntil(
      (async () => {
        const now = new Date();
        const shouldSyncWebhook =
          now.getUTCHours() % 6 === 0 && now.getUTCMinutes() < 15;
        if (
          shouldSyncWebhook &&
          appEnv.TELEGRAM_BOT_TOKEN &&
          appEnv.TELEGRAM_WEBHOOK_SECRET &&
          appEnv.PUBLIC_BASE_URL?.startsWith("https://")
        ) {
          try {
            const syncResult = await syncTelegramWebhook(appEnv, { force: false });
            console.log(
              JSON.stringify({
                message: "telegram_webhook_sync",
                status: syncResult.status,
                ...syncResult.body,
              })
            );
          } catch (err) {
            console.error(
              JSON.stringify({
                message: "telegram_webhook_sync_failed",
                error_code: sanitizeErrorCode(err),
              })
            );
          }
        }

        const stats = await orchestrator.runScheduledTick((channel) =>
          resolveAdapter(channel, appEnv)
        );
        console.log(JSON.stringify({ message: "cron_tick_completed", ...stats }));
      })().catch((err) => {
        console.error(
          JSON.stringify({
            message: "cron_tick_failed",
            error_code: sanitizeErrorCode(err),
          })
        );
      })
    );
  },
} satisfies ExportedHandler<Env>;
