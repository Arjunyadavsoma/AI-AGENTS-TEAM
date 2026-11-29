import { ProviderError, providerErrorFromStatus } from "../providers/errors.js";
import type { FetchLike } from "../providers/http.js";
import { isSecretRefBinding, type SecretsClient } from "../routing/types.js";
import {
  cloudflareEmbeddingDefinition,
  EMBEDDING_CREDENTIAL_ENV_VARS,
  EMBEDDING_PARAMETER_ENV_VARS,
  embeddingDefinitionById,
  geminiFreeEmbeddingDefinition,
  jinaFreeEmbeddingDefinition,
  ollamaEmbeddingDefinition,
} from "./definitions.js";
import type {
  EmbeddingProvider,
  EmbeddingProviderDefinition,
  EmbeddingResult,
  EmbeddingSecret,
} from "./types.js";

/**
 * Embedding adapters (Phase 5). Same discipline as the generation adapters:
 * injectable fetch, normalized errors, credentials passed per call and never
 * logged. Credentials resolve through the env bridge (CLI/tests/local runs)
 * or host-config secret_ref bindings through the host secrets client — the
 * identical pattern the Phase 4 credential registry established for
 * generation providers.
 */

const EMBED_TIMEOUT_MS = 30_000;

abstract class BaseEmbeddingAdapter implements EmbeddingProvider {
  constructor(
    readonly definition: EmbeddingProviderDefinition,
    private readonly fetchImpl: FetchLike,
  ) {}

  async embed(texts: string[], secret: EmbeddingSecret): Promise<EmbeddingResult> {
    if (texts.length === 0) return { vectors: [], model: this.definition.model, dimensions: this.definition.dimensions };
    const { url, init } = this.request(texts, secret);
    let response: Response;
    try {
      response = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(EMBED_TIMEOUT_MS) });
    } catch (error) {
      throw new ProviderError(`${this.definition.providerId}: embedding request failed (${String(error)})`, {
        providerId: this.definition.providerId,
        category: "network",
        retryable: true,
      });
    }
    if (!response.ok) {
      throw providerErrorFromStatus(this.definition.providerId, response.status, await response.text());
    }
    const body = (await response.json()) as Record<string, unknown>;
    const vectors = this.parseVectors(body);
    if (vectors.length !== texts.length) {
      throw new ProviderError(
        `${this.definition.providerId}: embedding provider returned ${vectors.length} vectors for ${texts.length} inputs`,
        { providerId: this.definition.providerId, category: "invalid_request", retryable: false },
      );
    }
    for (const vector of vectors) {
      if (vector.length === 0) {
        throw new ProviderError(`${this.definition.providerId}: embedding provider returned an empty vector`, {
          providerId: this.definition.providerId,
          category: "invalid_request",
          retryable: false,
        });
      }
    }
    return {
      vectors,
      model: this.definition.model,
      dimensions: vectors[0]!.length,
      usage: this.parseUsage(body),
    };
  }

  async checkHealth(secret: EmbeddingSecret): Promise<{ ok: boolean; detail?: string }> {
    try {
      await this.embed(["health"], secret);
      return { ok: true };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  protected abstract request(texts: string[], secret: EmbeddingSecret): { url: string; init: RequestInit };
  protected abstract parseVectors(body: Record<string, unknown>): number[][];
  protected parseUsage(_body: Record<string, unknown>): EmbeddingResult["usage"] {
    return undefined;
  }
}

/** Gemini native embeddings: batchEmbedContents with the x-goog-api-key header. */
export class GeminiEmbeddingAdapter extends BaseEmbeddingAdapter {
  constructor(options: { fetchImpl?: FetchLike } = {}) {
    super(
      // The adapter definition is supplied by the definitions module; this
      // class implements the wire behavior for gemini-free.
      geminiFreeEmbeddingDefinition,
      options.fetchImpl ?? globalThis.fetch.bind(globalThis),
    );
  }

  protected request(texts: string[], secret: EmbeddingSecret): { url: string; init: RequestInit } {
    if (!secret.secret) throw missingCredential(this.definition.providerId);
    return {
      url: `${this.definition.endpoint}/models/${this.definition.model}:batchEmbedContents`,
      init: {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": secret.secret },
        body: JSON.stringify({
          requests: texts.map((text) => ({
            model: `models/${this.definition.model}`,
            content: { parts: [{ text }] },
          })),
        }),
      },
    };
  }

  protected parseVectors(body: Record<string, unknown>): number[][] {
    const embeddings = body["embeddings"];
    if (!Array.isArray(embeddings)) return [];
    return embeddings.map((entry) => {
      const values = (entry as { values?: unknown }).values;
      return Array.isArray(values) ? (values as number[]) : [];
    });
  }

  protected parseUsage(body: Record<string, unknown>): EmbeddingResult["usage"] {
    const metadata = body["metadata"] as { total_token_count?: number } | undefined;
    return metadata?.total_token_count !== undefined ? { totalTokens: metadata.total_token_count } : undefined;
  }
}

/** Jina: OpenAI-compatible /v1/embeddings. */
export class JinaEmbeddingAdapter extends BaseEmbeddingAdapter {
  constructor(options: { fetchImpl?: FetchLike } = {}) {
    super(jinaFreeEmbeddingDefinition, options.fetchImpl ?? globalThis.fetch.bind(globalThis));
  }

  protected request(texts: string[], secret: EmbeddingSecret): { url: string; init: RequestInit } {
    if (!secret.secret) throw missingCredential(this.definition.providerId);
    return {
      url: `${this.definition.endpoint}/embeddings`,
      init: {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${secret.secret}` },
        body: JSON.stringify({ model: this.definition.model, input: texts }),
      },
    };
  }

  protected parseVectors(body: Record<string, unknown>): number[][] {
    const data = body["data"];
    if (!Array.isArray(data)) return [];
    return data.map((entry) => {
      const embedding = (entry as { embedding?: unknown }).embedding;
      return Array.isArray(embedding) ? (embedding as number[]) : [];
    });
  }

  protected parseUsage(body: Record<string, unknown>): EmbeddingResult["usage"] {
    const usage = body["usage"] as { prompt_tokens?: number; total_tokens?: number } | undefined;
    return usage ? { inputTokens: usage.prompt_tokens, totalTokens: usage.total_tokens } : undefined;
  }
}

/** Cloudflare Workers AI run endpoint (account id is a non-secret parameter). */
export class CloudflareEmbeddingAdapter extends BaseEmbeddingAdapter {
  constructor(options: { fetchImpl?: FetchLike } = {}) {
    super(cloudflareEmbeddingDefinition, options.fetchImpl ?? globalThis.fetch.bind(globalThis));
  }

  protected request(texts: string[], secret: EmbeddingSecret): { url: string; init: RequestInit } {
    if (!secret.secret) throw missingCredential(this.definition.providerId);
    const accountId = secret.parameters?.accountId;
    if (!accountId) {
      throw new ProviderError(
        "cloudflare-workers-ai: missing the account id — set CLOUDFLARE_ACCOUNT_ID in the instance environment",
        { providerId: this.definition.providerId, category: "auth", retryable: false },
      );
    }
    return {
      url: `${this.definition.endpoint}/accounts/${encodeURIComponent(accountId)}/ai/run/${this.definition.model}`,
      init: {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${secret.secret}` },
        body: JSON.stringify({ text: texts }),
      },
    };
  }

  protected parseVectors(body: Record<string, unknown>): number[][] {
    const result = body["result"] as { data?: unknown } | undefined;
    const data = result?.data;
    // Workers AI BGE models return result.data as number[][] (one vector per input).
    if (!Array.isArray(data)) return [];
    if (data.length === 0) return [];
    const first = data[0];
    if (Array.isArray(first)) {
      // Multiple inputs: one row per input.
      return data.map((row) => (Array.isArray(row) ? (row as number[]) : []));
    }
    // Single input: a flat vector.
    return [data as number[]];
  }
}

/** Ollama local embeddings (no credential; local opt-in only). */
export class OllamaEmbeddingAdapter extends BaseEmbeddingAdapter {
  constructor(options: { fetchImpl?: FetchLike } = {}) {
    super(ollamaEmbeddingDefinition, options.fetchImpl ?? globalThis.fetch.bind(globalThis));
  }

  protected request(texts: string[]): { url: string; init: RequestInit } {
    return {
      url: `${this.definition.endpoint}/api/embed`,
      init: {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: this.definition.model, input: texts }),
      },
    };
  }

  protected parseVectors(body: Record<string, unknown>): number[][] {
    const embeddings = body["embeddings"];
    return Array.isArray(embeddings) ? (embeddings as number[][]) : [];
  }
}

function missingCredential(providerId: string): ProviderError {
  return new ProviderError(`${providerId}: no credential configured for embeddings`, {
    providerId,
    category: "auth",
    retryable: false,
  });
}

// ─── Credential resolution (env bridge + host-config bindings) ─────────────

export interface EmbeddingCredentialSourceOptions {
  env?: Record<string, string | undefined>;
  /** Host-config credential bindings (same shape as the Phase 4 generation credentials). */
  configCredentials?: Array<{ id: string; providerId: string; secretRef: unknown; enabled?: boolean }>;
  secretsClient?: SecretsClient;
  companyId?: string;
}

/**
 * Resolves embedding-provider credentials: env bridge for CLI/tests/local
 * runs, host vault secret_ref bindings under the host. Same fail-closed
 * shape as the Phase 4 registry: unresolvable credentials yield secret-less
 * secrets and the adapter rejects before any network call.
 */
export class EmbeddingCredentialSource {
  private readonly env: Record<string, string | undefined>;
  private readonly bindings = new Map<string, { secretRef: unknown }>();
  private readonly secretsClient: SecretsClient | undefined;
  private readonly companyId: string | undefined;
  private readonly maskedCache = new Map<string, string>();

  constructor(options: EmbeddingCredentialSourceOptions = {}) {
    this.env = options.env ?? {};
    this.secretsClient = options.secretsClient;
    this.companyId = options.companyId;
    for (const credential of options.configCredentials ?? []) {
      if (credential?.providerId && isSecretRefBinding(credential.secretRef) && credential.enabled !== false) {
        this.bindings.set(credential.providerId, { secretRef: credential.secretRef });
      }
    }
  }

  hasCredential(providerId: string): boolean {
    const definition = embeddingDefinitionById(providerId);
    if (!definition) return false;
    if (definition.auth.type === "none") return true;
    if (this.bindings.has(providerId)) return true;
    const envVar = EMBEDDING_CREDENTIAL_ENV_VARS[providerId];
    return Boolean(envVar && (this.env[envVar] ?? "").trim() !== "");
  }

  async resolve(providerId: string): Promise<EmbeddingSecret> {
    const definition = embeddingDefinitionById(providerId);
    if (!definition) throw new Error(`Unknown embedding provider "${providerId}"`);
    const parameters: Record<string, string> = {};
    for (const [key, envVar] of Object.entries(EMBEDDING_PARAMETER_ENV_VARS[providerId] ?? {})) {
      const value = (this.env[envVar] ?? "").trim();
      if (value !== "") parameters[key] = value;
    }
    if (definition.auth.type === "none") {
      return { providerId, reference: "local (no credential)", maskedPreview: null, parameters };
    }
    const envVar = EMBEDDING_CREDENTIAL_ENV_VARS[providerId];
    const reference = envVar ? `env:${envVar}` : `secret:${providerId}`;

    const binding = this.bindings.get(providerId);
    if (binding) {
      if (!this.secretsClient) {
        return { providerId, reference, maskedPreview: null, parameters };
      }
      try {
        const value = await this.secretsClient.resolve(binding.secretRef as never, {
          companyId: this.companyId,
          configPath: `credentials.${providerId}.secretRef`,
        });
        if (!value || value.trim() === "") throw new Error("resolved secret is empty");
        this.maskedCache.set(providerId, mask(value));
        return { providerId, reference, maskedPreview: mask(value), secret: value, parameters };
      } catch {
        return { providerId, reference, maskedPreview: null, parameters };
      }
    }

    const value = envVar ? this.env[envVar] : undefined;
    if (!value || value.trim() === "") {
      return { providerId, reference, maskedPreview: null, parameters };
    }
    this.maskedCache.set(providerId, mask(value));
    return { providerId, reference, maskedPreview: mask(value), secret: value, parameters };
  }

  maskedPreview(providerId: string): string | null {
    return this.maskedCache.get(providerId) ?? null;
  }
}

function mask(value: string): string {
  if (value.length < 12) return "••••••••";
  return `${value.slice(0, 4)}••••••••${value.slice(-4)}`;
}
