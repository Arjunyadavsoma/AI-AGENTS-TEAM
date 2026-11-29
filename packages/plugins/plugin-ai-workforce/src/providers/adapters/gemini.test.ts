import { describe, expect, it } from "vitest";

import { GeminiAdapter, sanitizeGeminiSchema } from "./gemini.js";
import { jsonResponse, mockFetch, sseResponse } from "./testing.js";
import { ProviderError } from "../errors.js";

const API_BASE = "https://generativelanguage.googleapis.com/v1beta";

function adapterWith(handler: Parameters<typeof mockFetch>[0]) {
  const mock = mockFetch(handler);
  const adapter = new GeminiAdapter({ fetchImpl: mock.fetchImpl });
  return { adapter, mock };
}

const GEMINI_SECRET = {
  providerId: "gemini",
  reference: "env:GEMINI_API_KEY",
  maskedPreview: "AIza…abcd",
  secret: "AIza_test_gemini_key_abcd",
};

describe("GeminiAdapter.generate (native wire format)", () => {
  it("serializes to generateContent with the x-goog-api-key header and native body", async () => {
    const { adapter, mock } = adapterWith(async () =>
      jsonResponse(200, {
        candidates: [{ content: { parts: [{ text: "Paris" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
      }),
    );
    const result = await adapter.generate(
      {
        model: "gemini-3.8-flash",
        messages: [
          { role: "system", content: "Be terse." },
          { role: "user", content: "Capital of France?" },
        ],
        maxOutputTokens: 32,
        temperature: 0,
      },
      GEMINI_SECRET,
    );
    expect(mock.requests[0]?.url).toBe(`${API_BASE}/models/gemini-3.8-flash:generateContent`);
    expect(mock.requests[0]?.init?.headers).toMatchObject({ "x-goog-api-key": GEMINI_SECRET.secret });
    const body = JSON.parse(String(mock.requests[0]?.init?.body)) as Record<string, unknown>;
    expect(body.systemInstruction).toEqual({ parts: [{ text: "Be terse." }] });
    expect(body.contents).toEqual([{ role: "user", parts: [{ text: "Capital of France?" }] }]);
    expect(body.generationConfig).toEqual({ maxOutputTokens: 32, temperature: 0 });
    expect(result).toEqual({
      content: "Paris",
      toolCalls: [],
      usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
      finishReason: "stop",
    });
  });

  it("maps tool declarations, tool results and function calls to the native format", async () => {
    const { adapter, mock } = adapterWith(async () =>
      jsonResponse(200, {
        candidates: [
          {
            content: {
              parts: [{ text: "Checking…" }, { functionCall: { name: "get_weather", args: { city: "Paris" } } }],
            },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      }),
    );
    const result = await adapter.generate(
      {
        model: "gemini-3.8-flash",
        messages: [
          { role: "user", content: "Weather in Paris?" },
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "call_0", name: "get_weather", arguments: '{"city":"Paris"}' }],
          },
          { role: "tool", toolCallId: "call_0", toolName: "get_weather", content: '{"temp":18}' },
        ],
        tools: [{ name: "get_weather", description: "Get weather", parameters: { type: "object" } }],
        toolChoice: "auto",
      },
      GEMINI_SECRET,
    );
    const body = JSON.parse(String(mock.requests[0]?.init?.body)) as Record<string, unknown>;
    expect(body.tools).toEqual([
      { functionDeclarations: [{ name: "get_weather", description: "Get weather", parameters: { type: "object" } }] },
    ]);
    expect(body.toolConfig).toEqual({ functionCallingConfig: { mode: "AUTO" } });
    expect(body.contents).toEqual([
      { role: "user", parts: [{ text: "Weather in Paris?" }] },
      { role: "model", parts: [{ functionCall: { name: "get_weather", args: { city: "Paris" } } }] },
      { role: "user", parts: [{ functionResponse: { name: "get_weather", response: { result: { temp: 18 } } } }] },
    ]);
    expect(result.content).toBe("Checking…");
    expect(result.toolCalls).toEqual([
      { id: "call_0", name: "get_weather", arguments: '{"city":"Paris"}' },
    ]);
    expect(result.finishReason).toBe("stop");
  });

  it("uses responseMimeType + sanitized responseSchema for structured output", async () => {
    const { adapter, mock } = adapterWith(async () => jsonResponse(200, { candidates: [{ content: { parts: [{ text: "{}" }] } }] }));
    await adapter.generate(
      {
        model: "gemini-3.8-flash",
        messages: [{ role: "user", content: "Give me JSON" }],
        structuredOutput: {
          name: "answer",
          schema: {
            type: "object",
            properties: { name: { type: "string", minLength: 1 }, tags: { type: "array", items: { type: "string" } } },
            required: ["name"],
          },
        },
      },
      GEMINI_SECRET,
    );
    const body = JSON.parse(String(mock.requests[0]?.init?.body)) as { generationConfig?: Record<string, unknown> };
    expect(body.generationConfig).toEqual({
      responseMimeType: "application/json",
      responseSchema: {
        type: "object",
        properties: { name: { type: "string" }, tags: { type: "array", items: { type: "string" } } },
        required: ["name"],
      },
    });
  });
});

describe("GeminiAdapter.generateStream", () => {
  it("streams over streamGenerateContent?alt=sse", async () => {
    const { adapter, mock } = adapterWith(async () =>
      sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"Hel"}]}}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"lo"}]}},{"text":"x"}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":2,"totalTokenCount":5}}\n\n',
        "data: [DONE]\n\n",
      ]),
    );
    const events = [];
    for await (const event of adapter.generateStream(
      { model: "gemini-3.8-flash", messages: [{ role: "user", content: "hi" }] },
      GEMINI_SECRET,
    )) {
      events.push(event);
    }
    expect(mock.requests[0]?.url).toBe(`${API_BASE}/models/gemini-3.8-flash:streamGenerateContent?alt=sse`);
    expect(events).toEqual([
      { type: "content-delta", text: "Hel" },
      { type: "content-delta", text: "lo" },
      { type: "usage", usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } },
      { type: "done", finishReason: "stop" },
    ]);
  });
});

describe("GeminiAdapter.listModels + checkHealth + errors", () => {
  it("lists models with stripped names, token limits and verified free-tier classification", async () => {
    const { adapter, mock } = adapterWith(async () =>
      jsonResponse(200, {
        models: [
          { name: "models/gemini-4-hydrogen", displayName: "Gemini 4 Hydrogen", inputTokenLimit: 1_048_576, outputTokenLimit: 65_536 },
          { name: "models/gemini-4-carbon", displayName: "Gemini 4 Carbon", inputTokenLimit: 1_048_576 },
          { name: "models/gemini-9-unicorn-preview", displayName: "Future model" },
        ],
      }),
    );
    const models = await adapter.listModels(GEMINI_SECRET);
    expect(mock.requests[0]?.url).toBe(`${API_BASE}/models`);
    expect(models.map((model) => [model.modelId, model.freeTier, model.contextWindow])).toEqual([
      ["gemini-4-hydrogen", "free", 1_048_576],
      ["gemini-4-carbon", "paid", 1_048_576],
      ["gemini-9-unicorn-preview", "unknown", undefined],
    ]);
  });

  it("reports health via an authenticated models call", async () => {
    const { adapter } = adapterWith(async () => jsonResponse(200, { models: [] }));
    const report = await adapter.checkHealth(GEMINI_SECRET);
    expect(report).toMatchObject({ ok: true, credentialValid: true });
  });

  it("normalizes Google error statuses (429 rate limit, 400 invalid request)", async () => {
    const { adapter } = adapterWith(async () =>
      jsonResponse(429, { error: { code: 429, message: "Resource exhausted", status: "RESOURCE_EXHAUSTED" } }),
    );
    const rateLimited = await adapter
      .generate({ model: "gemini-3.8-flash", messages: [] }, GEMINI_SECRET)
      .then(
        () => undefined,
        (e) => e,
      );
    expect(rateLimited).toBeInstanceOf(ProviderError);
    expect(rateLimited).toMatchObject({ category: "rate_limit", status: 429 });

    const { adapter: bad } = adapterWith(async () =>
      jsonResponse(400, { error: { code: 400, message: "Invalid JSON payload", status: "INVALID_ARGUMENT" } }),
    );
    await expect(bad.generate({ model: "gemini-3.8-flash", messages: [] }, GEMINI_SECRET)).rejects.toMatchObject({
      category: "invalid_request",
    });
  });

  it("fails closed without a credential", async () => {
    const { adapter, mock } = adapterWith(async () => jsonResponse(200, {}));
    await expect(
      adapter.generate({ model: "gemini-3.8-flash", messages: [] }, { providerId: "gemini", reference: "env:GEMINI_API_KEY", maskedPreview: null }),
    ).rejects.toMatchObject({ category: "auth" });
    expect(mock.requests).toHaveLength(0);
  });
});

describe("sanitizeGeminiSchema", () => {
  it("drops unsupported keywords recursively and keeps the rest", () => {
    expect(
      sanitizeGeminiSchema({
        type: "object",
        minLength: 3,
        properties: {
          name: { type: "string", minLength: 1, maxLength: 10 },
          tags: { type: "array", items: { type: "string", uniqueItems: true } },
        },
        required: ["name"],
      }),
    ).toEqual({
      type: "object",
      properties: {
        name: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["name"],
    });
  });
});
