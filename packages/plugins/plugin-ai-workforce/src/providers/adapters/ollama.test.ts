import { describe, expect, it } from "vitest";

import { OllamaAdapter } from "./ollama.js";
import { jsonBody, jsonResponse, mockFetch } from "./testing.js";

const LOCAL_SECRET = {
  providerId: "ollama",
  reference: "local (no credential)",
  maskedPreview: null,
};

describe("OllamaAdapter (self-hosted, no credential)", () => {
  it("chats over the OpenAI-compatible endpoint without auth headers, dropping unsupported params", async () => {
    const mock = mockFetch(async () => jsonResponse(200, { choices: [{ message: { content: "hello" } }] }));
    const adapter = new OllamaAdapter({ fetchImpl: mock.fetchImpl });
    const result = await adapter.generate(
      {
        model: "llama3.2:1b",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ name: "t", description: "d", parameters: {} }],
      },
      LOCAL_SECRET,
    );
    expect(mock.requests[0]?.url).toBe("http://127.0.0.1:11434/v1/chat/completions");
    const headers = mock.requests[0]?.init?.headers as Record<string, string>;
    expect(headers.authorization).toBeUndefined();
    const body = jsonBody(mock.requests[0]?.init);
    expect(body.model).toBe("llama3.2:1b");
    expect(body).not.toHaveProperty("tool_choice"); // documented unsupported param
    expect(result.content).toBe("hello");
  });

  it("discovers local models via the native /api/tags endpoint as free-local", async () => {
    const mock = mockFetch(async (url) => {
      if (url === "http://127.0.0.1:11434/api/tags") {
        return jsonResponse(200, { models: [{ name: "llama3.2:1b" }, { name: "qwen3:8b" }] });
      }
      throw new Error("unexpected url " + url);
    });
    const adapter = new OllamaAdapter({ fetchImpl: mock.fetchImpl });
    const models = await adapter.listModels(LOCAL_SECRET);
    expect(models.map((model) => [model.modelId, model.freeTier, model.source])).toEqual([
      ["llama3.2:1b", "free-local", "discovered"],
      ["qwen3:8b", "free-local", "discovered"],
    ]);
  });

  it("health-checks via the native /api/version endpoint and reports connection refusal as unhealthy", async () => {
    const ok = mockFetch(async (url) => {
      if (url === "http://127.0.0.1:11434/api/version") return jsonResponse(200, { version: "0.40.8" });
      throw new Error("unexpected url " + url);
    });
    const adapter = new OllamaAdapter({ fetchImpl: ok.fetchImpl });
    const report = await adapter.checkHealth(LOCAL_SECRET);
    expect(report).toMatchObject({ ok: true, credentialValid: true });

    const down = mockFetch(async () => {
      throw new TypeError("fetch failed (connection refused)");
    });
    const downAdapter = new OllamaAdapter({ fetchImpl: down.fetchImpl });
    const downReport = await downAdapter.checkHealth(LOCAL_SECRET);
    expect(downReport.ok).toBe(false);
    expect(downReport.detail).toContain("network error");
  });
});
