import type { EmbeddingProviderDefinition } from "./types.js";

/**
 * Verified embedding-provider definitions (Phase 5). Facts carry their
 * verification date and official source URLs, exactly like the generation
 * providers in providers/definitions.ts.
 *
 * Policy eligibility (classification/tiers.ts) and ACTIVE adapters are
 * deliberately different sets: openrouter-free is policy-eligible for the
 * public tier, but OpenRouter offers no embedding endpoint (it routes chat
 * completions), so it has no adapter and can never be selected — honest
 * exclusion, not silent substitution.
 */

const VERIFICATION_DATE = "2026-11-29";

/** Gemini Free: public tier ONLY — its free-tier terms train on submitted content. */
export const geminiFreeEmbeddingDefinition: EmbeddingProviderDefinition = {
  providerId: "gemini-free",
  displayName: "Gemini Free (embeddings)",
  credentialClass: "free",
  auth: { type: "x-goog-api-key", envVar: "GEMINI_API_KEY" },
  endpoint: "https://generativelanguage.googleapis.com/v1beta",
  model: "gemini-embedding-001",
  dimensions: 3072,
  dataUseTerms: {
    trainsOnContent: true,
    summary:
      "Google's free-tier terms: submitted content and generated responses may be used to provide, improve and develop Google products and services, and human reviewers may read API input/output — therefore public-tier content only (approved classification matrix).",
    sourceUrl: "https://aistudio.google.com/docs/terms",
  },
  verification: {
    verifiedAt: VERIFICATION_DATE,
    sourceUrls: [
      "https://aistudio.google.com/docs",
      "https://aistudio.google.com/docs/embeddings",
      "https://aistudio.google.com/docs/terms",
    ],
    notes: [
      "gemini-embedding-001 outputs 3072 dimensions (Matryoshka: 768/1536/3072); text-embedding-004 (768) remains available as a legacy model.",
      "REST: POST /v1beta/models/{model}:embedContent (batchEmbedContents for batches) with the x-goog-api-key header.",
      "Exact free-tier embedding rate limits are not published as numbers — runtime 429 handling applies.",
    ],
  },
};

/** Cloudflare Workers AI: internal-tier eligible — verified no-training terms. */
export const cloudflareEmbeddingDefinition: EmbeddingProviderDefinition = {
  providerId: "cloudflare-workers-ai",
  displayName: "Cloudflare Workers AI (embeddings)",
  credentialClass: "free",
  auth: { type: "bearer", envVar: "CLOUDFLARE_API_TOKEN" },
  endpoint: "https://api.cloudflare.com/client/v4",
  model: "@cf/baai/bge-small-en-v1.5",
  dimensions: 384,
  dataUseTerms: {
    trainsOnContent: false,
    summary:
      "Cloudflare does not use Customer Content processed by Workers AI to train AI models — verified terms make Workers AI the internal-tier-eligible embedding provider.",
    sourceUrl: "https://developers.cloudflare.com/workers-ai/platform/data-governance/",
  },
  verification: {
    verifiedAt: VERIFICATION_DATE,
    sourceUrls: [
      "https://developers.cloudflare.com/workers-ai/",
      "https://developers.cloudflare.com/workers-ai/platform/data-governance/",
      "https://developers.cloudflare.com/workers-ai/models/bge-small-en-v1.5/",
    ],
    notes: [
      "REST: POST /client/v4/accounts/{account_id}/ai/run/@cf/baai/bge-small-en-v1.5 with an API token; the account id is a non-secret parameter (CLOUDFLARE_ACCOUNT_ID).",
      "bge-small-en-v1.5 outputs 384 dimensions; bge-base-en-v1.5 (768) exists as an alternative.",
      "Free allocation exists (10k neurons/day); exact exhaustion behavior is runtime-observed.",
    ],
  },
};

/** Jina: free API tier with a key — public-tier eligible. */
export const jinaFreeEmbeddingDefinition: EmbeddingProviderDefinition = {
  providerId: "jina-free",
  displayName: "Jina Free (embeddings)",
  credentialClass: "free",
  auth: { type: "bearer", envVar: "JINA_API_KEY" },
  endpoint: "https://api.jina.ai/v1",
  model: "jina-embeddings-v3",
  dimensions: 1024,
  dataUseTerms: {
    trainsOnContent: "unknown",
    summary:
      "Jina's free API tier serves jina-embeddings-v3 with a key; data-use terms for the free tier are not verified as no-training, so the classification matrix keeps Jina eligible for public-tier content only.",
    sourceUrl: "https://jina.ai/embeddings/",
  },
  verification: {
    verifiedAt: VERIFICATION_DATE,
    sourceUrls: ["https://api.jina.ai/", "https://jina.ai/embeddings/"],
    notes: [
      "REST: POST /v1/embeddings ({model, input: string[]}) — OpenAI-compatible response shape (data[].embedding).",
      "jina-embeddings-v3 defaults to 1024 dimensions; exact free-tier rate limits are not published as numbers.",
    ],
  },
};

/** Ollama: local opt-in — never required, never external. */
export const ollamaEmbeddingDefinition: EmbeddingProviderDefinition = {
  providerId: "ollama-local",
  displayName: "Ollama (local embeddings)",
  credentialClass: "free-local",
  auth: { type: "none" },
  endpoint: "http://127.0.0.1:11434",
  model: "nomic-embed-text",
  dimensions: 768,
  dataUseTerms: {
    trainsOnContent: false,
    summary: "Self-hosted local inference — content never leaves the machine (opt-in worker-host model).",
    sourceUrl: "https://docs.ollama.com/",
  },
  verification: {
    verifiedAt: VERIFICATION_DATE,
    sourceUrls: ["https://docs.ollama.com/api/introduction.md", "https://docs.ollama.com/"],
    notes: [
      "REST: POST /api/embed ({model, input: string[]} → {embeddings: number[][]}).",
      "Requires a locally installed embedding model (e.g. `ollama pull nomic-embed-text`) — local opt-in, never required.",
    ],
  },
};

export const EMBEDDING_PROVIDER_DEFINITIONS: readonly EmbeddingProviderDefinition[] = [
  geminiFreeEmbeddingDefinition,
  cloudflareEmbeddingDefinition,
  jinaFreeEmbeddingDefinition,
  ollamaEmbeddingDefinition,
];

export const EMBEDDING_CREDENTIAL_ENV_VARS: Record<string, string> = {
  "gemini-free": "GEMINI_API_KEY",
  "cloudflare-workers-ai": "CLOUDFLARE_API_TOKEN",
  "jina-free": "JINA_API_KEY",
};

/** Non-secret provider parameters resolved from the environment (documented). */
export const EMBEDDING_PARAMETER_ENV_VARS: Record<string, Record<string, string>> = {
  "cloudflare-workers-ai": { accountId: "CLOUDFLARE_ACCOUNT_ID" },
};

export function embeddingDefinitionById(providerId: string): EmbeddingProviderDefinition | undefined {
  return EMBEDDING_PROVIDER_DEFINITIONS.find((definition) => definition.providerId === providerId);
}
