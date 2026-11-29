/**
 * Verified provider definitions (Phase 3 spec section 3). Every fact below was
 * verified against the listed official documentation on 2026-11-29; URLs are
 * the verification sources. Nothing here is assumed from memory or old blog
 * posts — providers whose free-tier status could not be verified carry
 * freeTierStatus "unknown" and stay disabled.
 *
 * Verification corrections vs. the Phase 1 assumptions (both from official
 * docs): SambaNova has a genuine no-card free tier; Cerebras requires a
 * verified payment method for ANY API access (its "free credit" is gated
 * behind a payment method, so it is paid opt-in).
 */

import type { CredentialClass } from "../config/schema.js";
import type { ModelCapabilities, ModelInfo, ProviderDefinition } from "./types.js";

const ALL_CAPS: ModelCapabilities = {
  toolCalling: true,
  structuredOutput: true,
  streaming: true,
  inputModalities: ["text"],
  outputModalities: ["text"],
};

function snapshot(
  providerId: string,
  modelId: string,
  verifiedAt: string,
  sourceUrl: string,
  options: { contextWindow?: number; maxOutputTokens?: number; freeTier?: ModelInfo["freeTier"]; note?: string; inputModalities?: string[] } = {},
): ModelInfo {
  return {
    providerId,
    modelId,
    contextWindow: options.contextWindow,
    maxOutputTokens: options.maxOutputTokens,
    capabilities: {
      ...ALL_CAPS,
      inputModalities: options.inputModalities ?? ["text"],
    },
    freeTier: options.freeTier ?? "unknown",
    source: "snapshot",
    verifiedAt,
    sourceUrl,
    note: options.note,
  };
}

export const VERIFICATION_DATE = "2026-11-29";

// ─── Groq ──────────────────────────────────────────────────────────────────

const GROQ_DOCS = "https://console.groq.com/docs/overview";

export const groqDefinition: ProviderDefinition = {
  providerId: "groq",
  displayName: "Groq",
  credentialClass: "free",
  freeTierStatus: "free",
  auth: { type: "bearer", envVar: "GROQ_API_KEY" },
  endpoints: {
    apiBaseUrl: "https://api.groq.com/openai/v1",
    modelsUrl: "https://api.groq.com/openai/v1/models",
    healthUrl: "https://api.groq.com/openai/v1/models",
    docsUrl: GROQ_DOCS,
  },
  capabilities: {
    generation: true,
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    modelDiscovery: true,
    embeddings: false,
    healthCheck: true,
  },
  quotaScope: {
    level: "organization",
    description:
      "Rate limits apply at the organization level, not per API key: multiple keys under one organization share the same quota and must never be treated as independent pools.",
    sourceUrl: "https://console.groq.com/docs/rate-limits",
  },
  dataUseTerms: {
    trainsOnContent: false,
    summary:
      "Services Agreement §4.2: Groq is not permitted to use inputs or outputs to train models unless explicitly granted; inference data is not retained by default (logs ≤30 days for reliability/abuse only).",
    sourceUrl: "https://console.groq.com/docs/legal/services-agreement",
  },
  paymentRequired: false,
  verification: {
    verifiedAt: VERIFICATION_DATE,
    sourceUrls: [
      GROQ_DOCS,
      "https://console.groq.com/docs/models",
      "https://console.groq.com/docs/rate-limits",
      "https://console.groq.com/docs/openai",
      "https://console.groq.com/docs/billing-faqs",
    ],
    notes: [
      "Free tier exists (payment not required; Developer tier upgrade needs a payment method).",
      "Exact free-tier rate limits remain UNKNOWN (re-verified 2026-11-29): the rate-limits page lists 30 RPM / 1K RPD / 8K TPM / 200K TPD for gpt-oss models but labels them 'base limits for the Developer plan' and never states they apply to the free tier; the earlier 250K TPM/1K RPM variant no longer appears on the page. Treat exact free-tier limits as unverifiable from docs; detect 429s at runtime.",
    ],
  },
  defaultModels: [
    snapshot("groq", "openai/gpt-oss-120b", VERIFICATION_DATE, "https://console.groq.com/docs/models", {
      contextWindow: 131_072,
      maxOutputTokens: 65_536,
      freeTier: "free",
    }),
    snapshot("groq", "openai/gpt-oss-20b", VERIFICATION_DATE, "https://console.groq.com/docs/models", {
      contextWindow: 131_072,
      maxOutputTokens: 65_536,
      freeTier: "free",
    }),
  ],
};

// ─── Gemini (Google Generative Language API) ──────────────────────────────

const GEMINI_DOCS = "https://aistudio.google.com/docs";

export const geminiDefinition: ProviderDefinition = {
  providerId: "gemini",
  displayName: "Gemini (Google AI)",
  credentialClass: "free",
  freeTierStatus: "free",
  auth: { type: "x-goog-api-key", envVar: "GEMINI_API_KEY" },
  endpoints: {
    apiBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    modelsUrl: "https://generativelanguage.googleapis.com/v1beta/models",
    healthUrl: "https://generativelanguage.googleapis.com/v1beta/models",
    docsUrl: GEMINI_DOCS,
  },
  capabilities: {
    generation: true,
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    modelDiscovery: true,
    embeddings: false, // embeddings ride the Phase 5 architecture behind the classification gate
    healthCheck: true,
  },
  quotaScope: {
    level: "project",
    description:
      "Rate limits are applied per project, not per API key; free-tier requests reset daily at midnight Pacific. Exact standard free-tier RPM/TPM/RPD are not published (viewable per project in AI Studio).",
    sourceUrl: "https://aistudio.google.com/docs/rate-limits",
  },
  dataUseTerms: {
    trainsOnContent: true,
    summary:
      "Free-tier terms: Google uses submitted content and generated responses to provide, improve and develop products, and human reviewers may read it. Paid tier does not. The Phase 1 classification matrix therefore restricts Gemini Free to PUBLIC-tier content only.",
    sourceUrl: "https://aistudio.google.com/docs/terms",
  },
  paymentRequired: false,
  verification: {
    verifiedAt: VERIFICATION_DATE,
    sourceUrls: [
      GEMINI_DOCS,
      "https://aistudio.google.com/docs/api-key",
      "https://aistudio.google.com/docs/models",
      "https://aistudio.google.com/docs/pricing",
      "https://aistudio.google.com/docs/rate-limits",
      "https://aistudio.google.com/docs/terms",
      "https://aistudio.google.com/docs/function-calling",
      "https://aistudio.google.com/docs/structured-output",
    ],
    notes: [
      "Native generateContent/streamGenerateContent API used (still documented in the API reference); the OpenAI-compatible base also exists at /v1beta/openai/.",
      "TRANSPORT CAVEAT (re-verified 2026-11-29): the official function-calling page now documents the new Interactions API (typed inputs, no contents/role shape) and no longer shows a generateContent function-calling round-trip. This adapter's multi-turn tool-result wire shape (role + functionResponse parts) is therefore UNVERIFIED against current official examples — verify against the live API or migrate to the Interactions API before production tool use. Basic generation/streaming/models calls use the documented generateContent endpoints.",
      "Free-tier models per pricing page: gemini-4-hydrogen, gemini-3.8-flash, gemini-3.6-flash, gemini-3.5-flash-lite, gemini-3.1-flash-lite; gemini-4-carbon/argon/neon are NOT free.",
      "Gemini 4 family context: 1M tokens; Gemini 3.x context windows are not published on the models page (left unset here rather than guessed).",
    ],
  },
  defaultModels: [
    snapshot("gemini", "gemini-4-hydrogen", VERIFICATION_DATE, "https://aistudio.google.com/docs/models", {
      contextWindow: 1_048_576,
      freeTier: "free",
    }),
    snapshot("gemini", "gemini-3.8-flash", VERIFICATION_DATE, "https://aistudio.google.com/docs/models", {
      freeTier: "free",
      note: "Context window not published on the models page; discover dynamically.",
    }),
    snapshot("gemini", "gemini-3.6-flash", VERIFICATION_DATE, "https://aistudio.google.com/docs/models", {
      freeTier: "free",
      note: "Context window not published on the models page; discover dynamically.",
    }),
    snapshot("gemini", "gemini-3.5-flash-lite", VERIFICATION_DATE, "https://aistudio.google.com/docs/models", {
      freeTier: "free",
      note: "Context window not published on the models page; discover dynamically.",
    }),
    snapshot("gemini", "gemini-3.1-flash-lite", VERIFICATION_DATE, "https://aistudio.google.com/docs/models", {
      freeTier: "free",
      note: "Context window not published on the models page; discover dynamically.",
    }),
  ],
};

// ─── OpenRouter ────────────────────────────────────────────────────────────

const OPENROUTER_DOCS = "https://openrouter.ai/docs/api-reference/overview";

export const openrouterDefinition: ProviderDefinition = {
  providerId: "openrouter",
  displayName: "OpenRouter",
  credentialClass: "free",
  freeTierStatus: "free",
  auth: { type: "bearer", envVar: "OPENROUTER_API_KEY" },
  endpoints: {
    apiBaseUrl: "https://openrouter.ai/api/v1",
    modelsUrl: "https://openrouter.ai/api/v1/models",
    healthUrl: "https://openrouter.ai/api/v1/models",
    docsUrl: OPENROUTER_DOCS,
  },
  capabilities: {
    generation: true,
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    modelDiscovery: true,
    embeddings: false,
    healthCheck: true,
  },
  quotaScope: {
    level: "account",
    description:
      "Free-model limits are per ACCOUNT (organization): extra accounts or API keys do not raise them. Without purchased credits: 20 requests/min, 50 free-model requests/day; with ≥10 credits purchased: 1000 free-model requests/day.",
    sourceUrl: "https://openrouter.ai/docs/limits",
  },
  // Published free-model numbers (Phase 4 ledger): the WITHOUT-credits tier —
  // the 1000/day tier requires purchased credits (a paid state, never automatic).
  quotaLimits: {
    requestsPerMinute: 20,
    requestsPerDay: 50,
    appliesTo: "free-tier-models",
    note: "Without purchased credits: 20 requests/min and 50 free-model requests/day per account. The 1000/day tier requires ≥10 purchased credits — a paid state this platform never enters automatically.",
    sourceUrl: "https://openrouter.ai/docs/limits",
  },
  dataUseTerms: {
    trainsOnContent: "unknown",
    summary:
      "OpenRouter does not log prompts/completions by default and does not route to providers that train on your data unless you enable it; training is opt-in. Per-downstream-model terms still apply — the model-level classification gate treats non-:free models as paid and verifies per model.",
    sourceUrl: "https://openrouter.ai/docs/guides/privacy/data-collection",
  },
  paymentRequired: false,
  verification: {
    verifiedAt: VERIFICATION_DATE,
    sourceUrls: [
      OPENROUTER_DOCS,
      "https://openrouter.ai/docs/limits",
      "https://openrouter.ai/docs/faq",
      "https://openrouter.ai/docs/guides/overview/models",
      "https://openrouter.ai/docs/guides/features/tool-calling",
      "https://openrouter.ai/docs/guides/features/structured-outputs",
      "https://openrouter.ai/docs/guides/privacy/data-collection",
    ],
    notes: [
      "Free-tier eligibility is MODEL-level: only `:free`-suffixed catalog entries are free; the registry enforces this rule for discovered models.",
      "A model that is free today may not remain free: eligibility is re-derived at discovery time, never hardcoded permanently.",
      "The models catalog is live-verified (476 entries on 2026-11-29); the registry relies on discovery, not a frozen snapshot.",
    ],
  },
  defaultModels: [], // discovery-driven; model-level :free rule decides free-tier eligibility
};

// ─── Cerebras ──────────────────────────────────────────────────────────────

const CEREBRAS_DOCS = "https://inference-docs.cerebras.ai/";

export const cerebrasDefinition: ProviderDefinition = {
  providerId: "cerebras",
  displayName: "Cerebras",
  credentialClass: "paid",
  freeTierStatus: "paid",
  auth: { type: "bearer", envVar: "CEREBRAS_API_KEY" },
  endpoints: {
    apiBaseUrl: "https://api.cerebras.ai/v1",
    modelsUrl: "https://api.cerebras.ai/v1/models",
    healthUrl: "https://api.cerebras.ai/v1/models",
    docsUrl: CEREBRAS_DOCS,
  },
  capabilities: {
    generation: true,
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    modelDiscovery: true,
    embeddings: false,
    healthCheck: true,
  },
  quotaScope: {
    level: "organization",
    description:
      "Rate limits apply at the organization level, not the user level. There is no always-free tier: any API access requires a verified payment method; the one-time $5 promo credit expires 30 days after activation.",
    sourceUrl: "https://inference-docs.cerebras.ai/support/rate-limits.md",
  },
  dataUseTerms: {
    trainsOnContent: false,
    summary: "Terms of Service grant no right to use Service Content for training or fine-tuning models.",
    sourceUrl: "https://www.cerebras.ai/terms-of-service",
  },
  paymentRequired: true,
  verification: {
    verifiedAt: VERIFICATION_DATE,
    sourceUrls: [
      CEREBRAS_DOCS,
      "https://inference-docs.cerebras.ai/support/rate-limits.md",
      "https://inference-docs.cerebras.ai/resources/openai.md",
      "https://inference-docs.cerebras.ai/capabilities/tool-use.md",
      "https://inference-docs.cerebras.ai/capabilities/structured-outputs.md",
      "https://www.cerebras.ai/pricing",
    ],
    notes: [
      "PAID opt-in confirmed: skipping the payment method at sign-up leaves Playground AND API inactive.",
      "gpt-oss-120b rejects requests combining `tools` and `response_format` — capability noted at the model level.",
      "gpt-oss-120b context is 65k on the (payment-gated) free-trial tier, 131k paid.",
    ],
  },
  defaultModels: [
    snapshot("cerebras", "gpt-oss-120b", VERIFICATION_DATE, "https://inference-docs.cerebras.ai/models/overview", {
      contextWindow: 65_536,
      freeTier: "paid",
      note: "65k context on the payment-gated trial tier (131k on paid); cannot combine tools with response_format.",
    }),
    snapshot("cerebras", "qwen-3.8-27b", VERIFICATION_DATE, "https://inference-docs.cerebras.ai/models/overview", {
      contextWindow: 64_000,
      freeTier: "paid",
      note: "64k context on the trial tier (128k paid).",
    }),
  ],
};

// ─── SambaNova ─────────────────────────────────────────────────────────────

const SAMBANOVA_DOCS = "https://docs.sambanova.ai/docs/en/get-started/quickstart.md";

export const sambanovaDefinition: ProviderDefinition = {
  providerId: "sambanova",
  displayName: "SambaNova",
  credentialClass: "free",
  freeTierStatus: "free",
  auth: { type: "bearer", envVar: "SAMBANOVA_API_KEY" },
  endpoints: {
    apiBaseUrl: "https://api.sambanova.ai/v1",
    modelsUrl: "https://api.sambanova.ai/v1/models",
    healthUrl: "https://api.sambanova.ai/v1/models",
    docsUrl: SAMBANOVA_DOCS,
  },
  capabilities: {
    generation: true,
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    modelDiscovery: true,
    embeddings: false,
    healthCheck: true,
  },
  quotaScope: {
    level: "account",
    description:
      "Free tier applies when no payment method is linked; limits are per USER (account-effective): each user can generate and use up to 25 API keys (https://docs.sambanova.ai/docs/en/get-started/api-keys-urls.md), and adding keys never multiplies quota. Free: gpt-oss-120b and gemma-4-31B-it at 20 RPM / 20 requests/day / 200K tokens/day. Developer tier (payment linked): 60 RPM / 12K RPD per model, 20M tokens/day across models.",
    sourceUrl: "https://docs.sambanova.ai/docs/en/models/rate-limits.md",
  },
  // Published free-tier numbers (Phase 4 ledger): per USER, so each quota POOL
  // (one user's account) carries these. Unknown per-model numbers stay out.
  quotaLimits: {
    requestsPerMinute: 20,
    requestsPerDay: 20,
    tokensPerDay: 200_000,
    appliesTo: "free-tier-models",
    note: "Free tier (no payment method linked): gpt-oss-120b and gemma-4-31B-it at 20 RPM / 20 requests/day / 200K tokens/day, per user. Other models' limits are unpublished (unknown) — runtime-enforced via 429 handling.",
    sourceUrl: "https://docs.sambanova.ai/docs/en/models/rate-limits.md",
  },
  dataUseTerms: {
    trainsOnContent: false,
    summary:
      "Cloud End-User License Agreement: SambaNova may access/store/process Customer Content solely to provide the Service; no training on Customer Content.",
    sourceUrl: "https://sambanova.ai/cloud-end-user-license-agreement",
  },
  paymentRequired: false,
  verification: {
    verifiedAt: VERIFICATION_DATE,
    sourceUrls: [
      SAMBANOVA_DOCS,
      "https://docs.sambanova.ai/docs/en/get-started/api-keys-urls.md",
      "https://docs.sambanova.ai/docs/en/models/rate-limits.md",
      "https://docs.sambanova.ai/docs/en/models/sambacloud-models.md",
      "https://docs.sambanova.ai/docs/en/features/openai-compatibility.md",
      "https://docs.sambanova.ai/docs/en/features/function-calling.md",
      "https://sambanova.ai/cloud-end-user-license-agreement",
    ],
    notes: [
      "Genuine free tier verified (no payment method required) — corrects the Phase 1 assumption.",
      "Free-tier limits for MiniMax-M3.1-Flash and GLM-5.3 are not published: their snapshots carry freeTier 'unknown' and the registry treats them as not free-tier eligible until verified.",
    ],
  },
  defaultModels: [
    snapshot("sambanova", "gpt-oss-120b", VERIFICATION_DATE, "https://docs.sambanova.ai/docs/en/models/sambacloud-models.md", {
      contextWindow: 131_072,
      freeTier: "free",
      note: "Free tier: 20 RPM / 20 requests/day / 200K tokens/day (account-level).",
    }),
    snapshot("sambanova", "gemma-4-31B-it", VERIFICATION_DATE, "https://docs.sambanova.ai/docs/en/models/sambacloud-models.md", {
      contextWindow: 131_072,
      freeTier: "free",
      note: "Free tier: 20 RPM / 20 requests/day / 200K tokens/day (account-level).",
    }),
    snapshot("sambanova", "MiniMax-M3.1-Flash", VERIFICATION_DATE, "https://docs.sambanova.ai/docs/en/models/sambacloud-models.md", {
      contextWindow: 1_048_576,
      freeTier: "unknown",
      note: "Free-tier limits not published; treat as not free-tier eligible until verified.",
      inputModalities: ["text", "image", "video"],
    }),
    snapshot("sambanova", "GLM-5.3", VERIFICATION_DATE, "https://docs.sambanova.ai/docs/en/models/sambacloud-models.md", {
      contextWindow: 1_048_576,
      freeTier: "unknown",
      note: "Free-tier limits not published; treat as not free-tier eligible until verified.",
    }),
  ],
};

// ─── Mistral ────────────────────────────────────────────────────────────────

const MISTRAL_DOCS = "https://docs.mistral.ai/";

export const mistralDefinition: ProviderDefinition = {
  providerId: "mistral",
  displayName: "Mistral",
  credentialClass: "paid",
  freeTierStatus: "paid",
  auth: { type: "bearer", envVar: "MISTRAL_API_KEY" },
  endpoints: {
    apiBaseUrl: "https://api.mistral.ai/v1",
    modelsUrl: "https://api.mistral.ai/v1/models",
    healthUrl: "https://api.mistral.ai/v1/models",
    docsUrl: MISTRAL_DOCS,
  },
  capabilities: {
    generation: true,
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    modelDiscovery: true,
    embeddings: false,
    healthCheck: true,
  },
  quotaScope: {
    level: "account",
    description:
      "No free API tier: creating API keys and using the API require billing activation (pay-as-you-go). PAYG rate limits are shown per model in the admin panel, not published in docs.",
    sourceUrl: "https://docs.mistral.ai/admin/billing-usage/usage-limits",
  },
  dataUseTerms: {
    trainsOnContent: "unknown",
    summary:
      "Input/output data may be included in training programs unless opted out (admin panel toggle; opt-out available at any time). Zero Data Retention is a separate paid-tier control.",
    sourceUrl: "https://help.mistral.ai/en/articles/455207-can-i-opt-out-of-my-input-or-output-data-being-used-for-training",
  },
  paymentRequired: true,
  verification: {
    verifiedAt: VERIFICATION_DATE,
    sourceUrls: [
      MISTRAL_DOCS,
      "https://docs.mistral.ai/admin/billing-usage/usage-limits",
      "https://docs.mistral.ai/api/endpoint/models",
      "https://docs.mistral.ai/api/endpoint/chat",
      "https://docs.mistral.ai/inference/pricing",
      "https://docs.mistral.ai/resources/migration-guides",
    ],
    notes: [
      "PAID confirmed: the free mode's monthly budget covers only Vibe/Studio, not API access; API keys require billing activation.",
      "Never selected as a fallback; explicit paid authorization required for any use.",
    ],
  },
  defaultModels: [
    snapshot("mistral", "mistral-large-4-0", VERIFICATION_DATE, "https://docs.mistral.ai/models/mistral-large-4", {
      contextWindow: 1_048_576,
      freeTier: "paid",
    }),
    snapshot("mistral", "mistral-small-4-0-26-03", VERIFICATION_DATE, "https://docs.mistral.ai/models/mistral-small-4-0-26-03", {
      contextWindow: 262_144,
      freeTier: "paid",
    }),
    snapshot("mistral", "ministral-3-14b-25-12", VERIFICATION_DATE, "https://docs.mistral.ai/models/ministral-3-14b-25-12", {
      contextWindow: 262_144,
      freeTier: "paid",
    }),
  ],
};

// ─── Ollama ────────────────────────────────────────────────────────────────

const OLLAMA_DOCS = "https://github.com/ollama/ollama/blob/main/docs/api.md";

export const ollamaDefinition: ProviderDefinition = {
  providerId: "ollama",
  displayName: "Ollama (self-hosted)",
  credentialClass: "free-local",
  freeTierStatus: "free-local",
  auth: { type: "none" },
  endpoints: {
    apiBaseUrl: "http://127.0.0.1:11434/v1",
    modelsUrl: "http://127.0.0.1:11434/api/tags",
    healthUrl: "http://127.0.0.1:11434/api/version",
    docsUrl: OLLAMA_DOCS,
  },
  capabilities: {
    generation: true,
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    modelDiscovery: true,
    embeddings: false,
    healthCheck: true,
  },
  quotaScope: {
    level: "local",
    description:
      "Local and self-hosted: requests never leave the machine, no account or key required, unlimited local usage. No cloud free tier for the API (Ollama Cloud is pay-per-token).",
    sourceUrl: "https://docs.ollama.com/api/introduction.md",
  },
  dataUseTerms: {
    trainsOnContent: false,
    summary: "Local requests stay on the machine; no cloud account or key involved. No data-use terms apply to local inference.",
    sourceUrl: "https://docs.ollama.com/api/introduction.md",
  },
  paymentRequired: false,
  verification: {
    verifiedAt: VERIFICATION_DATE,
    sourceUrls: [
      OLLAMA_DOCS,
      "https://docs.ollama.com/api/openai-compatibility.md",
      "https://docs.ollama.com/api/introduction.md",
      "https://ollama.com/pricing",
    ],
    notes: [
      "Default endpoint http://127.0.0.1:11434 — configurable; a local endpoint must NEVER be assumed available: health checks gate usage (spec section 3).",
      "OpenAI-compatible /v1 endpoints with caveats: tool_choice, logit_bias, user and n are unsupported on chat completions; images are base64-only.",
      "No local model is required during Phase 3 tests: adapters are verified against deterministic mocks.",
      "Context windows are model-file dependent (num_ctx) — discovered models may not report them.",
    ],
  },
  defaultModels: [], // local: whatever is pulled; discovery via /api/tags
};

// ─── Registry of definitions ────────────────────────────────────────────────

/** All verified provider definitions, in the approved rollout order. */
export const PROVIDER_DEFINITIONS: readonly ProviderDefinition[] = [
  groqDefinition,
  geminiDefinition,
  openrouterDefinition,
  cerebrasDefinition,
  sambanovaDefinition,
  mistralDefinition,
  ollamaDefinition,
];

export function providerDefinitionById(providerId: string): ProviderDefinition | undefined {
  return PROVIDER_DEFINITIONS.find((definition) => definition.providerId === providerId);
}

/** Credential env var names per provider (from the verified auth specs). */
export const PROVIDER_CREDENTIAL_ENV_VARS: Readonly<Record<string, string | undefined>> = {
  groq: "GROQ_API_KEY",
  gemini: "GEMINI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  cerebras: "CEREBRAS_API_KEY",
  sambanova: "SAMBANOVA_API_KEY",
  mistral: "MISTRAL_API_KEY",
  ollama: undefined, // local: no auth
};

// Re-export CredentialClass so consumers of definitions don't need config/schema.
export type { CredentialClass };
