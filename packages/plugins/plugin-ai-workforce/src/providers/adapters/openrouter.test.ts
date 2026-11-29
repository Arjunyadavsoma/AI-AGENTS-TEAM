import { describe, expect, it } from "vitest";

import { OpenRouterAdapter } from "./openrouter.js";
import { jsonBody, jsonResponse, mockFetch } from "./testing.js";

const SECRET = {
  providerId: "openrouter",
  reference: "env:OPENROUTER_API_KEY",
  maskedPreview: "sk-o…5678",
  secret: "sk-or-test-key-5678",
};

describe("OpenRouterAdapter", () => {
  it("targets the verified endpoint with bearer auth and attribution headers", async () => {
    const mock = mockFetch(async () => jsonResponse(200, { choices: [{ message: { content: "hi" } }] }));
    const adapter = new OpenRouterAdapter({ fetchImpl: mock.fetchImpl });
    await adapter.generate({ model: "some/model:free", messages: [{ role: "user", content: "hi" }] }, SECRET);
    expect(mock.requests[0]?.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(mock.requests[0]?.init?.headers).toMatchObject({
      authorization: `Bearer ${SECRET.secret}`,
      "x-title": "Paperclip AI Workforce Platform",
    });
    expect(jsonBody(mock.requests[0]?.init).model).toBe("some/model:free");
  });

  it("classifies discovered models by the verified :free rule (account-level free quota)", async () => {
    const mock = mockFetch(async () =>
      jsonResponse(200, {
        data: [
          { id: "google/gemini-4-hydrogen:free" },
          { id: "openai/gpt-6.2-astra" },
          { id: "meta/llama-9.1:free" },
        ],
      }),
    );
    const adapter = new OpenRouterAdapter({ fetchImpl: mock.fetchImpl });
    const models = await adapter.listModels(SECRET);
    // The adapter preserves discovery order; the registry sorts when listing.
    expect(models.map((model) => [model.modelId, model.freeTier])).toEqual([
      ["google/gemini-4-hydrogen:free", "free"],
      ["openai/gpt-6.2-astra", "paid"],
      ["meta/llama-9.1:free", "free"],
    ]);
  });

  it("normalizes 402 (credits exhausted) as a quota error without retry", async () => {
    const mock = mockFetch(async () => jsonResponse(402, { error: { message: "insufficient credits" } }));
    const adapter = new OpenRouterAdapter({ fetchImpl: mock.fetchImpl });
    await expect(
      adapter.generate({ model: "x:free", messages: [] }, SECRET),
    ).rejects.toMatchObject({ category: "quota", retryable: false });
    expect(mock.requests).toHaveLength(1);
  });
});
