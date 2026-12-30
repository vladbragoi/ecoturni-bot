import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FreeLLMRouter,
  parseProviderOrder,
  resetProviderCircuitBreakerForTests,
} from "../src/llm/router.js";

describe("FreeLLMRouter OpenRouter PDF and fallback behavior", () => {
  beforeEach(() => {
    resetProviderCircuitBreakerForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("falls back from Gemini HTTP 402 to OpenRouter with free cloudflare-ai PDF parsing", async () => {
    const capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      capturedRequests.push({ url, body });

      if (url.includes("generativelanguage.googleapis.com")) {
        return new Response(
          JSON.stringify({
            error: { message: "Your prepayment credits are depleted." },
          }),
          { status: 402, headers: { "Content-Type": "application/json" } }
        );
      }

      return new Response(
        JSON.stringify({
          model: "meta-llama/llama-3.3-70b-instruct:free",
          choices: [
            {
              message: {
                content: JSON.stringify({
                  municipality: "Comune Test",
                  rules: [
                    { weekday: 0, binName: "Umido", frequency: "weekly", notes: null },
                  ],
                  holidays: [],
                  wasteRulesSummary: "Umido lunedi",
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const router = new FreeLLMRouter({
      geminiApiKey: "test-gemini-key",
      openRouterApiKey: "test-openrouter-key",
      openRouterModel: "openrouter/free",
      providerOrder: ["gemini", "openrouter"],
    });

    const schedule = await router.extractMunicipalSchedule({
      messageText: "Ecco il calendario",
      currentYear: 2026,
      media: {
        kind: "document",
        mimeType: "application/pdf",
        dataBase64: "JVBERi0xLjQK",
        filename: "calendario.pdf",
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const orReq = capturedRequests[1]!;
    expect(orReq.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(orReq.body.model).toBe("openrouter/free");
    expect(orReq.body.max_tokens).toBe(4096);
    expect(orReq.body.reasoning).toBeUndefined();
    expect(orReq.body.response_format).toEqual({ type: "json_object" });
    expect(orReq.body.plugins).toEqual([
      { id: "file-parser", pdf: { engine: "cloudflare-ai" } },
      { id: "response-healing" },
    ]);

    const messages = orReq.body.messages as Array<{ role: string; content: unknown }>;
    expect(messages[0]?.role).toBe("system");
    expect(String(messages[0]?.content)).toContain("municipality");
    expect(messages[1]?.content).toEqual([
      expect.objectContaining({ type: "text" }),
      {
        type: "file",
        file: {
          filename: "calendario.pdf",
          file_data: "data:application/pdf;base64,JVBERi0xLjQK",
        },
      },
    ]);

    expect(schedule).toEqual({
      municipality: "Comune Test",
      rules: [{ weekday: 0, binName: "Umido", frequency: "weekly", notes: null }],
      holidays: [],
      wasteRulesSummary: "Umido lunedi",
    });
  });

  it("retries OpenRouter without response_format/response-healing on HTTP 400 while preserving file-parser", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      capturedBodies.push(body);

      if (capturedBodies.length === 1) {
        return new Response("No endpoints found supporting response_format", {
          status: 400,
        });
      }

      return new Response(
        JSON.stringify({
          model: "google/gemma-3-27b-it:free",
          choices: [
            {
              message: {
                content: [
                  "```json",
                  JSON.stringify({
                    municipality: "Comune Retry",
                    rules: [
                      { weekday: 2, binName: "Carta", frequency: "weekly", notes: null },
                    ],
                    holidays: [],
                    wasteRulesSummary: "Carta mercoledi",
                  }),
                  "```",
                ].join("\n"),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const router = new FreeLLMRouter({
      openRouterApiKey: "test-openrouter-key",
    });

    const schedule = await router.extractMunicipalSchedule({
      messageText: "",
      currentYear: 2026,
      media: {
        kind: "document",
        mimeType: "application/pdf",
        dataBase64: "JVBERi0xLjQK",
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(capturedBodies[0]?.max_tokens).toBe(4096);
    expect(capturedBodies[0]?.reasoning).toBeUndefined();
    expect(capturedBodies[0]?.response_format).toEqual({ type: "json_object" });
    expect(capturedBodies[0]?.plugins).toEqual([
      { id: "file-parser", pdf: { engine: "cloudflare-ai" } },
      { id: "response-healing" },
    ]);
    expect(capturedBodies[1]?.max_tokens).toBe(4096);
    expect(capturedBodies[1]?.reasoning).toBeUndefined();
    expect(capturedBodies[1]?.response_format).toBeUndefined();
    expect(capturedBodies[1]?.plugins).toEqual([
      { id: "file-parser", pdf: { engine: "cloudflare-ai" } },
    ]);
    expect(schedule.municipality).toBe("Comune Retry");
  });

  it("retries OpenRouter when the first HTTP 200 response has empty content", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      capturedBodies.push(body);

      if (capturedBodies.length === 1) {
        return new Response(
          JSON.stringify({
            model: "nvidia/nemotron-3.5-super-vl:free",
            choices: [
              {
                finish_reason: "length",
                message: {
                  content: "",
                  reasoning: "Hidden reasoning consumed the token budget...",
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      return new Response(
        JSON.stringify({
          model: "google/gemma-3-27b-it:free",
          choices: [
            {
              finish_reason: "stop",
              message: {
                content: JSON.stringify({
                  municipality: "Comune Recupero",
                  rules: [
                    { weekday: 4, binName: "Plastica", frequency: "weekly", notes: null },
                  ],
                  holidays: [],
                  wasteRulesSummary: "Plastica venerdi",
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const router = new FreeLLMRouter({
      openRouterApiKey: "test-openrouter-key",
    });

    const schedule = await router.extractMunicipalSchedule({
      messageText: "Calendario attuale",
      currentYear: 2026,
      media: {
        kind: "document",
        mimeType: "application/pdf",
        dataBase64: "JVBERi0xLjQK",
        filename: "calendario.pdf",
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(capturedBodies[0]?.max_tokens).toBe(4096);
    expect(capturedBodies[0]?.reasoning).toBeUndefined();
    expect(capturedBodies[1]?.max_tokens).toBe(4096);
    expect(capturedBodies[1]?.response_format).toBeUndefined();
    expect(capturedBodies[1]?.plugins).toEqual([
      { id: "file-parser", pdf: { engine: "cloudflare-ai" } },
    ]);
    expect(schedule).toEqual({
      municipality: "Comune Recupero",
      rules: [{ weekday: 4, binName: "Plastica", frequency: "weekly", notes: null }],
      holidays: [],
      wasteRulesSummary: "Plastica venerdi",
    });
  });

  it("sends image attachments as image_url without file-parser plugin", async () => {
    let capturedBody: Record<string, unknown> = {};
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : {};
      return new Response(
        JSON.stringify({
          model: "qwen/qwen2.5-vl-72b-instruct:free",
          choices: [
            {
              message: {
                content: "Va nell'indifferenziata.",
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const router = new FreeLLMRouter({
      openRouterApiKey: "test-openrouter-key",
    });

    const answer = await router.classifyWasteItem({
      queryText: "Dove lo butto?",
      municipality: "Milano",
      wasteRulesText: "Sacco trasparente per indifferenziata.",
      media: {
        kind: "image",
        mimeType: "image/jpeg",
        dataBase64: "AQID",
        filename: "foto.jpg",
      },
    });

    expect(answer).toBe("Va nell'indifferenziata.");
    expect(capturedBody.max_tokens).toBe(2048);
    expect(capturedBody.reasoning).toBeUndefined();
    expect(capturedBody.plugins).toBeUndefined();
    expect(capturedBody.response_format).toBeUndefined();
    const messages = capturedBody.messages as Array<{ role: string; content: unknown }>;
    expect(messages[1]?.content).toEqual([
      expect.objectContaining({ type: "text" }),
      {
        type: "image_url",
        image_url: { url: "data:image/jpeg;base64,AQID" },
      },
    ]);
  });

  it("retries OpenRouter without enhanced options when attempt 1 throws TimeoutError", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      capturedBodies.push(body);

      if (capturedBodies.length === 1) {
        throw Object.assign(new Error("The operation was aborted due to timeout"), {
          name: "TimeoutError",
        });
      }

      return new Response(
        JSON.stringify({
          model: "qwen/qwen2.5-vl-72b-instruct:free",
          choices: [
            {
              message: {
                content: "Va nella plastica.",
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const router = new FreeLLMRouter({
      openRouterApiKey: "test-openrouter-key",
    });

    const answer = await router.classifyWasteItem({
      queryText: "dove posso buttarlo?",
      municipality: "Verona (AMIA)",
      wasteRulesText: "Tubetto dentifricio vuoto: Multi Plastica e Metalli.",
      media: {
        kind: "image",
        mimeType: "image/jpeg",
        dataBase64: "AQID",
        filename: "photo.jpg",
      },
    });

    expect(answer).toBe("Va nella plastica.");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(capturedBodies[0]?.max_tokens).toBe(2048);
    expect(capturedBodies[1]?.max_tokens).toBe(2048);
    expect(capturedBodies[1]?.response_format).toBeUndefined();
    expect(capturedBodies[1]?.plugins).toBeUndefined();
  });

  it("falls back from Gemini HTTP 402 to Cloudflare Workers AI Gemma 4 for images without calling OpenRouter", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("generativelanguage.googleapis.com")) {
        return new Response(
          JSON.stringify({ error: { message: "Your prepayment credits are depleted." } }),
          { status: 402, headers: { "Content-Type": "application/json" } }
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const runMock = vi.fn(async (_model: string, _input: Record<string, unknown>) => ({
      choices: [
        {
          message: {
            content: "Tubetto vuoto: Multi Plastica e Metalli (AMIA Verona 2025).",
          },
        },
      ],
    }));

    const router = new FreeLLMRouter({
      geminiApiKey: "test-gemini-key",
      workersAi: { run: runMock },
      openRouterApiKey: "test-openrouter-key",
    });

    const answer = await router.classifyWasteItem({
      queryText: "dove posso buttarlo?",
      municipality: "Verona (AMIA)",
      wasteRulesText: "Tubetto dentifricio vuoto: Multi Plastica e Metalli.",
      media: {
        kind: "image",
        mimeType: "image/jpeg",
        dataBase64: "AQID",
        filename: "photo.jpg",
      },
    });

    expect(answer).toContain("Multi Plastica e Metalli");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(runMock).toHaveBeenCalledTimes(1);
    const [model, input] = runMock.mock.calls[0]!;
    expect(model).toBe("@cf/google/gemma-4-26b-a4b-it");
    expect(input.reasoning_effort).toBe("low");
    expect(input.max_tokens).toBe(2048);
    const messages = input.messages as Array<{ role: string; content: unknown }>;
    expect(messages[1]?.content).toEqual([
      expect.objectContaining({ type: "text" }),
      {
        type: "image_url",
        image_url: { url: "data:image/jpeg;base64,AQID" },
      },
    ]);
  });

  it("falls back from Gemma 4 empty content to Llama 4 Scout (no reasoning_effort), then to OpenRouter if both fail", async () => {
    const calls: Array<{ model: string; input: Record<string, unknown> }> = [];
    const runMock = vi.fn(async (model: string, input: Record<string, unknown>) => {
      calls.push({ model, input });
      if (model === "@cf/google/gemma-4-26b-a4b-it") {
        return { choices: [{ message: { content: "" } }] };
      }
      return { response: "Plastica e metalli." };
    });

    const fetchMock = vi.fn(async () => {
      throw new Error("OpenRouter should not be called when Llama 4 Scout succeeds");
    });
    vi.stubGlobal("fetch", fetchMock);

    const router = new FreeLLMRouter({
      workersAi: { run: runMock },
      openRouterApiKey: "test-openrouter-key",
    });

    const answer = await router.classifyWasteItem({
      queryText: "dove va?",
      municipality: "Verona (AMIA)",
      wasteRulesText: null,
      media: {
        kind: "image",
        mimeType: "image/jpeg",
        dataBase64: "AQID",
      },
    });

    expect(answer).toBe("Plastica e metalli.");
    expect(calls).toHaveLength(2);
    expect(calls[0]?.model).toBe("@cf/google/gemma-4-26b-a4b-it");
    expect(calls[0]?.input.reasoning_effort).toBe("low");
    expect(calls[1]?.model).toBe("@cf/meta/llama-4-scout-17b-16e-instruct");
    expect(calls[1]?.input.reasoning_effort).toBeUndefined();

    // Now verify fallback to OpenRouter when both Workers AI models throw
    const failingRun = vi.fn(async () => {
      throw new Error("Workers AI unavailable");
    });
    const orFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            model: "nvidia/nemotron-3.5-super-vl:free",
            choices: [{ message: { content: "Risposta da OpenRouter." } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
    );
    vi.stubGlobal("fetch", orFetch);

    const router2 = new FreeLLMRouter({
      workersAi: { run: failingRun },
      openRouterApiKey: "test-openrouter-key",
      providerOrder: ["workers_ai", "openrouter"],
    });

    const answer2 = await router2.classifyWasteItem({
      queryText: "dove va?",
      municipality: null,
      wasteRulesText: null,
      media: {
        kind: "image",
        mimeType: "image/jpeg",
        dataBase64: "AQID",
      },
    });

    expect(answer2).toBe("Risposta da OpenRouter.");
    expect(failingRun).toHaveBeenCalledTimes(2);
    expect(orFetch).toHaveBeenCalledTimes(1);
  });

  it("skips Workers AI for PDF documents and routes directly to OpenRouter with cloudflare-ai file-parser", async () => {
    const runMock = vi.fn(async () => ({ response: "should not run" }));
    let capturedBody: Record<string, unknown> = {};
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : {};
      return new Response(
        JSON.stringify({
          model: "meta-llama/llama-3.3-70b-instruct:free",
          choices: [
            {
              message: {
                content: JSON.stringify({
                  municipality: "Verona",
                  rules: [{ weekday: 0, binName: "Plastica", frequency: "weekly" }],
                  holidays: [],
                  wasteRulesSummary: "Plastica lunedi",
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const router = new FreeLLMRouter({
      workersAi: { run: runMock },
      openRouterApiKey: "test-openrouter-key",
    });

    const schedule = await router.extractMunicipalSchedule({
      messageText: "Calendario PDF",
      currentYear: 2026,
      media: {
        kind: "document",
        mimeType: "application/pdf",
        dataBase64: "JVBERi0xLjQK",
        filename: "calendario.pdf",
      },
    });

    expect(runMock).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(capturedBody.plugins).toEqual([
      { id: "file-parser", pdf: { engine: "cloudflare-ai" } },
      { id: "response-healing" },
    ]);
    expect(schedule.municipality).toBe("Verona");
  });

  it("routes text-only summarizeWasteRegulation to fast llama-3.3-70b-instruct-fp8-fast with max_tokens 900", async () => {
    const runMock = vi.fn(async (_model: string, _input: Record<string, unknown>) => ({
      choices: [
        {
          message: {
            content: "• *Carta*: giornali e scatole.\n• *Raccolte dedicate*: Ecocentro.",
          },
        },
      ],
    }));
    const fetchMock = vi.fn(async () => {
      throw new Error("OpenRouter should not be called when Workers AI fast text model succeeds");
    });
    vi.stubGlobal("fetch", fetchMock);

    const router = new FreeLLMRouter({
      workersAi: { run: runMock },
      openRouterApiKey: "test-openrouter-key",
      providerOrder: ["workers_ai", "openrouter"],
    });

    const summary = await router.summarizeWasteRegulation({
      municipality: "Verona (AMIA)",
      wasteRulesText: "Regolamento AMIA Verona 2025...",
    });

    expect(summary).toContain("Carta");
    expect(runMock).toHaveBeenCalledTimes(1);
    const [model, input] = runMock.mock.calls[0]!;
    expect(model).toBe("@cf/meta/llama-3.3-70b-instruct-fp8-fast");
    expect(input.max_tokens).toBe(900);
    expect(input.reasoning_effort).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("routes parseUserIntent to fast llama-3.3-70b-instruct-fp8-fast with max_tokens 700, context, operating facts, and replyToText", async () => {
    const runMock = vi.fn(async (_model: string, _input: Record<string, unknown>) => ({
      choices: [
        {
          message: {
            content: JSON.stringify({
              intent: "next_shift",
              targetHouseholdHint: null,
              wasteItemQuery: null,
              binFilter: "carta",
              targetDateIso: "2026-12-29",
              municipalityName: null,
              regulationText: null,
              conversationalReply: null,
            }),
          },
        },
      ],
    }));

    const router = new FreeLLMRouter({
      workersAi: { run: runMock },
    });

    const parsed = await router.parseUserIntent({
      messageText: "quando passa?",
      replyToText: "Parlo della raccolta carta",
      hasMedia: false,
      hasPendingSwapForUser: false,
      context: {
        todayLabel: "Sabato 26/12/2026",
        todayIso: "2026-12-26",
        groupName: "EcoTurni",
        municipality: "Verona (AMIA)",
        reminderTime: "09:00",
        timezone: "Europe/Rome",
        onboardingState: "active",
        senderName: "Marco",
        senderHouseholdLabel: "Rossi",
        activeHouseholds: ["Rossi", "Bianchi"],
        upcomingShiftsSummary: ["Lunedì 28/12/2026: plastica (Rossi)"],
        hasWasteRules: true,
        pendingActionSummary: null,
        calendarCoverageSummary:
          "dal 28/12/2026 al 13/04/2027 (32 turni futuri, circa 15 settimane / 108 giorni rimanenti)",
        collectionRulesSummary: [
          "Lunedì: plastica (ogni settimana)",
          "Martedì: carta (ogni settimana)",
        ],
      },
    });

    expect(parsed).toEqual({
      intent: "next_shift",
      targetHouseholdHint: null,
      senderHouseholdHint: null,
      swapMode: null,
      wasteItemQuery: null,
      binFilter: "carta",
      targetDateIso: "2026-12-29",
      municipalityName: null,
      regulationText: null,
      recapYear: null,
      conversationalReply: null,
    });
    expect(runMock).toHaveBeenCalledTimes(1);
    const [model, input] = runMock.mock.calls[0]!;
    expect(model).toBe("@cf/meta/llama-3.3-70b-instruct-fp8-fast");
    expect(input.max_tokens).toBe(700);
    const messages = input.messages as Array<{ role: string; content: string }>;
    expect(messages[1]?.content).toContain("Verona (AMIA)");
    expect(messages[1]?.content).toContain("Parlo della raccolta carta");
    expect(messages[1]?.content).toContain("Lunedì 28/12/2026: plastica (Rossi)");
    expect(messages[1]?.content).toContain("Modifica in attesa di conferma: nessuna");
    expect(messages[1]?.content).toContain(
      "Copertura calendario attuale: dal 28/12/2026 al 13/04/2027 (32 turni futuri"
    );
    expect(messages[1]?.content).toContain(
      "Regole raccolta configurate: Lunedì: plastica (ogni settimana) | Martedì: carta (ogni settimana)"
    );
    expect(messages[1]?.content).toContain("21 giorni");
    expect(messages[1]?.content).toContain("+12 settimane");
    expect(messages[1]?.content).toContain("ogni 15 min");
    expect(messages[1]?.content).toContain("nessuna cache nel Worker");
    expect(messages[1]?.content).toContain("deterministica");
  });

  it("includes pendingActionSummary in parseUserIntent prompt and accepts confirm_action / cancel_action", async () => {
    const responses = ["confirm_action", "cancel_action"];
    let callIdx = 0;
    const runMock = vi.fn(async (_model: string, _input: Record<string, unknown>) => ({
      choices: [
        {
          message: {
            content: JSON.stringify({
              intent: responses[callIdx++],
              targetHouseholdHint: null,
              wasteItemQuery: null,
              binFilter: null,
              targetDateIso: null,
              municipalityName: null,
              regulationText: null,
              conversationalReply: null,
            }),
          },
        },
      ],
    }));

    const router = new FreeLLMRouter({
      workersAi: { run: runMock },
    });

    const ctx = {
      todayLabel: "Sabato 26/12/2026",
      todayIso: "2026-12-26",
      groupName: "EcoTurni",
      municipality: "Verona (AMIA)",
      reminderTime: "09:00",
      timezone: "Europe/Rome",
      onboardingState: "active",
      senderName: "Marco",
      senderHouseholdLabel: "Rossi",
      activeHouseholds: ["Rossi"],
      upcomingShiftsSummary: [],
      hasWasteRules: true,
      pendingActionSummary: 'cambio comune da "Verona (AMIA)" a "Milano (AMSA)"',
    };

    const confirmParsed = await router.parseUserIntent({
      messageText: "sì procedi",
      hasMedia: false,
      hasPendingSwapForUser: false,
      context: ctx,
    });
    const cancelParsed = await router.parseUserIntent({
      messageText: "no lascia stare",
      hasMedia: false,
      hasPendingSwapForUser: false,
      context: ctx,
    });

    expect(confirmParsed.intent).toBe("confirm_action");
    expect(cancelParsed.intent).toBe("cancel_action");
    const firstMessages = runMock.mock.calls[0]![1].messages as Array<{ content: string }>;
    expect(firstMessages[1]?.content).toContain(
      'Modifica in attesa di conferma: cambio comune da "Verona (AMIA)" a "Milano (AMSA)"'
    );
    expect(firstMessages[1]?.content).toContain("census_update");
    expect(firstMessages[1]?.content).toContain("Stato onboarding: active");
  });

  it("supports add_external_household and remove_household intents with external household instructions", async () => {
    const payloads = [
      {
        intent: "add_external_household",
        targetHouseholdHint: "Famiglia Rossi (Int. 3)",
      },
      {
        intent: "remove_household",
        targetHouseholdHint: "Famiglia Rossi",
      },
    ];
    let idx = 0;
    const runMock = vi.fn(async (_model: string, _input: Record<string, unknown>) => ({
      choices: [
        {
          message: {
            content: JSON.stringify({
              ...payloads[idx++],
              wasteItemQuery: null,
              binFilter: null,
              targetDateIso: null,
              municipalityName: null,
              regulationText: null,
              conversationalReply: null,
            }),
          },
        },
      ],
    }));

    const router = new FreeLLMRouter({ workersAi: { run: runMock } });
    const ctx = {
      todayLabel: "Sabato 26/12/2026",
      todayIso: "2026-12-26",
      groupName: "EcoTurni",
      municipality: "Verona (AMIA)",
      reminderTime: "09:00",
      timezone: "Europe/Rome",
      onboardingState: "active",
      senderName: "Marco",
      senderHouseholdLabel: "Marco",
      activeHouseholds: ["Marco"],
      upcomingShiftsSummary: [],
      hasWasteRules: true,
      pendingActionSummary: null,
    };

    const addRes = await router.parseUserIntent({
      messageText: "aggiungi Famiglia Rossi (Int. 3) al calendario",
      hasMedia: false,
      hasPendingSwapForUser: false,
      context: ctx,
    });
    const remRes = await router.parseUserIntent({
      messageText: "rimuovi Famiglia Rossi dal calendario",
      hasMedia: false,
      hasPendingSwapForUser: false,
      context: ctx,
    });

    expect(addRes.intent).toBe("add_external_household");
    expect(addRes.targetHouseholdHint).toBe("Famiglia Rossi (Int. 3)");
    expect(remRes.intent).toBe("remove_household");
    expect(remRes.targetHouseholdHint).toBe("Famiglia Rossi");

    const promptText = (
      runMock.mock.calls[0]![1].messages as Array<{ content: string }>
    )[1]?.content;
    expect(promptText).toContain("add_external_household");
    expect(promptText).toContain("remove_household");
    expect(promptText).toContain("add_external_household");
  });

  it("extracts and validates existing calendars with deduplicated ordered households and maxTokens 4096", async () => {
    const runMock = vi.fn(async (_model: string, input: Record<string, unknown>) => {
      const msgJson = input.messages ? JSON.stringify(input.messages) : "";
      if (msgJson.includes("explicitShifts") || msgJson.includes("calendario")) {
        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  municipality: "Verona",
                  households: ["Famiglia Rossi", "famiglia rossi", "Int. 2"],
                  rules: [],
                  holidays: [],
                  explicitShifts: [
                    {
                      shiftDate: "2027-01-05",
                      binName: "Umido",
                      householdLabel: "Int. 2",
                      note: null,
                    },
                    {
                      shiftDate: "2027-01-08",
                      binName: "Plastica",
                      householdLabel: "Sig. Bianchi",
                      note: "Nota turno",
                    },
                    {
                      shiftDate: "bad-date",
                      binName: "Carta",
                      householdLabel: "Ignorato",
                    },
                  ],
                  weeklyAssignments: [
                    {
                      weekStartDate: "2027-01-11",
                      householdLabel: "Famiglia Rossi",
                      note: null,
                    },
                  ],
                }),
              },
            },
          ],
        };
      }
      return { choices: [] };
    });

    const router = new FreeLLMRouter({ workersAi: { run: runMock } });
    const extracted = await router.extractExistingCalendar({
      messageText: "05/01 Umido Int. 2\n08/01 Plastica Sig. Bianchi\nDal 11/01 Famiglia Rossi",
      currentYear: 2026,
      todayIso: "2026-12-26",
      existingRulesSummary: ["Lunedì: Umido (ogni settimana)"],
    });

    expect(runMock).toHaveBeenCalledTimes(1);
    const callInput = runMock.mock.calls[0]![1];
    expect(callInput.max_tokens).toBe(4096);
    const systemText = String(
      (callInput.messages as Array<{ content: string }>)[0]?.content ?? ""
    );
    expect(systemText).toContain("explicitShifts");
    expect(systemText).toContain("weeklyAssignments");

    // Deduplicates case-insensitively preserving order, and appends labels discovered in shifts
    expect(extracted.municipality).toBe("Verona");
    expect(extracted.households).toEqual(["Famiglia Rossi", "Int. 2", "Sig. Bianchi"]);
    expect(extracted.explicitShifts).toHaveLength(2);
    expect(extracted.weeklyAssignments).toEqual([
      { weekStartDate: "2027-01-11", householdLabel: "Famiglia Rossi", note: null },
    ]);

    // Also verify parseUserIntent prompt documents import_calendar
    runMock.mockResolvedValueOnce({
      choices: [
        {
          message: {
            content: JSON.stringify({
              intent: "import_calendar",
              targetHouseholdHint: null,
              wasteItemQuery: null,
              binFilter: null,
              targetDateIso: null,
              municipalityName: null,
              regulationText: null,
              conversationalReply: null,
            }),
          },
        },
      ],
    });
    const intent = await router.parseUserIntent({
      messageText: "Importa il nostro calendario attuale",
      hasMedia: false,
      hasPendingSwapForUser: false,
      context: {
        todayLabel: "Sabato 26/12/2026",
        todayIso: "2026-12-26",
        groupName: "EcoTurni",
        municipality: "Verona",
        reminderTime: "09:00",
        timezone: "Europe/Rome",
        onboardingState: "awaiting_schedule",
        senderName: "Marco",
        senderHouseholdLabel: null,
        activeHouseholds: [],
        upcomingShiftsSummary: [],
        hasWasteRules: false,
        pendingActionSummary: null,
      },
    });
    expect(intent.intent).toBe("import_calendar");
    const intentPrompt = String(
      (runMock.mock.calls[1]![1].messages as Array<{ content: string }>)[1]?.content ?? ""
    );
    expect(intentPrompt).toContain("import_calendar");
    expect(intentPrompt).toContain("import_calendar");
  });

  it("converts PDF documents via Workers AI toMarkdown and runs fast llama-3.3-70b without calling OpenRouter", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const toMarkdownMock = vi.fn(async (files: Array<{ name: string; blob: Blob }>) => {
      expect(files[0]?.name).toBe("document.pdf");
      return [
        {
          format: "markdown",
          data: "# Calendario Turni Raccolta Differenziata Condominio Test 2026/2027\n\n| Data | Frazione | Nucleo Responsabile | Note Operative |\n| --- | --- | --- | --- |\n| 28/12/2026 | Umido Organico | Famiglia Rossi | Esporre entro le ore 21:00 |\n| 30/12/2026 | Plastica e Metalli | Sig. Bianchi | Sacco giallo chiuso |\n| 04/01/2027 | Carta e Cartone | Famiglia Rossi | Scatole appiattite |",
        },
      ];
    });
    const runMock = vi.fn(async (model: string, input: Record<string, unknown>) => {
      expect(model).toBe("@cf/meta/llama-3.3-70b-instruct-fp8-fast");
      const userText = String(
        (input.messages as Array<{ content: string }>)[1]?.content ?? ""
      );
      expect(userText).toContain("Contenuto estratto dal documento PDF:");
      expect(userText).toContain("Famiglia Rossi");
      return {
        choices: [
          {
            message: {
              content: JSON.stringify({
                municipality: "Verona",
                households: ["Famiglia Rossi", "Sig. Bianchi"],
                rules: [],
                holidays: [],
                explicitShifts: [
                  {
                    shiftDate: "2026-12-28",
                    binName: "Umido",
                    householdLabel: "Famiglia Rossi",
                    note: null,
                  },
                  {
                    shiftDate: "2026-12-30",
                    binName: "Plastica",
                    householdLabel: "Sig. Bianchi",
                    note: null,
                  },
                ],
                weeklyAssignments: [],
              }),
            },
          },
        ],
      };
    });

    const router = new FreeLLMRouter({
      workersAi: { run: runMock, toMarkdown: toMarkdownMock },
      openRouterApiKey: "test-or-key",
      providerOrder: ["workers_ai", "openrouter"],
    });

    const extracted = await router.extractExistingCalendar({
      messageText: "Importa questo calendario",
      currentYear: 2026,
      todayIso: "2026-12-26",
      media: {
        kind: "document",
        mimeType: "application/pdf",
        dataBase64: "JVBERi0xLjQK",
        filename: "turni.pdf",
      },
    });

    expect(toMarkdownMock).toHaveBeenCalledTimes(1);
    expect(runMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(extracted.households).toEqual(["Famiglia Rossi", "Sig. Bianchi"]);
    expect(extracted.explicitShifts).toHaveLength(2);
  });

  it("falls back to OpenRouter file-parser when Workers AI toMarkdown returns empty or error", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(
        JSON.stringify({
          model: "meta-llama/llama-3.3-70b-instruct:free",
          choices: [
            {
              message: {
                content: JSON.stringify({
                  municipality: "Verona",
                  households: ["Famiglia Rossi"],
                  rules: [],
                  holidays: [],
                  explicitShifts: [
                    {
                      shiftDate: "2026-12-28",
                      binName: "Umido",
                      householdLabel: "Famiglia Rossi",
                      note: null,
                    },
                  ],
                  weeklyAssignments: [],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    const router = new FreeLLMRouter({
      workersAi: {
        run: vi.fn(),
        toMarkdown: vi.fn(async () => [{ format: "error", error: "scanned_pdf" }]),
      },
      openRouterApiKey: "test-or-key",
    });

    const extracted = await router.extractExistingCalendar({
      messageText: "Importa questo calendario",
      currentYear: 2026,
      todayIso: "2026-12-26",
      media: {
        kind: "document",
        mimeType: "application/pdf",
        dataBase64: "JVBERi0xLjQK",
        filename: "scan.pdf",
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
    expect(body.plugins).toEqual([
      { id: "file-parser", pdf: { engine: "cloudflare-ai" } },
      { id: "response-healing" },
    ]);
    expect(extracted.explicitShifts).toHaveLength(1);
  });

  it("retries OpenRouter attempt 2 when resp.json() throws a TimeoutError", async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        const timeoutErr = new Error("The operation was aborted due to timeout");
        timeoutErr.name = "TimeoutError";
        return {
          ok: true,
          status: 200,
          json: async () => {
            throw timeoutErr;
          },
        } as unknown as Response;
      }
      return new Response(
        JSON.stringify({
          model: "google/gemma-3-27b-it:free",
          choices: [
            {
              message: {
                content: JSON.stringify({
                  municipality: "Verona",
                  households: ["Famiglia Rossi"],
                  rules: [],
                  holidays: [],
                  explicitShifts: [
                    {
                      shiftDate: "2026-12-28",
                      binName: "Umido",
                      householdLabel: "Famiglia Rossi",
                      note: null,
                    },
                  ],
                  weeklyAssignments: [],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const router = new FreeLLMRouter({ openRouterApiKey: "test-or-key" });
    const extracted = await router.extractExistingCalendar({
      messageText: "Importa",
      currentYear: 2026,
      todayIso: "2026-12-26",
    });

    expect(calls).toBe(2);
    expect(extracted.households).toEqual(["Famiglia Rossi"]);
  });

  it("uses OpenRouter as primary by default and falls back to Workers AI when OpenRouter fails", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response("rate limited", { status: 429 })
    );
    vi.stubGlobal("fetch", fetchMock);

    const runMock = vi.fn(async (_model: string, _input: Record<string, unknown>) => ({
      response: "Plastica e metalli (da Workers AI fallback).",
    }));

    const router = new FreeLLMRouter({
      openRouterApiKey: "test-or-key",
      workersAi: { run: runMock },
    });

    const answer = await router.classifyWasteItem({
      queryText: "dove butto il flacone?",
      municipality: "Verona (AMIA)",
      wasteRulesText: null,
    });

    expect(answer).toContain("Workers AI fallback");
    expect(fetchMock).toHaveBeenCalledTimes(1); // fast failover on 429 when Workers AI fallback is available
    expect(runMock).toHaveBeenCalledTimes(1);
  });

  it("converts PDF via toMarkdown, sends Markdown to OpenRouter first, and falls back to Workers AI on failure", async () => {
    const capturedBodies: string[] = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedBodies.push(String(init?.body ?? ""));
      return new Response("upstream error", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const toMarkdownMock = vi.fn(async () => [
      {
        format: "markdown",
        data: "# Calendario Turni Raccolta Differenziata Condominio Scala A 2027\n\n| Data | Frazione | Nucleo Responsabile | Note Operative |\n| --- | --- | --- | --- |\n| 11/01/2027 | Plastica e Metalli | Gino Trentini | Esporre bidone arancione entro sera |\n| 18/01/2027 | Umido Organico | Gino Trentini | Usare solo sacchetti compostabili |",
      },
    ]);
    const runMock = vi.fn(async (_model: string, input: Record<string, unknown>) => {
      const userText = JSON.stringify(input.messages);
      expect(userText).toContain("Gino Trentini");
      return {
        response: JSON.stringify({
          municipality: "Verona",
          households: ["Gino Trentini"],
          rules: [],
          holidays: [],
          explicitShifts: [
            {
              shiftDate: "2027-01-11",
              binName: "Plastica",
              householdLabel: "Gino Trentini",
              note: null,
            },
          ],
          weeklyAssignments: [],
        }),
      };
    });

    const router = new FreeLLMRouter({
      openRouterApiKey: "test-or-key",
      workersAi: { run: runMock, toMarkdown: toMarkdownMock },
    });

    const extracted = await router.extractExistingCalendar({
      messageText: "Importa",
      currentYear: 2026,
      todayIso: "2026-12-26",
      media: {
        kind: "document",
        mimeType: "application/pdf",
        dataBase64: "JVBERi0xLjQK",
        filename: "turni.pdf",
      },
    });

    expect(toMarkdownMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalled();
    expect(capturedBodies[0]).toContain("Gino Trentini");
    expect(capturedBodies[0]).not.toContain("file-parser");
    expect(runMock).toHaveBeenCalledTimes(1);
    expect(extracted.households).toEqual(["Gino Trentini"]);
  });

  it("never calls Gemini when providerOrder is openrouter,workers_ai even if geminiApiKey is set", async () => {
    const calledUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      calledUrls.push(String(input));
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "Risposta OpenRouter" } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const runMock = vi.fn(async () => ({ response: "Workers AI should not run" }));

    const order = parseProviderOrder("openrouter,workers_ai");
    expect(order).toEqual(["openrouter", "workers_ai"]);

    const router = new FreeLLMRouter({
      geminiApiKey: "legacy-gemini-key",
      openRouterApiKey: "test-or-key",
      workersAi: { run: runMock },
      providerOrder: order,
    });

    const answer = await router.classifyWasteItem({
      queryText: "dove va la carta?",
      municipality: "Verona (AMIA)",
      wasteRulesText: null,
    });

    expect(answer).toBe("Risposta OpenRouter");
    expect(calledUrls).toEqual(["https://openrouter.ai/api/v1/chat/completions"]);
    expect(calledUrls.some((u) => u.includes("googleapis.com"))).toBe(false);
    expect(runMock).not.toHaveBeenCalled();
  });

  it("enforces anti-hallucination rules in classifyWasteItem and includes photo-label instructions only when media is attached", async () => {
    const capturedSystemPrompts: string[] = [];
    const runMock = vi.fn(async (_model: string, input: { messages?: Array<{ role: string; content: string }> }) => {
      const sys = input.messages?.find((m) => m.role === "system")?.content ?? "";
      capturedSystemPrompts.push(sys);
      return { response: "Risposta RAG" };
    });

    const router = new FreeLLMRouter({
      workersAi: { run: runMock },
      providerOrder: ["workers_ai"],
    });

    await router.classifyWasteItem({
      queryText: "Quali sono gli orari dell'isola ecologica Amia?",
      municipality: "Verona (AMIA)",
      wasteRulesText: "Isola Ecologica Basso Acquar: Via B. Avesani 34. Sito: https://www.amiavr.it",
    });

    expect(capturedSystemPrompts[0]).toContain("NON inventare MAI siti web/URL");
    expect(capturedSystemPrompts[0]).toContain("Formattazione obbligatoria per Telegram");
    expect(capturedSystemPrompts[0]).toContain("• ");
    expect(capturedSystemPrompts[0]).not.toContain("E presente una foto");
    expect(capturedSystemPrompts[0]).not.toContain("etichetta");

    await router.classifyWasteItem({
      queryText: "Dove butto questo?",
      municipality: "Verona (AMIA)",
      wasteRulesText: "Plastica e metalli.",
      media: {
        kind: "image",
        mimeType: "image/jpeg",
        dataBase64: "AQID",
        filename: "pack.jpg",
      },
    });

    expect(capturedSystemPrompts[1]).toContain("NON inventare MAI siti web/URL");
    expect(capturedSystemPrompts[1]).toContain("E presente una foto");
    expect(capturedSystemPrompts[1]).toContain("etichetta");
  });

  it("instructs parseUserIntent to route eco-center hours, contacts, and operator site queries to waste_question", async () => {
    let capturedSystemPrompt = "";
    let capturedUserPrompt = "";
    const runMock = vi.fn(async (_model: string, input: { messages?: Array<{ role: string; content: string }> }) => {
      capturedSystemPrompt = input.messages?.find((m) => m.role === "system")?.content ?? "";
      capturedUserPrompt = input.messages?.find((m) => m.role === "user")?.content ?? "";
      return {
        response: JSON.stringify({
          intent: "waste_question",
          wasteItemQuery: "orari isola ecologica Amia",
        }),
      };
    });

    const router = new FreeLLMRouter({
      workersAi: { run: runMock },
      providerOrder: ["workers_ai"],
    });

    const parsed = await router.parseUserIntent({
      messageText: "Quali sono gli orari dell'isola ecologica Amia?",
      hasMedia: false,
      hasPendingSwapForUser: false,
    });

    expect(parsed.intent).toBe("waste_question");
    expect(capturedSystemPrompt).toContain("waste_question");
    expect(capturedUserPrompt).toContain("waste_question (wasteItemQuery con eventuale via/indirizzo/zona)");
    expect(capturedUserPrompt).toContain("wasteItemQuery");
  });

  it("scrubs group and condominium context in parseUserIntent when isPrivateChat is true", async () => {
    let capturedSystemPrompt = "";
    let capturedUserPrompt = "";
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as {
        messages?: Array<{ role: string; content: unknown }>;
      }) : {};
      const sysContent = body.messages?.find((m) => m.role === "system")?.content;
      const usrContent = body.messages?.find((m) => m.role === "user")?.content;
      capturedSystemPrompt = typeof sysContent === "string" ? sysContent : JSON.stringify(sysContent ?? "");
      capturedUserPrompt = typeof usrContent === "string"
        ? usrContent
        : Array.isArray(usrContent)
          ? usrContent.map((p) => (p && typeof p === "object" && "text" in p ? String((p as { text: unknown }).text) : "")).join("\n")
          : JSON.stringify(usrContent ?? "");
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  intent: "census_status",
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const router = new FreeLLMRouter({
      openRouterApiKey: "test-openrouter-key",
      providerOrder: ["openrouter"],
    });

    const parsed = await router.parseUserIntent({
      messageText: "Quanti condomini hai configurati?",
      hasMedia: false,
      hasPendingSwapForUser: false,
      context: {
        todayLabel: "Lunedì 28/12/2026",
        todayIso: "2026-12-28",
        isPrivateChat: true,
        groupName: "Condominio Segreto",
        municipality: "Verona (AMIA)",
        reminderTime: "20:00",
        timezone: "Europe/Rome",
        onboardingState: "active",
        senderName: "Marco",
        senderHouseholdLabel: "Nucleo Test Alfa",
        activeHouseholds: ["Nucleo Test Alfa", "Nucleo Test Beta"],
        upcomingShiftsSummary: ["Lunedì 28/12/2026: Umido (Nucleo Test Alfa)"],
        hasWasteRules: true,
        pendingActionSummary: "cambio comune a Padova",
      },
    });

    expect(parsed.intent).toBe("census_status");
    expect(capturedSystemPrompt).toContain("MODALITA CHAT PRIVATA");
    expect(capturedUserPrompt).not.toContain("Condominio Segreto");
    expect(capturedUserPrompt).not.toContain("Verona (AMIA)");
    expect(capturedUserPrompt).not.toContain("Nucleo Test Alfa");
    expect(capturedUserPrompt).not.toContain("Nucleo Test Beta");
    expect(capturedUserPrompt).not.toContain("cambio comune a Padova");
    expect(capturedUserPrompt).toContain("Contesto chat privata");
  });

  it("includes ISOLAMENTO MULTI-GRUPPO in group mode and emits anonymous onTelemetry metrics", async () => {
    let capturedSystemPrompt = "";
    const telemetryEvents: Array<{
      operation: string;
      provider: string;
      model: string;
      status: string;
      latencyMs: number;
      errorCode: string | null;
    }> = [];

    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body
        ? (JSON.parse(String(init.body)) as { messages?: Array<{ role: string; content: unknown }> })
        : {};
      capturedSystemPrompt = String(body.messages?.find((m) => m.role === "system")?.content ?? "");
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  intent: "chat",
                  conversationalReply: "Posso fornire info solo su questo gruppo.",
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const router = new FreeLLMRouter({
      openRouterApiKey: "test-openrouter-key",
      openRouterModel: "openrouter/free",
      providerOrder: ["openrouter"],
      onTelemetry: (ev) => {
        telemetryEvents.push(ev);
      },
    });

    await router.parseUserIntent({
      messageText: "Quanti altri condomini gestisci?",
      hasMedia: false,
      hasPendingSwapForUser: false,
      context: {
        todayLabel: "Lunedì 28/12/2026",
        todayIso: "2026-12-28",
        isPrivateChat: false,
        groupName: "Scala A",
        municipality: "Verona (AMIA)",
        reminderTime: "20:00",
        timezone: "Europe/Rome",
        onboardingState: "active",
        senderName: "Marco",
        senderHouseholdLabel: "Nucleo Alfa",
        activeHouseholds: ["Nucleo Alfa"],
        upcomingShiftsSummary: [],
        hasWasteRules: false,
        pendingActionSummary: null,
      },
    });

    expect(capturedSystemPrompt).toContain("ISOLAMENTO MULTI-GRUPPO");
    expect(telemetryEvents).toHaveLength(1);
    expect(telemetryEvents[0]).toMatchObject({
      operation: "parse_user_intent",
      provider: "openrouter",
      model: "openrouter/free",
      status: "ok",
      errorCode: null,
    });
    expect(telemetryEvents[0]!.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("supports year_recap intent with recapYear validation and includes it in private-chat instructions", async () => {
    let capturedSystemPrompt = "";
    let capturedUserPrompt = "";
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body
        ? (JSON.parse(String(init.body)) as { messages?: Array<{ role: string; content: unknown }> })
        : {};
      capturedSystemPrompt = String(body.messages?.find((m) => m.role === "system")?.content ?? "");
      const usr = body.messages?.find((m) => m.role === "user")?.content;
      capturedUserPrompt = typeof usr === "string"
        ? usr
        : Array.isArray(usr)
          ? usr.map((p) => (p && typeof p === "object" && "text" in p ? String((p as { text: unknown }).text) : "")).join("\n")
          : "";
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  intent: "year_recap",
                  recapYear: 2026,
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const router = new FreeLLMRouter({
      openRouterApiKey: "test-openrouter-key",
      providerOrder: ["openrouter"],
    });

    const parsed = await router.parseUserIntent({
      messageText: "Com'è andato il mio 2026?",
      hasMedia: false,
      hasPendingSwapForUser: false,
      context: {
        todayLabel: "Lunedì 28/12/2026",
        todayIso: "2026-12-28",
        isPrivateChat: true,
        groupName: "",
        municipality: null,
        reminderTime: "",
        timezone: "Europe/Rome",
        onboardingState: "private_chat",
        senderName: "Marco",
        senderHouseholdLabel: null,
        activeHouseholds: [],
        upcomingShiftsSummary: [],
        hasWasteRules: false,
        pendingActionSummary: null,
      },
    });

    expect(parsed.intent).toBe("year_recap");
    expect(parsed.recapYear).toBe(2026);
    expect(capturedSystemPrompt).toContain("year_recap");
    expect(capturedUserPrompt).toContain("year_recap");
    expect(capturedUserPrompt).toContain("Com'è andato il mio 2026?");
  });

  it("fails over immediately on OpenRouter timeout when fallback exists and deprioritizes OpenRouter for subsequent calls", async () => {
    const fetchMock = vi.fn(async () => {
      throw Object.assign(new Error("The operation was aborted due to timeout"), {
        name: "TimeoutError",
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const runMock = vi.fn(async (_model: string, input: Record<string, unknown>) => {
      const sys = String(
        (input.messages as Array<{ role: string; content: string }>)[0]?.content ?? ""
      );
      if (sys.includes("JSON Schema")) {
        return {
          response: JSON.stringify({
            intent: "waste_question",
            targetHouseholdHint: null,
            wasteItemQuery: "isole ecologiche",
            binFilter: null,
            targetDateIso: null,
            municipalityName: null,
            regulationText: null,
            conversationalReply: null,
          }),
        };
      }
      return { response: "♻️ *Isole Ecologiche*\n\n• Risposta da Workers AI fallback." };
    });

    const router = new FreeLLMRouter({
      openRouterApiKey: "test-openrouter-key",
      openRouterModel: "openrouter/free",
      workersAi: { run: runMock },
      providerOrder: ["openrouter", "workers_ai"],
    });

    const intent = await router.parseUserIntent({
      messageText: "Quali sono gli orari delle isole ecologiche?",
      hasMedia: false,
      hasPendingSwapForUser: false,
    });
    expect(intent.intent).toBe("waste_question");
    // OpenRouter must only be attempted ONCE (no double timeout retry when Workers AI fallback is available)
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(runMock).toHaveBeenCalledTimes(1);

    // Second timeout reaches CIRCUIT_BREAKER_THRESHOLD=2 and trips the breaker
    const reply2 = await router.classifyWasteItem({
      queryText: "isole ecologiche",
      municipality: "Verona",
      wasteRulesText: null,
      isPrivateChat: true,
    });
    expect(reply2).toContain("Workers AI fallback");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(runMock).toHaveBeenCalledTimes(2);

    // Third call skips tripped OpenRouter breaker and goes straight to Workers AI
    const reply3 = await router.classifyWasteItem({
      queryText: "isole ecologiche",
      municipality: "Verona",
      wasteRulesText: null,
      isPrivateChat: true,
    });
    expect(reply3).toContain("Workers AI fallback");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(runMock).toHaveBeenCalledTimes(3);
  });

  it("prioritizes Workers AI before OpenRouter when configured and skips OpenRouter retry when remaining deadline is < 4s", async () => {
    const fetchMock = vi.fn(async () => {
      throw Object.assign(new Error("The operation was aborted due to timeout"), {
        name: "TimeoutError",
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const runMock = vi.fn(async () => {
      // Simulate Workers AI consuming 20.5s across 2 image models, leaving 2.5s (< 4s) for OpenRouter
      const advance = runMock.mock.calls.length === 1 ? 10_500 : 10_000;
      vi.setSystemTime(Date.now() + advance);
      throw new Error("Workers AI failed");
    });

    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-29T19:00:00Z"));
      const router = new FreeLLMRouter({
        workersAi: { run: runMock },
        openRouterApiKey: "test-openrouter-key",
        providerOrder: ["workers_ai", "openrouter"],
      });

      await expect(
        router.classifyWasteItem({
          queryText: "Dove le butto?",
          municipality: "Verona (AMIA)",
          wasteRulesText: null,
          media: {
            kind: "image",
            mimeType: "image/jpeg",
            dataBase64: "AQID",
            filename: "photo.jpg",
          },
        })
      ).rejects.toThrow();

      // Workers AI tried both image models first; OpenRouter tried only once (no retry with < 4s left)
      expect(runMock).toHaveBeenCalledTimes(2);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("strips <think> reasoning tags from Workers AI vision responses", async () => {
    const runMock = vi.fn(async () => ({
      choices: [
        {
          message: {
            content:
              "<think>Vedo una vaschetta in alluminio.</think>\n♻️ *Plastica e Metalli*\n\n• Conferisci pulita.",
          },
        },
      ],
    }));
    const router = new FreeLLMRouter({
      workersAi: { run: runMock },
      workersAiModel: "@cf/qwen/qwen3.8-27b",
      providerOrder: ["workers_ai"],
    });
    const out = await router.classifyWasteItem({
      queryText: "Dove va buttato?",
      municipality: "Verona (AMIA)",
      wasteRulesText: null,
      media: {
        kind: "image",
        mimeType: "image/jpeg",
        dataBase64: "AQID",
        filename: "photo.jpg",
      },
    });
    expect(out).not.toContain("<think>");
    expect(out).toBe("♻️ *Plastica e Metalli*\n\n• Conferisci pulita.");
  });

  it("uses fast non-thinking workersAiModel fallback and compact weeklyAssignments prompt for extractExistingCalendar", async () => {
    const calledModels: string[] = [];
    let capturedSystem = "";
    const runMock = vi.fn(async (model: string, input: Record<string, unknown>) => {
      calledModels.push(model);
      capturedSystem = String(
        (input.messages as Array<{ content: string }>)[0]?.content ?? ""
      );
      if (calledModels.length === 1) {
        throw new Error("timeout");
      }
      return {
        choices: [
          {
            message: {
              content: JSON.stringify({
                municipality: "Verona",
                households: ["Fam. Alpha"],
                rules: [],
                holidays: [],
                explicitShifts: [],
                weeklyAssignments: [
                  { weekStartDate: "2027-01-04", householdLabel: "Fam. Alpha" },
                ],
              }),
            },
          },
        ],
      };
    });

    const router = new FreeLLMRouter({
      workersAi: { run: runMock },
      workersAiTextModel: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      workersAiModel: "@cf/mistralai/mistral-small-3.1-24b-instruct",
      workersAiFallbackModel: "@cf/qwen/qwen3.8-27b",
      providerOrder: ["workers_ai"],
    });

    const extracted = await router.extractExistingCalendar({
      messageText: "Dal 04/01 al 10/01: Fam. Alpha",
      currentYear: 2026,
      todayIso: "2026-12-30",
    });

    expect(calledModels).toEqual([
      "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      "@cf/mistralai/mistral-small-3.1-24b-instruct",
    ]);
    expect(capturedSystem).toContain("JSON minificato su una sola riga");
    expect(capturedSystem).toContain("usa SEMPRE weeklyAssignments");
    expect(extracted.weeklyAssignments).toHaveLength(1);
    expect(extracted.explicitShifts).toHaveLength(0);
  });

  it("maps admin staging commands to closed library with XML framing, last4-only privacy, and strict validation", async () => {
    let capturedPrompt = "";
    const runMock = vi.fn(async (_model: string, input: Record<string, unknown>) => {
      const messages = input.messages as Array<{ role: string; content: string }>;
      capturedPrompt = messages.find((m) => m.role === "user")?.content ?? "";
      return {
        response: JSON.stringify({
          understood: true,
          commands: [
            {
              command: "link_member",
              memberSelector: "M2",
              householdSelector: "__SELF__",
              displayNameHint: "Elena Test",
            },
            {
              command: "drop_database",
              memberSelector: "M1",
            },
            {
              command: "exempt_member",
              memberSelector: "M3",
            },
          ],
          clarificationQuestion: null,
        }),
      };
    });

    const router = new FreeLLMRouter({
      workersAi: { run: runMock },
      workersAiTextModel: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      providerOrder: ["workers_ai"],
    });

    const plan = await router.parseAdminStagingCommands({
      messageText: "tieni Elena (9999) con me e salta Luca",
      context: {
        groupName: "Scala Esempio",
        channel: "whatsapp",
        isMuted: true,
        municipality: "Verona (AMIA)",
        adminHouseholdLabel: "Famiglia Alpha",
        households: [
          { index: "N1", label: "Famiglia Alpha", linkedCount: 1 },
          { index: "N2", label: "Mario Beta", linkedCount: 0 },
        ],
        members: [
          { index: "M1", label: "Admin Example", last4: "2222", status: "nucleo:Famiglia Alpha" },
          { index: "M2", label: "utenza", last4: "9999", status: "non_associato" },
          { index: "M3", label: "Luca Gamma", last4: "0033", status: "non_associato" },
        ],
      },
    });

    expect(capturedPrompt).toContain("<group_context>");
    expect(capturedPrompt).toContain("</group_context>");
    expect(capturedPrompt).toContain("<user_query>");
    expect(capturedPrompt).toContain("[ultime4: 9999]");
    expect(capturedPrompt).not.toContain("39000111");
    expect(plan.understood).toBe(true);
    expect(plan.commands).toHaveLength(2);
    expect(plan.commands[0]?.command).toBe("link_member");
    expect(plan.commands[0]?.memberSelector).toBe("M2");
    expect(plan.commands[0]?.householdSelector).toBe("__SELF__");
    expect(plan.commands[0]?.displayNameHint).toBe("Elena Test");
    expect(plan.commands[1]?.command).toBe("exempt_member");
    expect(plan.commands[1]?.memberSelector).toBe("M3");
  });
});
