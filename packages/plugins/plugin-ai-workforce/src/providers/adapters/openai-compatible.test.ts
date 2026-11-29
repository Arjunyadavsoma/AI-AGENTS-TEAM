import { describe, expect, it } from "vitest";

import { GroqAdapter } from "./groq.js";
import { OpenAICompatibleAdapter } from "./openai-compatible.js";
import { jsonBody, jsonResponse, mockFetch, sseResponse, TEST_SECRET } from "./testing.js";
import { groqDefinition, ProviderError } from "../index.js";
import type { AdapterSecret } from "../types.js";

const CHAT_URL = "https://api.groq.com/openai/v1/chat/completions";

function adapterWith(handler: Parameters<typeof mockFetch>[0]) {
  const mock = mockFetch(handler);
  const adapter = new GroqAdapter({ fetchImpl: mock.fetchImpl });
  return { adapter, mock };
}

const REQUEST = {
  model: "openai/gpt-oss-120b",
  messages: [
    { role: "system" as const, content: "You are a helper." },
    { role: "user" as const, content: "What is the capital of France?" },
  ],
  maxOutputTokens: 100,
  temperature: 0.2,
};

describe("OpenAICompatibleAdapter.generate (serialization + parsing)", () => {
  it("serializes the request to the provider's chat-completions wire format", async () => {
    const { adapter, mock } = adapterWith(async () =>
      jsonResponse(200, {
        choices: [{ message: { content: "Paris" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
      }),
    );
    const result = await adapter.generate(REQUEST, TEST_SECRET);
    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0]?.url).toBe(CHAT_URL);
    expect(mock.requests[0]?.init?.method).toBe("POST");
    expect(mock.requests[0]?.init?.headers).toMatchObject({
      authorization: `Bearer ${TEST_SECRET.secret}`,
      "content-type": "application/json",
    });
    const body = jsonBody(mock.requests[0]?.init);
    expect(body).toMatchObject({
      model: "openai/gpt-oss-120b",
      stream: false,
      max_tokens: 100,
      temperature: 0.2,
      messages: [
        { role: "system", content: "You are a helper." },
        { role: "user", content: "What is the capital of France?" },
      ],
    });
    expect(result).toEqual({
      content: "Paris",
      toolCalls: [],
      usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
      finishReason: "stop",
    });
  });

  it("drops the `name` field Groq rejects on messages", async () => {
    const { adapter, mock } = adapterWith(async () =>
      jsonResponse(200, { choices: [{ message: { content: "ok" } }] }),
    );
    await adapter.generate(REQUEST, TEST_SECRET);
    for (const message of jsonBody(mock.requests[0]?.init).messages as Array<Record<string, unknown>>) {
      expect(message).not.toHaveProperty("name");
    }
  });

  it("serializes tool declarations, tool results, assistant tool calls, and structured output", async () => {
    const { adapter, mock } = adapterWith(async () =>
      jsonResponse(200, {
        choices: [
          {
            message: {
              content: "",
              tool_calls: [{ id: "call_1", function: { name: "get_weather", arguments: "{\"city\":\"Paris\"}" } }],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 20, completion_tokens: 10 },
      }),
    );
    const result = await adapter.generate(
      {
        model: "openai/gpt-oss-120b",
        messages: [
          { role: "user", content: "Weather in Paris?" },
          { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "get_weather", arguments: "{\"city\":\"Paris\"}" }] },
          { role: "tool", toolCallId: "call_1", toolName: "get_weather", content: "{\"temp\":18}" },
        ],
        tools: [{ name: "get_weather", description: "Get weather", parameters: { type: "object", properties: { city: { type: "string" } } } }],
        structuredOutput: { name: "answer", schema: { type: "object", properties: { temp: { type: "number" } } } },
      },
      TEST_SECRET,
    );
    const body = jsonBody(mock.requests[0]?.init);
    expect(body.tools).toEqual([
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "Get weather",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        },
      },
    ]);
    expect(body.response_format).toEqual({
      type: "json_schema",
      json_schema: { name: "answer", schema: { type: "object", properties: { temp: { type: "number" } } }, strict: true },
    });
    expect(body.messages).toEqual([
      { role: "user", content: "Weather in Paris?" },
      {
        role: "assistant",
        content: undefined,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: "{\"city\":\"Paris\"}" } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "{\"temp\":18}" },
    ]);
    expect(result.toolCalls).toEqual([
      { id: "call_1", name: "get_weather", arguments: "{\"city\":\"Paris\"}" },
    ]);
    expect(result.finishReason).toBe("tool_calls");
  });

  it("rejects unsupported provider capabilities before any network call", async () => {
    const noTools = { ...groqDefinition, capabilities: { ...groqDefinition.capabilities, toolCalling: false } };
    const mock = mockFetch(async () => jsonResponse(200, {}));
    const adapter = new OpenAICompatibleAdapter({ definition: noTools, fetchImpl: mock.fetchImpl });
    await expect(
      adapter.generate(
        { model: "m", messages: [], tools: [{ name: "t", description: "d", parameters: {} }] },
        TEST_SECRET,
      ),
    ).rejects.toMatchObject({ category: "invalid_request" });
    expect(mock.requests).toHaveLength(0);
  });

  it("fails with a clear auth error when no credential is configured", async () => {
    const { adapter, mock } = adapterWith(async () => jsonResponse(200, {}));
    const secretless: AdapterSecret = { providerId: "groq", reference: "env:GROQ_API_KEY", maskedPreview: null };
    await expect(adapter.generate(REQUEST, secretless)).rejects.toMatchObject({
      category: "auth",
      message: expect.stringContaining("GROQ_API_KEY"),
    });
    expect(mock.requests).toHaveLength(0);
  });
});

describe("OpenAICompatibleAdapter error normalization", () => {
  it("surfaces authentication failures as non-retryable auth errors", async () => {
    const { adapter } = adapterWith(async () => jsonResponse(401, { error: { message: "Invalid API Key" } }));
    await expect(adapter.generate(REQUEST, TEST_SECRET)).rejects.toMatchObject({
      category: "auth",
      retryable: false,
      status: 401,
    });
  });

  it("surfaces rate limits with the provider's message", async () => {
    const { adapter } = adapterWith(async () => jsonResponse(429, { error: { message: "Rate limit reached" } }));
    await expect(adapter.generate(REQUEST, TEST_SECRET)).rejects.toMatchObject({
      category: "rate_limit",
      status: 429,
    });
  });

  it("surfaces timeouts as non-retryable timeout errors (never double-spend)", async () => {
    const { adapter, mock } = adapterWith(
      (url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    await expect(adapter.generate({ ...REQUEST, timeoutMs: 30 }, TEST_SECRET)).rejects.toMatchObject({
      category: "timeout",
    });
    expect(mock.requests).toHaveLength(1);
  });

  it("surfaces quota exhaustion (402) without retrying", async () => {
    const { adapter } = adapterWith(async () => jsonResponse(402, { error: { message: "credits exhausted" } }));
    await expect(adapter.generate(REQUEST, TEST_SECRET)).rejects.toMatchObject({ category: "quota", retryable: false });
  });
});

describe("OpenAICompatibleAdapter.generateStream", () => {
  it("emits content deltas, tool-call deltas, usage, and done", async () => {
    const { adapter, mock } = adapterWith(async () =>
      sseResponse([
        'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"get_weather","arguments":"{\\"city\\""}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":":\\"Paris\\"}"}}]},"finish_reason":null}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":5,"completion_tokens":7,"total_tokens":12}}\n\n',
        "data: [DONE]\n\n",
      ]),
    );
    const events = [];
    for await (const event of adapter.generateStream(REQUEST, TEST_SECRET)) {
      events.push(event);
    }
    expect(mock.requests[0]?.init?.body).toContain('"stream":true');
    expect(events).toEqual([
      { type: "content-delta", text: "Hel" },
      { type: "content-delta", text: "lo" },
      { type: "tool-call-delta", index: 0, id: "call_1", name: "get_weather", argumentsDelta: '{"city"' },
      { type: "tool-call-delta", index: 0, id: undefined, name: undefined, argumentsDelta: ':"Paris"}' },
      { type: "usage", usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 } },
      { type: "done", finishReason: "tool_calls" },
    ]);
  });
});

describe("OpenAICompatibleAdapter listModels + checkHealth", () => {
  it("parses discovered models with the provider's capability set", async () => {
    const { adapter, mock } = adapterWith(async (url) => {
      if (url.endsWith("/models")) return jsonResponse(200, { object: "list", data: [{ id: "llama-3.3-70b-versatile" }] });
      throw new Error("unexpected url " + url);
    });
    const models = await adapter.listModels(TEST_SECRET);
    expect(mock.requests[0]?.url).toBe("https://api.groq.com/openai/v1/models");
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({ modelId: "llama-3.3-70b-versatile", source: "discovered", freeTier: "free" });
    expect(models[0].capabilities.toolCalling).toBe(true);
  });

  it("reports healthy endpoints with validated credentials", async () => {
    const { adapter } = adapterWith(async (url) => {
      if (url.endsWith("/models")) return jsonResponse(200, { data: [] });
      throw new Error("unexpected url " + url);
    });
    const report = await adapter.checkHealth(TEST_SECRET);
    expect(report.ok).toBe(true);
    expect(report.credentialValid).toBe(true);
    expect(report.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("reports invalid credentials distinctly from other failures", async () => {
    const { adapter } = adapterWith(async () => jsonResponse(401, { error: { message: "bad key" } }));
    const report = await adapter.checkHealth(TEST_SECRET);
    expect(report).toMatchObject({ ok: false, credentialValid: false });
    expect(report.detail).toContain("authentication failed");
  });
});

describe("ProviderError shape", () => {
  it("identifies the provider and never embeds credentials", async () => {
    const { adapter } = adapterWith(async () => jsonResponse(403, { error: { message: "forbidden" } }));
    const error = await adapter.generate(REQUEST, TEST_SECRET).then(
      () => undefined,
      (e) => e,
    );
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.providerId).toBe("groq");
    expect(String(error.message)).not.toContain(TEST_SECRET.secret ?? "");
  });
});
