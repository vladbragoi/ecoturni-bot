/**
 * Provider-agnostic Free LLM Router (Edge-optimized, zero heavy SDK overhead).
 * Primary: Google Gemini Interactions API v1 (default `gemini-helium`, natively multimodal).
 * Fallback: OpenRouter Free Tier (open models via OpenAI-compatible chat completions).
 * All structured outputs are strictly validated with Zod 4.5+.
 */

import type { MediaAttachment } from "../types/channel.js";
import type {
  ExtractedExistingCalendar,
  ExtractedMunicipalSchedule,
} from "../types/domain.js";
import {
  validateCensusReply,
  validateExistingCalendar,
  validateMunicipalSchedule,
  validateUserIntent,
  validateWasteRegulation,
  type ParsedCensusReply,
  type ParsedUserIntent,
  type ParsedWasteRegulation,
} from "../types/validators.js";
import { sanitizeErrorCode } from "../services/analytics.js";

export type { ParsedCensusReply, ParsedUserIntent, ParsedWasteRegulation };
export const MunicipalScheduleSchema = { parse: validateMunicipalSchedule };

// --- JSON SCHEMAS FOR PROVIDER STRUCTURED OUTPUTS ---

const CENSUS_JSON_SCHEMA = {
  type: "object",
  properties: {
    understood: { type: "boolean" },
    participates: { type: ["boolean", "null"] },
    householdLabel: { type: ["string", "null"] },
    sharedWithNames: { type: "array", items: { type: "string" } },
    isPrimaryContact: { type: "boolean" },
    notifyAllMembers: { type: "boolean" },
    clarificationQuestion: { type: ["string", "null"] },
  },
  required: ["understood", "participates"],
};

const SCHEDULE_JSON_SCHEMA = {
  type: "object",
  properties: {
    municipality: { type: "string" },
    rules: {
      type: "array",
      items: {
        type: "object",
        properties: {
          weekday: { type: "integer", minimum: 0, maximum: 6 },
          binName: { type: "string" },
          frequency: {
            type: "string",
            enum: ["weekly", "biweekly_even", "biweekly_odd"],
          },
          notes: { type: ["string", "null"] },
        },
        required: ["weekday", "binName", "frequency"],
      },
    },
    holidays: {
      type: "array",
      items: {
        type: "object",
        properties: {
          originalDate: { type: "string" },
          movedToDate: { type: ["string", "null"] },
          binName: { type: ["string", "null"] },
          note: { type: "string" },
        },
        required: ["originalDate", "movedToDate", "note"],
      },
    },
    wasteRulesSummary: { type: "string" },
  },
  required: ["municipality", "rules", "holidays", "wasteRulesSummary"],
};

const EXISTING_CALENDAR_JSON_SCHEMA = {
  type: "object",
  properties: {
    municipality: { type: ["string", "null"] },
    households: {
      type: "array",
      items: { type: "string" },
    },
    rules: {
      type: "array",
      items: {
        type: "object",
        properties: {
          weekday: { type: "integer", minimum: 0, maximum: 6 },
          binName: { type: "string" },
          frequency: {
            type: "string",
            enum: ["weekly", "biweekly_even", "biweekly_odd"],
          },
          notes: { type: ["string", "null"] },
        },
        required: ["weekday", "binName", "frequency"],
      },
    },
    holidays: {
      type: "array",
      items: {
        type: "object",
        properties: {
          originalDate: { type: "string" },
          movedToDate: { type: ["string", "null"] },
          binName: { type: ["string", "null"] },
          note: { type: "string" },
        },
        required: ["originalDate", "movedToDate", "note"],
      },
    },
    explicitShifts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          shiftDate: { type: "string" },
          binName: { type: "string" },
          householdLabel: { type: "string" },
          note: { type: ["string", "null"] },
        },
        required: ["shiftDate", "binName", "householdLabel"],
      },
    },
    weeklyAssignments: {
      type: "array",
      items: {
        type: "object",
        properties: {
          weekStartDate: { type: "string" },
          householdLabel: { type: "string" },
          note: { type: ["string", "null"] },
        },
        required: ["weekStartDate", "householdLabel"],
      },
    },
  },
  required: [
    "municipality",
    "households",
    "rules",
    "holidays",
    "explicitShifts",
    "weeklyAssignments",
  ],
};

const INTENT_JSON_SCHEMA = {
  type: "object",
  properties: {
    intent: {
      type: "string",
      enum: [
        "today_shift",
        "next_shift",
        "my_next_shift",
        "upcoming_shifts",
        "show_calendar_link",
        "mark_done",
        "request_swap",
        "accept_swap",
        "reject_swap",
        "waste_question",
        "regulation_summary",
        "regulation_full",
        "update_regulation",
        "update_municipality",
        "census_status",
        "start_census",
        "census_update",
        "add_external_household",
        "remove_household",
        "municipal_schedule",
        "import_calendar",
        "confirm_schedule",
        "confirm_action",
        "cancel_action",
        "year_recap",
        "help",
        "chat",
        "unknown",
      ],
    },
    targetHouseholdHint: { type: ["string", "null"] },
    senderHouseholdHint: { type: ["string", "null"] },
    swapMode: { type: ["string", "null"], enum: ["swap", "takeover", null] },
    wasteItemQuery: { type: ["string", "null"] },
    binFilter: { type: ["string", "null"] },
    targetDateIso: { type: ["string", "null"] },
    municipalityName: { type: ["string", "null"] },
    regulationText: { type: ["string", "null"] },
    recapYear: { type: ["integer", "null"] },
    conversationalReply: { type: ["string", "null"] },
  },
  required: ["intent"],
};

const REGULATION_JSON_SCHEMA = {
  type: "object",
  properties: {
    municipality: { type: ["string", "null"] },
    wasteRulesSummary: { type: "string" },
  },
  required: ["wasteRulesSummary"],
};

export interface UserIntentContext {
  todayLabel: string;
  todayIso: string;
  isPrivateChat?: boolean;
  groupName: string;
  municipality: string | null;
  reminderTime: string;
  timezone: string;
  onboardingState: string;
  senderName: string;
  senderHouseholdLabel: string | null;
  activeHouseholds: string[];
  upcomingShiftsSummary: string[];
  hasWasteRules: boolean;
  pendingActionSummary: string | null;
  calendarCoverageSummary?: string | null;
  collectionRulesSummary?: string[];
}

export interface LLMClient {
  readonly isConfigured: boolean;
  parseCensusReply(params: {
    senderName: string;
    messageText: string;
    otherMemberNames: string[];
    media?: MediaAttachment;
  }): Promise<ParsedCensusReply>;
  extractMunicipalSchedule(params: {
    messageText: string;
    currentYear: number;
    media?: MediaAttachment;
  }): Promise<ExtractedMunicipalSchedule>;
  extractExistingCalendar(params: {
    messageText: string;
    currentYear: number;
    todayIso: string;
    existingRulesSummary?: string[];
    media?: MediaAttachment;
  }): Promise<ExtractedExistingCalendar>;
  extractWasteRegulation(params: {
    messageText: string;
    media?: MediaAttachment;
  }): Promise<ParsedWasteRegulation>;
  summarizeWasteRegulation(params: {
    municipality: string | null;
    wasteRulesText: string;
  }): Promise<string>;
  classifyWasteItem(params: {
    queryText: string;
    municipality: string | null;
    wasteRulesText: string | null;
    streetMatchesText?: string | null;
    media?: MediaAttachment;
    isPrivateChat?: boolean;
  }): Promise<string>;
  parseUserIntent(params: {
    messageText: string;
    replyToText?: string;
    hasMedia: boolean;
    mediaKind?: MediaAttachment["kind"];
    hasPendingSwapForUser: boolean;
    context?: UserIntentContext;
    media?: MediaAttachment;
  }): Promise<ParsedUserIntent>;
}

export interface WorkersAiRunner {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
  toMarkdown?(
    files: Array<{ name: string; blob: Blob }>
  ): Promise<Array<{ format: string; data?: string; error?: string }>>;
}

export type LLMProviderName = "openrouter" | "workers_ai" | "gemini";

const DEFAULT_PROVIDER_ORDER: readonly LLMProviderName[] = [
  "openrouter",
  "workers_ai",
  "gemini",
];

const VALID_PROVIDERS = new Set<LLMProviderName>(DEFAULT_PROVIDER_ORDER);

export function parseProviderOrder(raw?: string): LLMProviderName[] {
  if (!raw || !raw.trim()) return [...DEFAULT_PROVIDER_ORDER];
  const parsed: LLMProviderName[] = [];
  for (const token of raw.split(",")) {
    const normalized = token.trim().toLowerCase() as LLMProviderName;
    if (VALID_PROVIDERS.has(normalized) && !parsed.includes(normalized)) {
      parsed.push(normalized);
    }
  }
  return parsed.length > 0 ? parsed : [...DEFAULT_PROVIDER_ORDER];
}

export interface LLMTelemetryEvent {
  operation: string;
  provider: LLMProviderName;
  model: string;
  status: "ok" | "timeout" | "error";
  latencyMs: number;
  errorCode: string | null;
}

export interface LLMRouterConfig {
  geminiApiKey?: string;
  geminiModel?: string;
  workersAi?: WorkersAiRunner;
  workersAiModel?: string;
  workersAiTextModel?: string;
  workersAiFallbackModel?: string;
  openRouterApiKey?: string;
  openRouterModel?: string;
  providerOrder?: LLMProviderName[];
  onTelemetry?: (event: LLMTelemetryEvent) => void | Promise<void>;
}

interface GeminiInteractionResponse {
  output_text?: string;
  steps?: Array<{
    type?: string;
    content?: Array<{ type?: string; text?: string }>;
  }>;
}

function extractGeminiOutputText(data: GeminiInteractionResponse): string {
  if (typeof data.output_text === "string" && data.output_text.trim()) {
    return data.output_text;
  }
  const steps = data.steps ?? [];
  const textParts: string[] = [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (step?.type !== "model_output") continue;
    for (const part of step.content ?? []) {
      if (part.type === "text" && typeof part.text === "string") {
        textParts.push(part.text);
      }
    }
    if (textParts.length > 0) break;
  }
  return textParts.join("");
}

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1));
    }
    throw new Error("LLM response did not contain valid JSON");
  }
}

function extractOpenRouterContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === "object" && "text" in part && typeof part.text === "string"
          ? part.text
          : ""
      )
      .join("")
      .trim();
  }
  return "";
}

function extractWorkersAiContent(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const record = result as {
    choices?: Array<{ message?: { content?: unknown } }>;
    response?: unknown;
  };
  const choiceContent = extractOpenRouterContent(record.choices?.[0]?.message?.content);
  if (choiceContent) return choiceContent;
  if (typeof record.response === "string") return record.response.trim();
  if (record.response && typeof record.response === "object") {
    return JSON.stringify(record.response);
  }
  return "";
}

export class FreeLLMRouter implements LLMClient {
  private readonly geminiApiKey: string;
  private readonly geminiModel: string;
  private readonly workersAi?: WorkersAiRunner;
  private readonly workersAiModel: string;
  private readonly workersAiTextModel: string;
  private readonly workersAiFallbackModel: string;
  private readonly openRouterApiKey: string;
  private readonly openRouterModel: string;
  private readonly providerOrder: LLMProviderName[];
  private readonly onTelemetry?: (event: LLMTelemetryEvent) => void | Promise<void>;
  private readonly deprioritizedProviders = new Set<LLMProviderName>();

  constructor(cfg: LLMRouterConfig) {
    this.geminiApiKey = (cfg.geminiApiKey ?? "").trim();
    this.geminiModel = (cfg.geminiModel ?? "gemini-helium").trim() || "gemini-helium";
    this.workersAi = cfg.workersAi;
    this.workersAiModel =
      (cfg.workersAiModel ?? "@cf/google/gemma-4-26b-a4b-it").trim() ||
      "@cf/google/gemma-4-26b-a4b-it";
    this.workersAiTextModel =
      (cfg.workersAiTextModel ?? "@cf/meta/llama-3.3-70b-instruct-fp8-fast").trim() ||
      "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
    this.workersAiFallbackModel =
      (cfg.workersAiFallbackModel ?? "@cf/meta/llama-4-scout-17b-16e-instruct").trim() ||
      "@cf/meta/llama-4-scout-17b-16e-instruct";
    this.openRouterApiKey = (cfg.openRouterApiKey ?? "").trim();
    this.openRouterModel =
      (cfg.openRouterModel ?? "openrouter/free").trim() || "openrouter/free";
    this.providerOrder =
      cfg.providerOrder && cfg.providerOrder.length > 0
        ? cfg.providerOrder
        : [...DEFAULT_PROVIDER_ORDER];
    this.onTelemetry = cfg.onTelemetry;
  }

  get isConfigured(): boolean {
    return Boolean(this.geminiApiKey || this.workersAi || this.openRouterApiKey);
  }

  private async callGemini(params: {
    systemInstruction: string;
    prompt: string;
    media?: MediaAttachment;
    jsonSchema?: Record<string, unknown>;
  }): Promise<string> {
    const inputParts: Array<Record<string, unknown>> = [
      { type: "text", text: params.prompt },
    ];
    if (params.media) {
      inputParts.push({
        type: params.media.kind,
        data: params.media.dataBase64,
        mime_type: params.media.mimeType,
      });
    }

    const requestBody: Record<string, unknown> = {
      model: this.geminiModel,
      system_instruction: params.systemInstruction,
      input: inputParts,
      store: false,
    };

    if (params.jsonSchema) {
      requestBody.response_format = {
        type: "text",
        mime_type: "application/json",
        schema: params.jsonSchema,
      };
    }

    const resp = await fetch("https://generativelanguage.googleapis.com/v1/interactions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": this.geminiApiKey,
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(8_000),
    });

    if (!resp.ok) {
      const errBody = await resp.text();
      throw new Error(`Gemini Interactions HTTP ${resp.status}: ${errBody.slice(0, 200)}`);
    }

    const data = (await resp.json()) as GeminiInteractionResponse;
    const text = extractGeminiOutputText(data);
    if (!text) {
      throw new Error("Gemini returned empty output_text");
    }
    return text;
  }

  private async callOpenRouter(params: {
    systemInstruction: string;
    prompt: string;
    media?: MediaAttachment;
    jsonSchema?: Record<string, unknown>;
    maxTokens?: number;
    hasFallback?: boolean;
  }): Promise<string> {
    const userContent: Array<Record<string, unknown>> = [
      { type: "text", text: params.prompt },
    ];
    if (params.media && params.media.kind === "image") {
      userContent.push({
        type: "image_url",
        image_url: {
          url: `data:${params.media.mimeType};base64,${params.media.dataBase64}`,
        },
      });
    } else if (params.media && params.media.kind === "document") {
      userContent.push({
        type: "file",
        file: {
          filename: params.media.filename || "document.pdf",
          file_data: `data:${params.media.mimeType};base64,${params.media.dataBase64}`,
        },
      });
    }

    const systemContent = params.jsonSchema
      ? `${params.systemInstruction}\n\nRispondi ESCLUSIVAMENTE con un singolo oggetto JSON valido conforme a questo JSON Schema (nessun testo extra fuori dal JSON):\n${JSON.stringify(params.jsonSchema)}`
      : params.systemInstruction;

    const buildPayload = (useEnhancedOptions: boolean): Record<string, unknown> => {
      const payload: Record<string, unknown> = {
        model: this.openRouterModel,
        messages: [
          { role: "system", content: systemContent },
          { role: "user", content: userContent },
        ],
        temperature: 0.1,
      };

      const plugins: Array<Record<string, unknown>> = [];
      if (params.media?.kind === "document") {
        // Use cloudflare-ai explicitly so PDF parsing remains free instead of defaulting to paid mistral-ocr.
        plugins.push({ id: "file-parser", pdf: { engine: "cloudflare-ai" } });
      }
      if (useEnhancedOptions) {
        payload.max_tokens = 8192;
        if (params.jsonSchema) {
          plugins.push({ id: "response-healing" });
          payload.response_format = { type: "json_object" };
        }
      }
      if (plugins.length > 0) {
        payload.plugins = plugins;
      }

      return payload;
    };

    const sendRequest = (useEnhancedOptions: boolean, timeoutMs: number) =>
      fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.openRouterApiKey}`,
          "Content-Type": "application/json",
          "HTTP-Referer": "https://github.com/vladbragoi/ecoturni-bot",
          "X-Title": "EcoTurni Bot",
        },
        body: JSON.stringify(buildPayload(useEnhancedOptions)),
        signal: AbortSignal.timeout(timeoutMs),
      });

    for (const useEnhancedOptions of [true, false]) {
      const attempt = useEnhancedOptions ? 1 : 2;
      const timeoutMs =
        params.media?.kind === "document"
          ? params.hasFallback
            ? 15_000
            : useEnhancedOptions
              ? 25_000
              : 20_000
          : params.media?.kind === "image"
            ? params.hasFallback
              ? 8_000
              : useEnhancedOptions
                ? 10_000
                : 8_000
            : (params.maxTokens ?? 2048) >= 3000
              ? params.hasFallback
                ? 12_000
                : useEnhancedOptions
                  ? 18_000
                  : 14_000
              : params.hasFallback
                ? 7_000
                : useEnhancedOptions
                  ? 10_000
                  : 8_000;

      let data: {
        model?: string;
        choices?: Array<{
          finish_reason?: string | null;
          message?: { content?: unknown; reasoning?: unknown };
        }>;
      };
      try {
        const resp = await sendRequest(useEnhancedOptions, timeoutMs);
        if (!resp.ok) {
          const errBody = await resp.text();
          const isCompatStatus = resp.status === 400 || resp.status === 404;
          const isTransientStatus = resp.status === 429 || resp.status >= 500;
          if (
            useEnhancedOptions &&
            (isCompatStatus || (isTransientStatus && !params.hasFallback))
          ) {
            console.warn(
              JSON.stringify({
                message: "openrouter_retry_status",
                status: resp.status,
                body: errBody.slice(0, 150),
              })
            );
            continue;
          }
          throw new Error(`OpenRouter HTTP ${resp.status}: ${errBody.slice(0, 200)}`);
        }
        data = (await resp.json()) as typeof data;
      } catch (err) {
        const isTimeout =
          (err instanceof Error &&
            (err.name === "TimeoutError" || err.name === "AbortError")) ||
          /timeout|aborted/i.test(String(err));
        if (useEnhancedOptions && isTimeout && !params.hasFallback) {
          console.warn(
            JSON.stringify({
              message: "openrouter_retry_timeout",
              attempt,
              timeoutMs,
              hasMedia: Boolean(params.media),
              mediaKind: params.media?.kind ?? null,
            })
          );
          continue;
        }
        throw err;
      }

      const choice = data.choices?.[0];
      const content = extractOpenRouterContent(choice?.message?.content);
      if (!content) {
        console.warn(
          JSON.stringify({
            message: "openrouter_empty_content",
            attempt,
            requestedModel: this.openRouterModel,
            resolvedModel: data.model ?? null,
            finishReason: choice?.finish_reason ?? null,
            hasReasoning: Boolean(choice?.message?.reasoning),
          })
        );
        if (useEnhancedOptions) continue;
        throw new Error("OpenRouter returned empty content");
      }

      console.log(
        JSON.stringify({
          message: "openrouter_call_succeeded",
          attempt,
          requestedModel: this.openRouterModel,
          resolvedModel: data.model ?? null,
          finishReason: choice?.finish_reason ?? null,
          hasMedia: Boolean(params.media),
          mediaKind: params.media?.kind ?? null,
        })
      );

      return content;
    }

    throw new Error("OpenRouter returned empty content");
  }

  private async callWorkersAi(params: {
    systemInstruction: string;
    prompt: string;
    media?: MediaAttachment;
    jsonSchema?: Record<string, unknown>;
    maxTokens?: number;
  }): Promise<string> {
    const userContent: string | Array<Record<string, unknown>> =
      params.media?.kind === "image"
        ? [
            { type: "text", text: params.prompt },
            {
              type: "image_url",
              image_url: {
                url: `data:${params.media.mimeType};base64,${params.media.dataBase64}`,
              },
            },
          ]
        : params.prompt;

    const systemContent = params.jsonSchema
      ? `${params.systemInstruction}\n\nRispondi ESCLUSIVAMENTE con un singolo oggetto JSON valido conforme a questo JSON Schema (nessun testo extra fuori dal JSON):\n${JSON.stringify(params.jsonSchema)}`
      : params.systemInstruction;

    const isImage = params.media?.kind === "image";
    const models = isImage
      ? [...new Set([this.workersAiModel, this.workersAiFallbackModel])]
      : [...new Set([this.workersAiTextModel, this.workersAiFallbackModel])];
    const timeoutsMs = isImage
      ? [11_000, 8_000]
      : (params.maxTokens ?? 2048) >= 3000
        ? [18_000, 14_000]
        : [10_000, 8_000];
    let lastError: unknown;

    for (let i = 0; i < models.length; i++) {
      const model = models[i]!;
      const timeoutMs = timeoutsMs[i] ?? 8_000;
      const input: Record<string, unknown> = {
        messages: [
          { role: "system", content: systemContent },
          { role: "user", content: userContent },
        ],
        temperature: 0.1,
        max_tokens: params.maxTokens ?? 2048,
      };
      if (model.includes("gemma-4")) {
        input.reasoning_effort = "low";
      }

      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      try {
        const res = await Promise.race([
          this.workersAi!.run(model, input),
          new Promise<never>((_, reject) => {
            timeoutHandle = setTimeout(
              () =>
                reject(
                  new Error(`Workers AI (${model}) timed out after ${timeoutMs / 1000}s`)
                ),
              timeoutMs
            );
          }),
        ]);
        const content = extractWorkersAiContent(res);
        if (content) {
          console.log(
            JSON.stringify({
              message: "workers_ai_call_succeeded",
              model,
              hasMedia: Boolean(params.media),
              mediaKind: params.media?.kind ?? null,
            })
          );
          return content;
        }
        lastError = new Error(`Workers AI (${model}) returned empty content`);
        console.warn(
          JSON.stringify({
            message: "workers_ai_model_failed",
            model,
            error: "empty_content",
          })
        );
      } catch (err) {
        lastError = err;
        console.warn(
          JSON.stringify({
            message: "workers_ai_model_failed",
            model,
            error: err instanceof Error ? err.message : String(err),
          })
        );
      } finally {
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle);
        }
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error("Workers AI returned empty content");
  }

  private async convertDocumentToMarkdown(
    media: MediaAttachment
  ): Promise<string | null> {
    if (!this.workersAi?.toMarkdown) {
      return null;
    }
    const filename = media.filename || "document.pdf";
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      const bin = atob(media.dataBase64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
      }
      const blob = new Blob([bytes], {
        type: media.mimeType || "application/pdf",
      });
      const res = await Promise.race([
        this.workersAi.toMarkdown([{ name: filename, blob }]),
        new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(
            () => reject(new Error("Workers AI toMarkdown timed out after 8s")),
            8_000
          );
        }),
      ]);
      const entry = Array.isArray(res) ? res[0] : undefined;
      if (
        entry &&
        entry.format !== "error" &&
        typeof entry.data === "string" &&
        entry.data.trim().length >= 20
      ) {
        const markdown = entry.data.trim();
        console.log(
          JSON.stringify({
            message: "workers_ai_pdf_markdown_succeeded",
            filename,
            chars: markdown.length,
          })
        );
        return markdown.slice(0, 24_000);
      }
      console.warn(
        JSON.stringify({
          message: "workers_ai_pdf_markdown_failed",
          filename,
          error: entry?.error ?? "empty_markdown",
        })
      );
      return null;
    } catch (err) {
      console.warn(
        JSON.stringify({
          message: "workers_ai_pdf_markdown_failed",
          filename,
          error: err instanceof Error ? err.message : String(err),
        })
      );
      return null;
    } finally {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  private async emitTelemetry(event: LLMTelemetryEvent): Promise<void> {
    if (!this.onTelemetry) return;
    try {
      await this.onTelemetry(event);
    } catch {
      // Telemetry failures must never break LLM calls
    }
  }

  private async generate(params: {
    operation?: string;
    systemInstruction: string;
    prompt: string;
    media?: MediaAttachment;
    jsonSchema?: Record<string, unknown>;
    maxTokens?: number;
  }): Promise<string> {
    if (!this.isConfigured) {
      throw new Error(
        "No LLM provider configured (set OPENROUTER_API_KEY, Workers AI binding, or GEMINI_API_KEY)"
      );
    }

    const operation = params.operation ?? "llm_generate";
    const isDocument = params.media?.kind === "document";
    let effectivePrompt = params.prompt;
    let effectiveMedia = params.media;

    if (isDocument && params.media && this.workersAi?.toMarkdown) {
      const pdfMarkdown = await this.convertDocumentToMarkdown(params.media);
      if (pdfMarkdown) {
        effectivePrompt = `${params.prompt}\n\nContenuto estratto dal documento PDF:\n${pdfMarkdown}`;
        effectiveMedia = undefined;
      }
    }

    const orderedProviders = [...this.providerOrder].sort((a, b) => {
      const aDep = this.deprioritizedProviders.has(a) ? 1 : 0;
      const bDep = this.deprioritizedProviders.has(b) ? 1 : 0;
      return aDep - bDep;
    });

    const runnable: Array<{
      name: LLMProviderName;
      model: string;
      run: (hasFallback: boolean) => Promise<string>;
    }> = [];
    for (const provider of orderedProviders) {
      if (provider === "openrouter" && this.openRouterApiKey) {
        runnable.push({
          name: "openrouter",
          model: this.openRouterModel,
          run: (hasFallback) =>
            this.callOpenRouter({
              systemInstruction: params.systemInstruction,
              prompt: effectivePrompt,
              media: effectiveMedia,
              jsonSchema: params.jsonSchema,
              maxTokens: params.maxTokens,
              hasFallback,
            }),
        });
      } else if (
        provider === "workers_ai" &&
        this.workersAi &&
        effectiveMedia?.kind !== "document"
      ) {
        runnable.push({
          name: "workers_ai",
          model: effectiveMedia ? this.workersAiModel : this.workersAiTextModel,
          run: () =>
            this.callWorkersAi({
              systemInstruction: params.systemInstruction,
              prompt: effectivePrompt,
              media: effectiveMedia,
              jsonSchema: params.jsonSchema,
              maxTokens: params.maxTokens,
            }),
        });
      } else if (provider === "gemini" && this.geminiApiKey) {
        runnable.push({
          name: "gemini",
          model: this.geminiModel,
          run: () =>
            this.callGemini({
              systemInstruction: params.systemInstruction,
              prompt: params.prompt,
              media: params.media,
              jsonSchema: params.jsonSchema,
            }),
        });
      }
    }

    for (let i = 0; i < runnable.length; i++) {
      const step = runnable[i]!;
      const fallbackAvailable = i < runnable.length - 1;
      const startedAt = Date.now();
      try {
        const result = await step.run(fallbackAvailable);
        await this.emitTelemetry({
          operation,
          provider: step.name,
          model: step.model,
          status: "ok",
          latencyMs: Math.max(0, Date.now() - startedAt),
          errorCode: null,
        });
        return result;
      } catch (err) {
        const errorCode = sanitizeErrorCode(err);
        const msg = err instanceof Error ? err.message : String(err);
        if (errorCode === "timeout" || /HTTP (?:429|5\d\d)\b/.test(msg)) {
          this.deprioritizedProviders.add(step.name);
        }
        await this.emitTelemetry({
          operation,
          provider: step.name,
          model: step.model,
          status: errorCode === "timeout" ? "timeout" : "error",
          latencyMs: Math.max(0, Date.now() - startedAt),
          errorCode,
        });
        console.error(
          JSON.stringify({
            message: `${step.name}_call_failed`,
            error_code: errorCode,
            fallbackAvailable,
          })
        );
        if (!fallbackAvailable) throw err;
      }
    }

    throw new Error("No LLM provider available for this request");
  }

  async parseCensusReply(params: {
    senderName: string;
    messageText: string;
    otherMemberNames: string[];
    media?: MediaAttachment;
  }): Promise<ParsedCensusReply> {
    const systemInstruction =
      "Sei l'assistente di censimento condominiale EcoTurni. " +
      "Devi capire dal messaggio di un condomino se partecipa ai turni di esposizione bidoni, " +
      "se condivide l'appartamento/nucleo familiare con altri membri del gruppo (es. partner, coniuge, coinquilino), " +
      "un'eventuale etichetta del nucleo (es. 'Famiglia Rossi' o 'Int. 4'), e se e il referente principale. " +
      "Rispondi ESCLUSIVAMENTE con JSON conforme allo schema.";

    const prompt = [
      `Mittente: ${params.senderName}`,
      `Altri membri noti del gruppo: ${params.otherMemberNames.join(", ") || "(nessuno)"}`,
      `Messaggio del condomino: "${params.messageText}"`,
      "Regole:",
      "- Se dice che non abita li, e anziano/esentato, non partecipa piu o vuole essere rimosso/tolto/escluso dal calendario o dai turni: participates=false, understood=true.",
      "- Se dice che partecipa da solo: participates=true, sharedWithNames=[], understood=true.",
      "- Se nomina un familiare/partner/coinquilino con cui condivide un unico turno: participates=true, sharedWithNames=[...], isPrimaryContact=true salvo che indichi esplicitamente che se ne occupa solo l'altro.",
      "- Se il messaggio e ambiguo, imposta understood=false e scrivi una breve clarificationQuestion in italiano.",
    ].join("\n");

    const raw = await this.generate({
      operation: "parse_census_reply",
      systemInstruction,
      prompt,
      media: params.media,
      jsonSchema: CENSUS_JSON_SCHEMA,
    });
    return validateCensusReply(extractJsonObject(raw));
  }

  async extractMunicipalSchedule(params: {
    messageText: string;
    currentYear: number;
    media?: MediaAttachment;
  }): Promise<ExtractedMunicipalSchedule> {
    const systemInstruction =
      "Sei un estrattore strutturato di calendari comunali della raccolta rifiuti porta a porta in Italia. " +
      "Estrai con estrema precisione: nome del Comune, regole settimanali (weekday: 0=Lunedi .. 6=Domenica, " +
      "frequency: 'weekly' | 'biweekly_even' | 'biweekly_odd'), eventuali eccezioni/festivita in formato YYYY-MM-DD, " +
      "e un riepilogo testuale chiaro delle regole di conferimento (wasteRulesSummary). " +
      "Rispondi ESCLUSIVAMENTE in JSON conforme allo schema.";

    const prompt = [
      `Anno di riferimento: ${params.currentYear}`,
      `Testo fornito dal gruppo: "${params.messageText || "(vedi allegato)"}"`,
      "Mappatura weekday obbligatoria: 0=Lunedi, 1=Martedi, 2=Mercoledi, 3=Giovedi, 4=Venerdi, 5=Sabato, 6=Domenica.",
      "Se una frazione passa ogni 2 settimane nelle settimane pari usa 'biweekly_even', dispari 'biweekly_odd', altrimenti 'weekly'.",
      "Per le festivita soppresse imposta movedToDate=null; per quelle spostate imposta movedToDate='YYYY-MM-DD'.",
    ].join("\n");

    const raw = await this.generate({
      operation: "extract_municipal_schedule",
      systemInstruction,
      prompt,
      media: params.media,
      jsonSchema: SCHEDULE_JSON_SCHEMA,
    });
    return validateMunicipalSchedule(extractJsonObject(raw));
  }

  async extractExistingCalendar(params: {
    messageText: string;
    currentYear: number;
    todayIso: string;
    existingRulesSummary?: string[];
    media?: MediaAttachment;
  }): Promise<ExtractedExistingCalendar> {
    const systemInstruction =
      "Sei un estrattore strutturato di calendari condominiali ESISTENTI della raccolta rifiuti in Italia. " +
      "Devi copiare ESATTAMENTE le assegnazioni presenti (senza ricalcolare o riordinare i nuclei). " +
      "Estrai: " +
      "1) municipality (se presente, altrimenti null); " +
      "2) households: elenco ORDINATO e senza duplicati dei nomi di condomini/nuclei cosi come compaiono nel calendario; " +
      "3) explicitShifts: se il calendario indica date esatte + bidoni/frazioni + nucleo/condomino, copiali 1:1 con shiftDate in formato YYYY-MM-DD; " +
      "4) weeklyAssignments: se il calendario assegna intere settimane a un nucleo (es. 'Dal 05/01 al 11/01: Fam. Rossi' o 'Settimana 1: Int. 2'), inserisci weekStartDate in YYYY-MM-DD (il lunedi o data iniziale della settimana) e householdLabel; " +
      "5) rules e holidays: solo se sul foglio compaiono anche i giorni fissi di raccolta del Comune o eccezioni/festivita, altrimenti lascia array vuoti []. " +
      "Risolvi le date senza anno in base a todayIso/currentYear (es. se todayIso e fine dicembre 2026 e vedi '05/01', usa '2027-01-05'). " +
      "L'input puo includere una tabella Markdown estratta da un PDF (colonne con date/settimane, bidoni e nomi dei condomini/nuclei): estrai TUTTE le righe con date/settimane e nomi esattamente come riportate. " +
      "Rispondi ESCLUSIVAMENTE in JSON conforme allo schema.";

    const prompt = [
      `Data di oggi (riferimento): ${params.todayIso} (anno corrente: ${params.currentYear})`,
      params.existingRulesSummary && params.existingRulesSummary.length > 0
        ? `Regole comunali gia salvate nel gruppo: ${params.existingRulesSummary.join(" | ")}`
        : "Regole comunali gia salvate nel gruppo: (nessuna)",
      `Testo fornito dal gruppo: "${params.messageText || "(vedi allegato)"}"`,
      "Mappatura weekday obbligatoria per eventuali rules: 0=Lunedi, 1=Martedi, 2=Mercoledi, 3=Giovedi, 4=Venerdi, 5=Sabato, 6=Domenica.",
      "Non inventare turni o nomi non presenti nel testo o nell'allegato.",
    ].join("\n");

    const raw = await this.generate({
      operation: "extract_existing_calendar",
      systemInstruction,
      prompt,
      media: params.media,
      jsonSchema: EXISTING_CALENDAR_JSON_SCHEMA,
      maxTokens: 4096,
    });
    return validateExistingCalendar(extractJsonObject(raw));
  }

  async extractWasteRegulation(params: {
    messageText: string;
    media?: MediaAttachment;
  }): Promise<ParsedWasteRegulation> {
    const systemInstruction =
      "Sei un estrattore strutturato di regolamenti e dizionari della raccolta differenziata comunale in Italia. " +
      "Estrai il nome del Comune/gestore (se presente, altrimenti null) e un riepilogo strutturato e sintetico in italiano " +
      "(massimo circa 3500 caratteri) organizzato per frazione (Carta, Plastica/Metalli, Umido, Vetro, Secco, Raccolte speciali/Ecocentro), " +
      "includendo esplicitamente le eccezioni locali e gli oggetti dubbi (es. tubetto dentifricio, bicchieri di carta/vetro, posate, scontrini, Tetra Pak). " +
      "Rispondi ESCLUSIVAMENTE in JSON conforme allo schema.";

    const prompt = [
      `Testo o indicazione dell'utente: "${params.messageText || "(vedi allegato)"}"`,
      "Se nell'allegato ci sono regole specifiche o differenze rispetto allo standard nazionale, evidenziale chiaramente nel campo wasteRulesSummary.",
    ].join("\n");

    const raw = await this.generate({
      operation: "extract_waste_regulation",
      systemInstruction,
      prompt,
      media: params.media,
      jsonSchema: REGULATION_JSON_SCHEMA,
    });
    return validateWasteRegulation(extractJsonObject(raw));
  }

  async summarizeWasteRegulation(params: {
    municipality: string | null;
    wasteRulesText: string;
  }): Promise<string> {
    const systemInstruction =
      "Sei EcoTurni, assistente AI per la raccolta differenziata condominiale in Italia. " +
      "Sintetizza il regolamento comunale fornito in una scheda pratica completa in italiano (massimo 1800 caratteri totali), " +
      "includendo TUTTE le frazioni presenti (inclusa la sezione 'Raccolte dedicate', Isole Ecologiche con indirizzi/orari e contatti/sito ufficiale/numero verde se presenti) " +
      "e le principali eccezioni locali ('NO: ...'). " +
      "Usa esattamente una riga compatta per frazione nel formato '• *Nome frazione*: ...' e lascia una riga vuota tra le frazioni principali e la sezione raccolte dedicate / Isole Ecologiche / contatti ufficiali per leggibilita su smartphone. " +
      "NON usare doppi asterischi (**), NON usare titoli con #, NON usare elenchi con '* ' o '- ' e NON usare underscore (_). " +
      "Non inventare regole, URL, indirizzi, orari o contatti non presenti nel testo.";

    const prompt = [
      `Comune: ${params.municipality ?? "Non specificato"}`,
      `Regolamento completo:\n${params.wasteRulesText}`,
    ].join("\n\n");

    return this.generate({
      operation: "summarize_waste_regulation",
      systemInstruction,
      prompt,
      maxTokens: 900,
    });
  }

  async classifyWasteItem(params: {
    queryText: string;
    municipality: string | null;
    wasteRulesText: string | null;
    streetMatchesText?: string | null;
    media?: MediaAttachment;
    isPrivateChat?: boolean;
  }): Promise<string> {
    const mediaInstruction = params.media
      ? " E presente una foto: leggi anche eventuali simboli o diciture di smaltimento sull'etichetta (es. codici materiale o 'Raccolta Plastica/Carta/Alluminio') e combinali con il regolamento del comune."
      : "";
    const streetInstruction =
      " Se e presente la sezione 'Stradario ufficiale salvato', usala come fonte prioritaria per indicare con precisione Circoscrizione, Zona, giorni di raccolta porta a porta, orari di esposizione ed eventuali tratti/civici della via richiesta. Non invitare mai l'utente a 'inserire il proprio indirizzo sul sito' se nel regolamento non e indicato un motore di ricerca per indirizzo.";
    const privateChatInstruction = params.isPrivateChat
      ? " Sei in chat privata: non menzionare mai nomi di condomini o gruppi configurati."
      : "";
    const systemInstruction =
      "Sei EcoTurni, assistente AI per la raccolta differenziata condominiale in Italia. " +
      "Rispondi in modo chiaro, ordinato e leggibile su smartphone in italiano (o nella lingua dell'utente), " +
      "sia per domande su dove conferire un rifiuto sia per informazioni sui servizi e sulle regole del Comune/gestore locale (modalita di raccolta porta a porta, calendari/giorni per circoscrizione o quartiere, bidoni condominiali gratuiti, cassonetti ad accesso controllato, tessera/app, divieto sacchi neri, sanzioni e obblighi del regolamento comunale, indirizzi e orari di isole ecologiche/ecocentri, ecosportello, ecomobile, ritiro ingombranti, servizio sfalci, sito e numeri verdi). " +
      "Formattazione obbligatoria per Telegram:\n" +
      "- Prima riga: emoji pertinente + titolo breve in *grassetto* (es. '♻️ *Dove buttare le batterie*' oppure '📍 *Orari Isole Ecologiche*').\n" +
      "- Riga vuota, poi elenco puntato con '• ' (un punto per voce, sede o categoria) mettendo in *grassetto* le info chiave (bidone, nome sede/indirizzo, fasce orarie, eccezioni 'NO: ...', numeri verdi).\n" +
      "- Se ci sono 2 o piu sedi o categorie, lascia una riga vuota tra i blocchi.\n" +
      "- Riga vuota finale con eventuale nota breve e contatti/URL completi ('https://...') se presenti nel regolamento salvato. Usa italiano corretto (es. 'chiama il numero verde ...', mai 'il 800...').\n" +
      "- Usa SOLO grassetto singolo *testo* (mai **testo**), mai titoli #, mai tabelle Markdown, mai elenchi con '- ' o '* '. Massimo ~12 righe ariose.\n" +
      "Dai sempre priorita assoluta al regolamento locale salvato. Se il regolamento locale non specifica un dettaglio sul conferimento di un oggetto, " +
      "applica le buone pratiche standard italiane avvisando brevemente di verificare in caso di dubbi. " +
      "NON inventare MAI siti web/URL, indirizzi, orari di apertura, email o numeri di telefono che non siano presenti nel regolamento locale salvato: " +
      "se un dato specifico (es. orario o URL) manca, dillo chiaramente senza indovinarlo." +
      mediaInstruction +
      streetInstruction +
      privateChatInstruction;

    const prompt = [
      params.isPrivateChat
        ? `Comune di riferimento: ${params.municipality ?? "Non specificato"}`
        : `Comune del condominio: ${params.municipality ?? "Non specificato"}`,
      `Regolamento locale salvato:\n${params.wasteRulesText ?? "(Nessun regolamento caricato)"}`,
      params.streetMatchesText?.trim()
        ? `Stradario ufficiale salvato (vie corrispondenti alla richiesta):\n${params.streetMatchesText.trim()}`
        : "",
      params.isPrivateChat
        ? `Richiesta utente: "${params.queryText || "Dove devo buttare l'oggetto mostrato nell'immagine?"}"`
        : `Richiesta del condomino: "${params.queryText || "Dove devo buttare l'oggetto mostrato nell'immagine?"}"`,
    ]
      .filter(Boolean)
      .join("\n\n");

    return this.generate({
      operation: "classify_waste_item",
      systemInstruction,
      prompt,
      media: params.media,
    });
  }

  async parseUserIntent(params: {
    messageText: string;
    replyToText?: string;
    hasMedia: boolean;
    mediaKind?: MediaAttachment["kind"];
    hasPendingSwapForUser: boolean;
    context?: UserIntentContext;
    media?: MediaAttachment;
  }): Promise<ParsedUserIntent> {
    const isPrivateChat = Boolean(params.context?.isPrivateChat);
    const systemInstruction =
      "Sei EcoTurni, assistente condominiale naturale. " +
      "Classifica l'intento del messaggio scegliendo l'azione corretta in JSON. " +
      "Non inventare mai date o turni: per turni usa sempre gli intenti dedicati (today_shift, next_shift, my_next_shift, upcoming_shifts). " +
      "Se l'utente chiede di essere rimosso, tolto, escluso dal calendario/turni o di aggiungersi/partecipare/cambiare/collegare il PROPRIO nucleo (es. 'vladislav bragoi sono io', 'partecipo come Vladislav Bragoi'), usa SEMPRE census_update (anche se onboardingState='active'; NON rifiutare mai queste richieste in chat) e imposta senderHouseholdHint se cita un nome di activeHouseholds. " +
      "Se chiede di aggiungere manualmente al calendario un ALTRO condomino o nucleo (anche non presente nel gruppo), usa SEMPRE add_external_household con il nome in targetHouseholdHint. " +
      "Se chiede di rimuovere/togliere dal calendario un ALTRO nucleo/condomino, usa SEMPRE remove_household con il nome in targetHouseholdHint. " +
      "Se l'utente dice che si e scambiato con qualcuno o che fara il turno al posto di qualcuno (es. 'vladislav bragoi sono io. Mi sono scambiato con Gino Trentini' oppure 'tocchera a me (vladislav bragoi) al posto di Gino Trentini'), usa SEMPRE request_swap, imposta targetHouseholdHint all'altro nucleo, imposta senderHouseholdHint al proprio nucleo se nominato, e imposta swapMode='takeover' per sostituzioni a senso unico ('al posto di', 'faccio io il turno di', 'sostituisco') oppure 'swap' per scambi. " +
      "Se l'utente invia o chiede di importare/copiare un calendario condominiale esistente con nomi di condomini/nuclei e turni o settimane gia assegnate (da testo, foto o PDF), usa SEMPRE import_calendar (distinto da municipal_schedule, che riguarda solo i giorni/bidoni del Comune senza assegnazioni ai condomini). " +
      "Usa help SOLO se l'utente chiede esplicitamente cosa sai fare o l'elenco dei comandi. " +
      "Per saluti, ringraziamenti o domande su come funziona EcoTurni, durata del calendario attuale, aggiornamenti automatici, generazione turni o promemoria (es. orario promemoria, comune configurato), " +
      "usa chat e scrivi una conversationalReply precisa, chiara e basata ESCLUSIVAMENTE sui dati in 'Contesto gruppo' e 'Funzionamento reale di EcoTurni': non dire mai 'non ho informazioni' se il dato e nel contesto e non inventare sincronizzazioni automatiche con il Comune. " +
      "Per conversationalReply su Telegram usa formattazione ariosa da smartphone: breve intestazione con emoji e *grassetto*, riga vuota ed elenco puntato con '• ' quando elenchi piu elementi (es. nuclei condominiali, regole, orari), evitando muri di testo; usa solo *grassetto* singolo (mai ** o #)." +
      (isPrivateChat
        ? " MODALITA CHAT PRIVATA (PRIVACY OBBLIGATORIA): sei in una conversazione privata 1-a-1 con l'utente, NON in un gruppo condominiale. NON devi MAI fornire, confermare o modificare informazioni su condomini, gruppi configurati, quanti condomini/gruppi gestisci, nomi di gruppi/nuclei/condomini, turni, calendario o configurazioni di gruppo. Se l'utente chiede di impostare, cambiare o vedere il PROPRIO comune personale per la chat privata (es. 'imposta il comune a Verona', 'cambia comune in Milano', 'il mio comune e Roma', 'sono di Bologna'), usa update_municipality estraendo il nome in municipalityName (se chiede di rimuoverlo usa 'reset'). ATTENZIONE: le domande pubbliche sulle regole o sui servizi del Comune/gestore locale (es. 'come funzionano i bidoni condominiali AMIA?', 'qual e il calendario porta a porta in 4a circoscrizione?', 'quali sono le regole su tessera, sacchi neri o sanzioni del regolamento comunale?') e le domande su quando passa la raccolta comunale in una via/indirizzo/zona (es. 'Abito in via X, quando passano per il ritiro porta a porta?', 'Quando passa la plastica in via Y?') NON sono dati privati di gruppo e vanno SEMPRE classificate come waste_question, MAI come next_shift o upcoming_shifts. Se invece l'utente chiede informazioni su condomini specifici, gruppi configurati, nuclei, turni, calendario condominiale o sul comune configurato in un gruppo/condominio (es. 'quanti condomini hai configurati?', 'quali gruppi gestisci?', 'chi e di turno?', 'che comune e impostato nel condominio?'), classifica l'intento come uno degli intenti di gruppo dedicati (es. census_status, upcoming_shifts, today_shift, show_calendar_link) cosi verra bloccato in modo deterministico, oppure se usi chat rispondi chiaramente che per privacy in chat privata non puoi fornire informazioni su condomini o gruppi configurati e invitalo a scrivere nel gruppo condominiale. In chat privata puoi rispondere solo a domande generiche su come funziona EcoTurni, saluti, gestione del comune personale (update_municipality), oppure domande sulla raccolta differenziata e sui servizi pubblici comunali (waste_question, regulation_summary, regulation_full, year_recap)."
        : " ISOLAMENTO MULTI-GRUPPO (PRIVACY OBBLIGATORIA): hai accesso ESCLUSIVAMENTE ai dati di questo singolo gruppo/condominio/scala. NON puoi mai consultare, citare o confermare l'esistenza, il numero o i dati di altri gruppi, condomini, scale o comuni configurati nel bot. Se qualcuno chiede informazioni su altri condomini/gruppi/scale, rispondi chiaramente che per privacy ogni gruppo e isolato e puoi fornire informazioni solo su questo gruppo.");

    const contextLines = params.context
      ? isPrivateChat
        ? [
            `Contesto chat privata (1-a-1 con il bot):`,
            `- Data di oggi: ${params.context.todayLabel} (${params.context.todayIso}, fuso ${params.context.timezone})`,
            `- Modalita: chat privata diretta (nessun accesso a dati di condomini o gruppi configurati)`,
            `- Mittente: ${params.context.senderName}`,
            `- Regolamento rifiuti disponibile per consultazione: ${params.context.hasWasteRules ? "si" : "no"}`,
            `Funzionamento reale di EcoTurni:`,
            `- Generazione turni: 100% deterministica (non AI), rotazione settimanale equa (1 settimana = 1 nucleo familiare tra i soli nuclei partecipanti; coppie/famiglie nello stesso nucleo fanno 1 solo turno) seguendo le regole del Comune configurate nel gruppo.`,
            `- Privacy in chat privata: in chat diretta EcoTurni non accede ne risponde con dati di condomini o gruppi configurati; tutte le informazioni e modifiche condominiali sono disponibili solo scrivendo nel gruppo del condominio.`,
          ]
        : [
            `Contesto gruppo:`,
            `- Data di oggi: ${params.context.todayLabel} (${params.context.todayIso}, fuso ${params.context.timezone})`,
            `- Gruppo: ${params.context.groupName}`,
            `- Comune: ${params.context.municipality ?? "Non configurato"}`,
            `- Orario promemoria: ${params.context.reminderTime}`,
            `- Stato onboarding: ${params.context.onboardingState}`,
            `- Regolamento rifiuti presente: ${params.context.hasWasteRules ? "si" : "no"}`,
            `- Modifica in attesa di conferma: ${params.context.pendingActionSummary ?? "nessuna"}`,
            `- Mittente: ${params.context.senderName} (nucleo: ${params.context.senderHouseholdLabel ?? "non assegnato"})`,
            `- Nuclei attivi: ${params.context.activeHouseholds.join(", ") || "(nessuno)"}`,
            params.context.calendarCoverageSummary
              ? `- Copertura calendario attuale: ${params.context.calendarCoverageSummary}`
              : "",
            params.context.collectionRulesSummary &&
            params.context.collectionRulesSummary.length > 0
              ? `- Regole raccolta configurate: ${params.context.collectionRulesSummary.join(" | ")}`
              : "",
            `- Prossimi turni noti: ${params.context.upcomingShiftsSummary.join(" | ") || "(nessuno)"}`,
            `Funzionamento reale di EcoTurni:`,
            `- Generazione turni: 100% deterministica (non AI), rotazione settimanale equa (1 settimana = 1 nucleo familiare tra i soli nuclei partecipanti; coppie/famiglie nello stesso nucleo fanno 1 solo turno) seguendo le regole configurate del Comune (settimanali, settimane ISO pari/dispari e festivita salvate).`,
            `- Durata e rinnovo automatico: alla configurazione iniziale genera almeno 16 settimane (o 2 settimane per nucleo). Un controllo automatico gira ogni 15 minuti e, quando restano meno di 21 giorni di turni programmati, estende automaticamente il calendario aggiungendo almeno 12 nuove settimane (continuando dal nucleo successivo in rotazione) e invia un avviso nel gruppo con i link aggiornati.`,
            `- Aggiornamenti: scambi turno, aggiunte/rimozioni di partecipanti o riconfigurazioni confermate aggiornano subito il database, la pagina web (cache 1 min) e il feed .ics (cache 5 min; Google/Apple Calendar ricaricano l'abbonamento .ics periodicamente). EcoTurni NON scarica da solo cambi di calendario dal Comune: se il Comune cambia giorni/volantino, basta inviare il nuovo PDF/foto o testo in chat e confermare.`,
            `- Promemoria: controllati ogni 15 minuti; nei giorni con raccolta prevista, a partire dall'orario promemoria configurato (${params.context.reminderTime}, fuso ${params.context.timezone}), EcoTurni invia un promemoria nel gruppo taggando i referenti del nucleo di turno (una volta al giorno).`,
            `- Condomini esterni al gruppo: possono partecipare alla rotazione aggiungendoli manualmente (in linguaggio naturale o con /nuclei aggiungi <nome> e /nuclei rimuovi <nome>, sempre previa conferma); compaiono nel calendario web/PDF e nel feed .ics, e nei promemoria sono indicati come esterni al gruppo.`,
            `- Importazione calendario esistente: e possibile copiare esattamente un calendario condominiale gia pronto (date/bidoni o settimane assegnate ai nuclei) tramite /importa o linguaggio naturale (da testo, foto o PDF), anche senza membri presenti nel gruppo, sempre previa conferma.`,
          ].filter(Boolean)
      : [];

    const prompt = [
      ...contextLines,
      params.replyToText ? `Messaggio citato in risposta: "${params.replyToText}"` : "",
      `Messaggio: "${params.messageText}"`,
      `Allegato presente: ${params.hasMedia ? params.mediaKind ?? "media" : "nessuno"}`,
      `Utente ha una proposta di scambio turno in attesa: ${params.hasPendingSwapForUser ? "si" : "no"}`,
      "Intenti disponibili:",
      "- today_shift: chiede chi e di turno oggi",
      "- next_shift: chiede a chi tocca il prossimo turno, quando e la prossima raccolta, quando passa un certo bidone (imposta binFilter es. 'plastica'/'carta'/'umido'/'vetro'/'secco'), o chi espone un giorno specifico (imposta targetDateIso='YYYY-MM-DD' calcolato rispetto a todayIso) (SOLO per turni/raccolte del condominio nel gruppo; in chat privata per vie/indirizzi/ritiro porta a porta comunale usa sempre waste_question)",
      "- my_next_shift: chiede specificamente quando tocca a lui/lei ('quando tocca a me?')",
      "- upcoming_shifts: chiede la lista dei prossimi turni, della settimana o del mese (opzionalmente con binFilter)",
      "- show_calendar_link: chiede il calendario completo, link web, PDF o feed .ics",
      "- mark_done: avvisa di aver gia portato fuori il bidone / completato il turno",
      "- request_swap: chiede di scambiare/spostare il proprio turno o sostituire un altro nucleo (es. 'sono via settimana prossima, scambio con Mario', 'vladislav bragoi sono io. Mi sono scambiato con Gino Trentini', 'tocchera a me (vladislav bragoi) al posto di Gino Trentini'); estrai targetHouseholdHint (altro nucleo), senderHouseholdHint (proprio nucleo se citato), e swapMode ('takeover' per sostituzioni a senso unico o 'swap' per scambi)",
      "- accept_swap: accetta una proposta di scambio in attesa (solo se 'Utente ha una proposta di scambio turno in attesa' e 'si')",
      "- reject_swap: rifiuta una proposta di scambio in attesa (solo se 'Utente ha una proposta di scambio turno in attesa' e 'si')",
      "- confirm_action: conferma una modifica in attesa (calendario, scambio/sostituzione turno, aggiunta/rimozione nucleo, importazione, regolamento, comune o riavvio censimento) quando 'Modifica in attesa di conferma' NON e 'nessuna' (es. 'si', 'confermo', 'ok procedi', 'salva', 'va bene')",
      "- cancel_action: annulla/scarta una modifica in attesa quando 'Modifica in attesa di conferma' NON e 'nessuna' (es. 'annulla', 'no lascia stare', 'non modificare', 'ferma')",
      "- waste_question: chiede dove buttare un oggetto specifico, invia foto di un rifiuto, OPPURE chiede informazioni sulle regole e sui servizi rifiuti del Comune/gestore locale (giorni/orari di passaggio porta a porta per una specifica via, indirizzo, zona o circoscrizione, modalita di raccolta porta a porta, calendari/giorni comunali per circoscrizione o quartiere, regole generali per richiedere/usare i bidoni condominiali del gestore, cassonetti ad accesso controllato, tessera/ecosportello, divieto sacchi neri, sanzioni del regolamento comunale, indirizzi/orari di isole ecologiche o ecocentri, ecomobile, ritiro ingombranti, sfalci, numeri verdi, app o sito ufficiale; mantieni sempre eventuale nome della via/indirizzo/zona in wasteItemQuery; NON usare regulation_summary, show_calendar_link, next_shift o chat per queste domande)",
      "- regulation_summary: chiede di vedere o riassumere il regolamento rifiuti del comune",
      "- regulation_full: chiede esplicitamente tutto il regolamento completo/integrale",
      "- update_regulation: chiede di salvare/aggiornare il testo del regolamento rifiuti (estrai il testo in regulationText)",
      "- update_municipality: chiede di impostare o cambiare il comune del condominio (estrai il nome in municipalityName)",
      "- census_status: chiede chi partecipa, l'elenco dei nuclei o lo stato del censimento",
      "- start_census: chiede di avviare o riprendere il censimento del gruppo",
      "- census_update: chiede per SE STESSO di essere rimosso/tolto/escluso dal calendario o dai turni, non partecipare piu, dichiararsi esentato, partecipare ai turni, aggiungersi al calendario, cambiare il proprio nucleo/coinquilini o collegare il proprio account a un nucleo esistente (es. 'vladislav bragoi sono io', 'partecipo come Vladislav Bragoi' -> imposta senderHouseholdHint; valido in QUALSIASI stato, anche se onboardingState='active'; NON usare chat per queste richieste)",
      "- add_external_household: chiede di aggiungere manualmente al calendario/rotazione un ALTRO condomino o nucleo familiare (anche non presente nel gruppo, es. 'aggiungi Famiglia Rossi al calendario', 'inserisci il Sig. Bianchi (Int. 3) nei turni'); estrai il nome/etichetta esatta in targetHouseholdHint",
      "- remove_household: chiede di rimuovere/togliere dal calendario o dai turni un ALTRO nucleo/condomino (es. 'rimuovi Famiglia Rossi dal calendario', 'togli Sig. Bianchi dai turni'); estrai il nome/etichetta in targetHouseholdHint",
      "- municipal_schedule: invia o aggiorna giorni/bidoni/volantino del calendario comunale (senza nomi di condomini)",
      "- import_calendar: importa/copia un calendario condominiale esistente con nomi di condomini/nuclei e turni/settimane gia assegnati (da testo, foto o PDF)",
      "- confirm_schedule: alias di confirm_action per confermare il calendario comunale proposto",
      "- year_recap: chiede il proprio riepilogo personale o le statistiche dell'anno (es. 'com'e andato il mio 2026?', 'riepilogo dell'anno', 'le mie statistiche 2026'; imposta recapYear all'anno richiesto se specificato, altrimenti null)",
      "- help: SOLO se chiede esplicitamente cosa sa fare il bot o la lista comandi",
      "- chat: saluti, ringraziamenti o domande generiche sul gruppo/orari/comune/funzionamento di EcoTurni (fornisci conversationalReply precisa, chiara, formattata in modo arioso per Telegram con emoji, *grassetto* e '• ' per elenchi, basata sui dati reali forniti)",
      "- unknown: altro non classificabile (fornisci conversationalReply breve e cortese in italiano)",
    ]
      .filter(Boolean)
      .join("\n");

    const raw = await this.generate({
      operation: "parse_user_intent",
      systemInstruction,
      prompt,
      media: params.media,
      jsonSchema: INTENT_JSON_SCHEMA,
      maxTokens: 700,
    });
    return validateUserIntent(extractJsonObject(raw));
  }
}
