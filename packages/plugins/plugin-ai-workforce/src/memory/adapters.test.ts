import { describe, expect, it } from "vitest";

import { jsonResponse, mockFetch } from "../providers/adapters/testing.js";
import { ProviderError } from "../providers/errors.js";
import {
  CloudflareEmbeddingAdapter,
  EmbeddingCredentialSource,
  GeminiEmbeddingAdapter,
  JinaEmbeddingAdapter,
  OllamaEmbeddingAdapter,
} from "./adapters.js";

const VECTOR = [0.1, 0.2, 0.3, 0.4];

describe("embedding adapters", () => {
  it("Gemini: batchEmbedContents with the x-goog-api-key header, values parsed", async () => {
    const mock = mockFetch(async (url, init) => {
      expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:batchEmbedContents");
      const headers = init?.headers as Record<string, string>;
      expect(headers["x-goog-api-key"]).toBe("AIza_gemini_probe_key");
      const body = JSON.parse(String(init?.body)) as { requests: Array<{ content: { parts: Array<{ text: string }> } }> };
      expect(body.requests.map((request) => request.content.parts[0]!.text)).toEqual(["hello", "world"]);
      return jsonResponse(200, { embeddings: [{ values: VECTOR }, { values: VECTOR }], metadata: { total_token_count: 6 } });
    });
    const adapter = new GeminiEmbeddingAdapter({ fetchImpl: mock.fetchImpl });
    const result = await adapter.embed(["hello", "world"], {
      providerId: "gemini-free",
      reference: "env:GEMINI_API_KEY",
      maskedPreview: null,
      secret: "AIza_gemini_probe_key",
    });
    expect(result.vectors).toEqual([VECTOR, VECTOR]);
    expect(result.dimensions).toBe(4);
    expect(result.usage).toEqual({ totalTokens: 6 });
  });

  it("Jina: OpenAI-compatible /v1/embeddings with bearer auth", async () => {
    const mock = mockFetch(async (url, init) => {
      expect(url).toBe("https://api.jina.ai/v1/embeddings");
      const headers = init?.headers as Record<string, string>;
      expect(headers["authorization"]).toBe("Bearer jina_probe_key_123456");
      return jsonResponse(200, { data: [{ embedding: VECTOR }], usage: { prompt_tokens: 3, total_tokens: 3 } });
    });
    const adapter = new JinaEmbeddingAdapter({ fetchImpl: mock.fetchImpl });
    const result = await adapter.embed(["hello"], {
      providerId: "jina-free",
      reference: "env:JINA_API_KEY",
      maskedPreview: null,
      secret: "jina_probe_key_123456",
    });
    expect(result.vectors).toEqual([VECTOR]);
    expect(result.usage).toEqual({ inputTokens: 3, totalTokens: 3 });
  });

  it("Cloudflare: run endpoint with the account id parameter; fails closed when missing", async () => {
    const mock = mockFetch(async (url) => {
      expect(url).toBe("https://api.cloudflare.com/client/v4/accounts/acct-123/ai/run/@cf/baai/bge-small-en-v1.5");
      return jsonResponse(200, { result: { data: [VECTOR], shape: [1, 4] } });
    });
    const adapter = new CloudflareEmbeddingAdapter({ fetchImpl: mock.fetchImpl });
    const result = await adapter.embed(["hello"], {
      providerId: "cloudflare-workers-ai",
      reference: "env:CLOUDFLARE_API_TOKEN",
      maskedPreview: null,
      secret: "cf_probe_token_98765",
      parameters: { accountId: "acct-123" },
    });
    expect(result.vectors).toEqual([VECTOR]);

    const missing = new CloudflareEmbeddingAdapter({ fetchImpl: mock.fetchImpl });
    await expect(
      missing.embed(["hello"], {
        providerId: "cloudflare-workers-ai",
        reference: "env:CLOUDFLARE_API_TOKEN",
        maskedPreview: null,
        secret: "cf_probe_token_98765",
      }),
    ).rejects.toMatchObject({ category: "auth" });
    expect(mock.requests).toHaveLength(1); // the failing call never reached the network
  });

  it("Ollama: local /api/embed with no credential", async () => {
    const mock = mockFetch(async (url, init) => {
      expect(url).toBe("http://127.0.0.1:11434/api/embed");
      expect((init?.headers as Record<string, string>)["authorization"]).toBeUndefined();
      const body = JSON.parse(String(init?.body)) as { model: string; input: string[] };
      expect(body.model).toBe("nomic-embed-text");
      return jsonResponse(200, { embeddings: [VECTOR] });
    });
    const adapter = new OllamaEmbeddingAdapter({ fetchImpl: mock.fetchImpl });
    const result = await adapter.embed(["hello"], {
      providerId: "ollama-local",
      reference: "local (no credential)",
      maskedPreview: null,
    });
    expect(result.vectors).toEqual([VECTOR]);
  });

  it("normalizes errors: 401 → auth (never retried here), malformed responses fail closed", async () => {
    const mock = mockFetch(async (url) => {
      if (url.includes("jina")) return jsonResponse(401, { error: "bad key" });
      return jsonResponse(200, { data: [] }); // zero vectors for one input
    });
    const jina = new JinaEmbeddingAdapter({ fetchImpl: mock.fetchImpl });
    await expect(
      jina.embed(["x"], { providerId: "jina-free", reference: "r", maskedPreview: null, secret: "k" }),
    ).rejects.toMatchObject({ category: "auth" });
    const gemini = new GeminiEmbeddingAdapter({ fetchImpl: mock.fetchImpl });
    await expect(
      gemini.embed(["x"], { providerId: "gemini-free", reference: "r", maskedPreview: null, secret: "k" }),
    ).rejects.toMatchObject({ category: "invalid_request" });
  });

  it("missing credentials never reach the network", async () => {
    const mock = mockFetch(async () => jsonResponse(200, {}));
    const gemini = new GeminiEmbeddingAdapter({ fetchImpl: mock.fetchImpl });
    await expect(
      gemini.embed(["x"], { providerId: "gemini-free", reference: "r", maskedPreview: null }),
    ).rejects.toBeInstanceOf(ProviderError);
    expect(mock.requests).toHaveLength(0);
  });
});

describe("EmbeddingCredentialSource", () => {
  it("resolves env-bridge credentials with masked previews only", async () => {
    const source = new EmbeddingCredentialSource({ env: { GEMINI_API_KEY: "AIza_probe_key_value_12345", CLOUDFLARE_ACCOUNT_ID: "acct-9" } });
    expect(source.hasCredential("gemini-free")).toBe(true);
    expect(source.hasCredential("jina-free")).toBe(false);
    const secret = await source.resolve("gemini-free");
    expect(secret.secret).toBe("AIza_probe_key_value_12345");
    expect(secret.maskedPreview).toBe("AIza••••••••2345");
    const local = await source.resolve("ollama-local");
    expect(local.secret).toBeUndefined();
    expect(local.reference).toBe("local (no credential)");
    const cf = await source.resolve("cloudflare-workers-ai");
    expect(cf.parameters).toEqual({ accountId: "acct-9" });
  });

  it("resolves host-config bindings through the secrets client (fail-closed)", async () => {
    const source = new EmbeddingCredentialSource({
      env: {},
      configCredentials: [{ id: "j", providerId: "jina-free", secretRef: { type: "secret_ref", secretId: "sec-jina" } }],
      secretsClient: {
        async resolve(ref) {
          if (typeof ref !== "string" && ref.secretId === "sec-jina") return "jina_vault_probe_9999";
          throw new Error("binding_missing");
        },
      },
    });
    const ok = await source.resolve("jina-free");
    expect(ok.secret).toBe("jina_vault_probe_9999");
    const missing = new EmbeddingCredentialSource({
      env: {},
      configCredentials: [{ id: "x", providerId: "gemini-free", secretRef: { type: "secret_ref", secretId: "nope" } }],
      secretsClient: { async resolve() { throw new Error("binding_missing"); } },
    });
    const failed = await missing.resolve("gemini-free");
    expect(failed.secret).toBeUndefined();
    expect(failed.maskedPreview).toBeNull();
  });
});
