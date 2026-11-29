import { describe, expect, it } from "vitest";

import { SambaNovaAdapter } from "./sambanova.js";
import { jsonResponse, mockFetch } from "./testing.js";

const SECRET = {
  providerId: "sambanova",
  reference: "env:SAMBANOVA_API_KEY",
  maskedPreview: "sk-s…2143",
  secret: "sk-sambanova-test-key-2143",
};

describe("SambaNovaAdapter (verified free tier)", () => {
  it("targets the verified endpoint and parses a standard completion", async () => {
    const mock = mockFetch(async () =>
      jsonResponse(200, {
        choices: [{ message: { content: "bonjour" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      }),
    );
    const adapter = new SambaNovaAdapter({ fetchImpl: mock.fetchImpl });
    const result = await adapter.generate(
      { model: "gpt-oss-120b", messages: [{ role: "user", content: "hi in French" }] },
      SECRET,
    );
    expect(mock.requests[0]?.url).toBe("https://api.sambanova.ai/v1/chat/completions");
    expect(result).toEqual({
      content: "bonjour",
      toolCalls: [],
      usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
      finishReason: "stop",
    });
  });

  it("normalizes auth and rate-limit failures", async () => {
    const mock = mockFetch(async () => jsonResponse(401, { error: { message: "bad key" } }));
    const adapter = new SambaNovaAdapter({ fetchImpl: mock.fetchImpl });
    await expect(adapter.generate({ model: "gpt-oss-120b", messages: [] }, SECRET)).rejects.toMatchObject({
      category: "auth",
    });

    const limited = mockFetch(async () =>
      // 1-second Retry-After keeps the bounded retries fast while still
      // exercising the Retry-After-honoring path.
      jsonResponse(429, { error: { message: "Rate limit exceeded" } }, { "retry-after": "1" }),
    );
    const limitedAdapter = new SambaNovaAdapter({ fetchImpl: limited.fetchImpl });
    await expect(limitedAdapter.generate({ model: "gpt-oss-120b", messages: [] }, SECRET)).rejects.toMatchObject({
      category: "rate_limit",
    });
  });
});
