import { afterEach, describe, expect, it, vi } from "vitest";
import { FreeLLMRouter } from "../src/llm/router.js";

describe("FreeLLMRouter OpenRouter PDF and fallback behavior", () => {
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
    expect(orReq.body.max_tokens).toBe(8192);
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
    expect(capturedBodies[0]?.max_tokens).toBe(8192);
    expect(capturedBodies[0]?.reasoning).toBeUndefined();
    expect(capturedBodies[0]?.response_format).toEqual({ type: "json_object" });
    expect(capturedBodies[0]?.plugins).toEqual([
      { id: "file-parser", pdf: { engine: "cloudflare-ai" } },
      { id: "response-healing" },
    ]);
    expect(capturedBodies[1]?.max_tokens).toBeUndefined();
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
    expect(capturedBodies[0]?.max_tokens).toBe(8192);
    expect(capturedBodies[0]?.reasoning).toBeUndefined();
    expect(capturedBodies[1]?.max_tokens).toBeUndefined();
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
    expect(capturedBody.max_tokens).toBe(8192);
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
    expect(capturedBodies[0]?.max_tokens).toBe(8192);
    expect(capturedBodies[1]?.max_tokens).toBeUndefined();
    expect(capturedBodies[1]?.response_format).toBeUndefined();
    expect(capturedBodies[1]?.plugins).toBeUndefined();
  });
});
