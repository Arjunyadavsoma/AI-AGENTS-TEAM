import { describe, expect, it } from "vitest";

import { CerebrasAdapter } from "./cerebras.js";
import { jsonResponse, mockFetch } from "./testing.js";

const SECRET = {
  providerId: "cerebras",
  reference: "env:CEREBRAS_API_KEY",
  maskedPreview: "csk-…4321",
  secret: "csk-test-cerebras-key-4321",
};

describe("CerebrasAdapter (paid provider)", () => {
  it("targets the verified OpenAI-compatible endpoint", async () => {
    const mock = mockFetch(async () => jsonResponse(200, { choices: [{ message: { content: "ok" } }] }));
    const adapter = new CerebrasAdapter({ fetchImpl: mock.fetchImpl });
    await adapter.generate({ model: "qwen-3.8-27b", messages: [{ role: "user", content: "hi" }] }, SECRET);
    expect(mock.requests[0]?.url).toBe("https://api.cerebras.ai/v1/chat/completions");
    expect(mock.requests[0]?.init?.headers).toMatchObject({ authorization: `Bearer ${SECRET.secret}` });
  });

  it("enforces the verified gpt-oss-120b tools+response_format restriction before any network call", async () => {
    const mock = mockFetch(async () => jsonResponse(200, {}));
    const adapter = new CerebrasAdapter({ fetchImpl: mock.fetchImpl });
    await expect(
      adapter.generate(
        {
          model: "gpt-oss-120b",
          messages: [{ role: "user", content: "hi" }],
          tools: [{ name: "t", description: "d", parameters: {} }],
          structuredOutput: { schema: { type: "object" } },
        },
        SECRET,
      ),
    ).rejects.toMatchObject({ category: "invalid_request" });
    expect(mock.requests).toHaveLength(0);
  });

  it("allows gpt-oss-120b with tools alone", async () => {
    const mock = mockFetch(async () => jsonResponse(200, { choices: [{ message: { content: "ok" } }] }));
    const adapter = new CerebrasAdapter({ fetchImpl: mock.fetchImpl });
    await expect(
      adapter.generate(
        {
          model: "gpt-oss-120b",
          messages: [{ role: "user", content: "hi" }],
          tools: [{ name: "t", description: "d", parameters: {} }],
        },
        SECRET,
      ),
    ).resolves.toMatchObject({ content: "ok" });
    expect(mock.requests).toHaveLength(1);
  });
});
