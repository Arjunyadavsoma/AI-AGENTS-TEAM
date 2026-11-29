import { describe, expect, it } from "vitest";

import { MistralAdapter } from "./mistral.js";
import { jsonResponse, mockFetch } from "./testing.js";

const SECRET = {
  providerId: "mistral",
  reference: "env:MISTRAL_API_KEY",
  maskedPreview: "mist…8765",
  secret: "mistral-test-key-8765",
};

describe("MistralAdapter (paid provider - no free API tier)", () => {
  it("targets the verified endpoint (OpenAI-identical wire format)", async () => {
    const mock = mockFetch(async () => jsonResponse(200, { choices: [{ message: { content: "salut" } }] }));
    const adapter = new MistralAdapter({ fetchImpl: mock.fetchImpl });
    await adapter.generate(
      { model: "mistral-small-4-0-26-03", messages: [{ role: "user", content: "hi" }] },
      SECRET,
    );
    expect(mock.requests[0]?.url).toBe("https://api.mistral.ai/v1/chat/completions");
    expect(mock.requests[0]?.init?.headers).toMatchObject({ authorization: `Bearer ${SECRET.secret}` });
  });

  it("normalizes 401 authentication failures without retry", async () => {
    const mock = mockFetch(async () => jsonResponse(401, { message: "Unauthorized" }));
    const adapter = new MistralAdapter({ fetchImpl: mock.fetchImpl });
    await expect(adapter.generate({ model: "mistral-large-4-0", messages: [] }, SECRET)).rejects.toMatchObject({
      category: "auth",
      retryable: false,
    });
    expect(mock.requests).toHaveLength(1);
  });

  it("declares the paid class and billing requirement in its definition", () => {
    const adapter = new MistralAdapter();
    expect(adapter.definition.credentialClass).toBe("paid");
    expect(adapter.definition.paymentRequired).toBe(true);
    expect(adapter.definition.freeTierStatus).toBe("paid");
  });
});
