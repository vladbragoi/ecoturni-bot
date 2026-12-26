/**
 * Cloudflare Worker Entrypoint (Hono HTTP routes + Cron Trigger scheduler).
 * Strictly uses wrangler-generated Env binding types plus runtime Wrangler secrets.
 */

import { Hono } from "hono";
import { HttpBridgeAdapter } from "./adapters/bridge.js";
import { timingSafeStringEqual, verifyHmacSha256 } from "./adapters/crypto.js";
import {
  TelegramAdapter,
  extractTelegramMediaRef,
  parseTelegramUpdate,
} from "./adapters/telegram.js";
import { getLocalDateTime } from "./calendar/engine.js";
import { generateIcalFeed } from "./calendar/ical.js";
import { CondoRepository } from "./db/repository.js";
import {
  FreeLLMRouter,
  parseProviderOrder,
  type WorkersAiRunner,
} from "./llm/router.js";
import { BotOrchestrator } from "./services/orchestrator.js";
import type { ChannelAdapter, ChannelWebhookEvent } from "./types/channel.js";
import { validateBridgeEvent } from "./types/validators.js";
import { renderCalendarHtml } from "./web/calendarPage.js";

/** Runtime secrets and optional bindings configured via Wrangler (never stored in plain text for secrets). */
export interface WorkerSecrets {
  GEMINI_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
  LLM_PROVIDER_ORDER?: string;
  BRIDGE_SHARED_SECRET?: string;
  WHATSAPP_BRIDGE_URL?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  TELEGRAM_BOT_USERNAME?: string;
  AI?: WorkersAiRunner;
  WORKERS_AI_MODEL?: string;
  WORKERS_AI_TEXT_MODEL?: string;
  WORKERS_AI_FALLBACK_MODEL?: string;
}

export type AppEnv = Env & WorkerSecrets;

function buildOrchestrator(env: AppEnv): {
  repo: CondoRepository;
  orchestrator: BotOrchestrator;
} {
  const repo = new CondoRepository(env.DB);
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
  });
  const orchestrator = new BotOrchestrator(repo, llm, {
    defaultTimezone: env.DEFAULT_TIMEZONE || "Europe/Rome",
    defaultReminderTime: env.DEFAULT_REMINDER_TIME || "09:00",
    publicBaseUrl: env.PUBLIC_BASE_URL || "http://localhost:8787",
    censusDmsPerTick: Math.max(1, Number.parseInt(env.CENSUS_DMS_PER_TICK || "3", 10) || 3),
  });
  return { repo, orchestrator };
}

function resolveAdapter(channel: string, env: AppEnv): ChannelAdapter | null {
  if (channel === "telegram") {
    return env.TELEGRAM_BOT_TOKEN ? new TelegramAdapter(env.TELEGRAM_BOT_TOKEN) : null;
  }
  if (channel === "whatsapp") {
    return env.WHATSAPP_BRIDGE_URL && env.BRIDGE_SHARED_SECRET
      ? new HttpBridgeAdapter({
          channel: "whatsapp",
          bridgeUrl: env.WHATSAPP_BRIDGE_URL,
          sharedSecret: env.BRIDGE_SHARED_SECRET,
        })
      : null;
  }
  return null;
}

const app = new Hono<{ Bindings: AppEnv }>();

app.get("/health", async (c) => {
  const repo = new CondoRepository(c.env.DB);
  const groups = await repo.listAllGroups();
  return c.json({
    status: "ok",
    service: "ecoturni-bot",
    groups: groups.length,
    llmConfigured: Boolean(c.env.GEMINI_API_KEY || c.env.AI || c.env.OPENROUTER_API_KEY),
    llmProviderOrder: parseProviderOrder(c.env.LLM_PROVIDER_ORDER),
    geminiConfigured: Boolean(c.env.GEMINI_API_KEY),
    openRouterConfigured: Boolean(c.env.OPENROUTER_API_KEY),
    workersAi: Boolean(c.env.AI),
    channels: {
      whatsappBridge: Boolean(c.env.WHATSAPP_BRIDGE_URL && c.env.BRIDGE_SHARED_SECRET),
      telegram: Boolean(c.env.TELEGRAM_BOT_TOKEN),
    },
  });
});

// Public iCal feed (/c/:token.ics) and print-ready HTML calendar (/c/:token)
app.get("/c/:tokenWithExt", async (c) => {
  const raw = c.req.param("tokenWithExt");
  const isIcs = raw.endsWith(".ics");
  const token = isIcs ? raw.slice(0, -4) : raw;

  const repo = new CondoRepository(c.env.DB);
  const group = await repo.getGroupByPublicToken(token);
  if (!group) {
    return c.text("Calendario non trovato.", 404);
  }

  const { isoDate: todayIso } = getLocalDateTime(new Date(), group.timezone);
  const shifts = await repo.listUpcomingShifts(group.id, todayIso, 250);

  if (isIcs) {
    const ics = generateIcalFeed(group, shifts);
    return new Response(ics, {
      status: 200,
      headers: {
        "Content-Type": "text/calendar; charset=utf-8",
        "Content-Disposition": `inline; filename="ecoturni-${group.publicToken.slice(0, 8)}.ics"`,
        "Cache-Control": "public, max-age=300",
      },
    });
  }

  const households = await repo.listHouseholds(group.id);
  const base = (c.env.PUBLIC_BASE_URL || new URL(c.req.url).origin).replace(/\/+$/, "");
  const html = renderCalendarHtml({
    group,
    households,
    shifts,
    icsUrl: `${base}/c/${group.publicToken}.ics`,
  });

  return c.html(html, 200, { "Cache-Control": "public, max-age=60" });
});

// Generic signed webhook for WhatsApp Go Bridge (or any interchangeable channel bridge)
app.post("/webhook/bridge/:channel", async (c) => {
  const channel = c.req.param("channel");
  const secret = c.env.BRIDGE_SHARED_SECRET ?? "";
  const rawBody = await c.req.text();
  const signature = c.req.header("X-EcoTurni-Signature");

  const valid = await verifyHmacSha256(secret, rawBody, signature);
  if (!valid) {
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

  const adapter = resolveAdapter(channel, c.env);
  if (!adapter) {
    return c.json({ error: "adapter_not_configured", channel }, 503);
  }

  const { orchestrator } = buildOrchestrator(c.env);
  c.executionCtx.waitUntil(
    orchestrator.handleEvent(parsedEvent, adapter).catch((err) => {
      console.error(
        JSON.stringify({
          message: "bridge_event_processing_failed",
          channel,
          error: err instanceof Error ? err.message : String(err),
        })
      );
    })
  );

  return c.json({ ok: true }, 202);
});

// Native 100% Serverless Telegram webhook
app.post("/webhook/telegram", async (c) => {
  const expectedSecret = c.env.TELEGRAM_WEBHOOK_SECRET ?? "";
  const providedSecret = c.req.header("X-Telegram-Bot-Api-Secret-Token") ?? "";
  if (expectedSecret) {
    const ok = await timingSafeStringEqual(providedSecret, expectedSecret);
    if (!ok) {
      return c.json({ error: "unauthorized" }, 401);
    }
  }

  const adapter = resolveAdapter("telegram", c.env);
  if (!adapter) {
    return c.json({ error: "telegram_not_configured" }, 503);
  }

  const body = await c.req.json();
  const event = parseTelegramUpdate(body, c.env.TELEGRAM_BOT_USERNAME);
  if (!event) {
    return c.json({ ok: true, ignored: true });
  }
  const mediaRef = extractTelegramMediaRef(body);

  const { repo, orchestrator } = buildOrchestrator(c.env);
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
                /^\/regolamento\b|\b(regolamento|dizionario|guida\s+(alla\s+)?differenziata|regole\s+(di\s+)?conferimento)\b/i.test(
                  pdfHintText
                );
              const isImportCalendarPdf =
                /^\/importa(?:_calendario)?\b|\b(importa|copia\s+(uguale|esatt\w*|quest\w*)?|turnazione\s+attuale|calendario\s+(esistente|condominiale|turni))\b/i.test(
                  pdfHintText
                );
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
      console.error(
        JSON.stringify({
          message: "telegram_event_processing_failed",
          error: errorMsg,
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
            "⏱️ Il modello AI gratuito ha impiegato troppo tempo a rispondere. Riprova tra qualche secondo!";
        } else if (errorMsg.includes("HTTP 402") || errorMsg.includes("prepayment credits")) {
          userMessage = errorMsg.includes("OpenRouter")
            ? "⚠️ Errore AI (OpenRouter HTTP 402): crediti insufficienti o funzione a pagamento richiesta su OpenRouter."
            : "⚠️ Errore AI (Gemini HTTP 402): i crediti prepagati del progetto Google AI Studio risultano esauriti. Per usare il piano gratuito disattiva la fatturazione sul progetto AI Studio (o usa una chiave di un progetto Free Tier) oppure aggiungi OPENROUTER_API_KEY gratuito su Cloudflare.";
        } else if (errorMsg.includes("HTTP 429")) {
          userMessage =
            "⚠️ Limite temporaneo del modello AI raggiunto (429). Riprova tra un minuto.";
        } else {
          userMessage =
            "⚠️ Si è verificato un errore temporaneo nell'elaborazione della richiesta AI. Riprova tra poco.";
        }
        await adapter
          .sendMessage({ chatId: event.chatId, text: userMessage })
          .catch(() => {});
      }
    }
  };

  if (mediaRef?.kind === "document") {
    await processEvent();
  } else {
    c.executionCtx.waitUntil(processEvent());
  }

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

// Idempotent Telegram webhook registration (bootstrap-only without secret header; force-update with valid secret header)
app.post("/admin/telegram/sync-webhook", async (c) => {
  const providedSecret = c.req.header("X-Telegram-Bot-Api-Secret-Token") ?? "";
  const expectedSecret = c.env.TELEGRAM_WEBHOOK_SECRET ?? "";
  let force = false;

  if (providedSecret) {
    const ok =
      Boolean(expectedSecret) &&
      (await timingSafeStringEqual(providedSecret, expectedSecret));
    if (!ok) {
      return c.json({ error: "unauthorized" }, 401);
    }
    force = true;
  }

  const result = await syncTelegramWebhook(c.env, { force });
  return c.json(result.body, result.status);
});

app.onError((err, c) => {
  console.error(
    JSON.stringify({
      message: "unhandled_worker_error",
      path: new URL(c.req.url).pathname,
      error: err.message,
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
    const { orchestrator } = buildOrchestrator(appEnv);
    ctx.waitUntil(
      (async () => {
        if (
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
                error: err instanceof Error ? err.message : String(err),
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
            error: err instanceof Error ? err.message : String(err),
          })
        );
      })
    );
  },
} satisfies ExportedHandler<Env>;
