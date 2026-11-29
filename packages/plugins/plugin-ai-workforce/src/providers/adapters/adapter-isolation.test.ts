import { describe, expect, it } from "vitest";

import { CerebrasAdapter } from "./cerebras.js";
import { GeminiAdapter } from "./gemini.js";
import { GroqAdapter } from "./groq.js";
import { SambaNovaAdapter } from "./sambanova.js";
import { jsonResponse, mockFetch } from "./testing.js";
import { ProviderError } from "../errors.js";

/**
 * Spec section 9: one provider's failure must never destabilize the others.
 * Each adapter owns its HTTP client and state; errors normalize to
 * ProviderError and never escape as raw exceptions.
 */
describe("provider failure isolation", () => {
  it("keeps sibling adapters fully functional while one provider fails", async () => {
    const failing = mockFetch(async () => jsonResponse(500, { error: { message: "upstream exploded" } }));
    const groqAdapter = new GroqAdapter({ fetchImpl: failing.fetchImpl });

    // Sibling mocks speak each adapter's native wire format.
    const openAiShape = mockFetch(async () =>
      jsonResponse(200, { choices: [{ message: { content: "fine" }, finish_reason: "stop" }] }),
    );
    const geminiShape = mockFetch(async () =>
      jsonResponse(200, { candidates: [{ content: { parts: [{ text: "fine" }] }, finishReason: "STOP" }] }),
    );
    const geminiAdapter = new GeminiAdapter({ fetchImpl: geminiShape.fetchImpl });
    const sambaAdapter = new SambaNovaAdapter({ fetchImpl: openAiShape.fetchImpl });
    const cerebrasAdapter = new CerebrasAdapter({ fetchImpl: openAiShape.fetchImpl });

    const groqError = await groqAdapter
      .generate({ model: "openai/gpt-oss-120b", messages: [{ role: "user", content: "x" }] }, {
        providerId: "groq",
        reference: "env:GROQ_API_KEY",
        maskedPreview: "gsk_…1111",
        secret: "gsk_key_1111",
      })
      .then(
        () => undefined,
        (error) => error,
      );
    expect(groqError).toBeInstanceOf(ProviderError);
    expect(groqError.category).toBe("server");

    // Sibling adapters on their own clients are unaffected by the failure.
    await expect(
      geminiAdapter.generate({ model: "gemini-3.8-flash", messages: [{ role: "user", content: "x" }] }, {
        providerId: "gemini",
        reference: "env:GEMINI_API_KEY",
        maskedPreview: "AIza…1111",
        secret: "AIza_key_1111",
      }),
    ).resolves.toMatchObject({ content: "fine" });
    await expect(
      sambaAdapter.generate({ model: "gpt-oss-120b", messages: [{ role: "user", content: "x" }] }, {
        providerId: "sambanova",
        reference: "env:SAMBANOVA_API_KEY",
        maskedPreview: "sk-s…1111",
        secret: "sk_key_1111",
      }),
    ).resolves.toMatchObject({ content: "fine" });
    await expect(
      cerebrasAdapter.generate({ model: "qwen-3.8-27b", messages: [{ role: "user", content: "x" }] }, {
        providerId: "cerebras",
        reference: "env:CEREBRAS_API_KEY",
        maskedPreview: "csk-…1111",
        secret: "csk_key_1111",
      }),
    ).resolves.toMatchObject({ content: "fine" });
  });

  it("collects results across providers when some fail (no cross-contamination)", async () => {
    const handlers: Record<string, () => Promise<Response>> = {
      "https://api.groq.com": async () => jsonResponse(401, { error: { message: "invalid key" } }),
      "https://api.sambanova.ai": async () => jsonResponse(200, { choices: [{ message: { content: "ok" } }] }),
      "https://api.mistral.ai": async () => jsonResponse(429, { error: { message: "limited" } }),
    };
    const adapters = [
      new GroqAdapter({ fetchImpl: mockFetch(async (url) => route(url)).fetchImpl }),
      new SambaNovaAdapter({ fetchImpl: mockFetch(async (url) => route(url)).fetchImpl }),
      (await import("./mistral.js")).createMistralAdapter(mockFetch(async (url) => route(url)).fetchImpl),
    ];
    async function route(url: string): Promise<Response> {
      const match = Object.keys(handlers).find((prefix) => url.startsWith(prefix));
      if (!match) throw new Error("unexpected url " + url);
      return handlers[match]();
    }

    const outcomes: Array<string> = [];
    for (const adapter of adapters) {
      try {
        const result = await adapter.generate(
          { model: "m", messages: [{ role: "user", content: "x" }] },
          { providerId: adapter.definition.providerId, reference: "env", maskedPreview: "abcd…1234", secret: "key" },
        );
        outcomes.push(`${adapter.definition.providerId}:${result.content}`);
      } catch (error) {
        expect(error).toBeInstanceOf(ProviderError);
        outcomes.push(`${adapter.definition.providerId}:error(${(error as ProviderError).category})`);
      }
    }
    expect(outcomes).toEqual(["groq:error(auth)", "sambanova:ok", "mistral:error(rate_limit)"]);
  });
});
