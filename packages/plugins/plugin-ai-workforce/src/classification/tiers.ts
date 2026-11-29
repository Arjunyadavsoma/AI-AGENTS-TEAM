/**
 * Data classification tiers for the embedding eligibility gate
 * (approved plan, Phase 1 Rev 2 Section 9.1 / master prompt Part 6.D).
 *
 * The gate runs server-side before every embedding request. Unknown content
 * defaults to the most restrictive tier; upgrades only happen through human
 * labeling or verified public provenance. The Phase 5 memory system enforces
 * this policy; the policy constants land now so the foundation carries them.
 */

/** The four canonical classification levels, most restrictive last. */
export const DATA_TIERS = ["public", "internal", "confidential", "restricted"] as const;
export type DataTier = (typeof DATA_TIERS)[number];

/** How content of a tier may be processed by external providers. */
export type ExternalProcessingPolicy = "allowed" | "deferred" | "never";

export interface TierPolicyDefinition {
  /**
   * allowed  = tier-eligible external providers may process this content.
   * deferred = keyword-search indexing only; vector indexing waits until an
   *            approved provider for the tier exists (or a local opt-in).
   * never    = content never leaves the platform under any circumstances.
   */
  externalProcessing: ExternalProcessingPolicy;
  /** Embedding providers whose documented terms make them eligible for this tier. */
  eligibleEmbeddingProviders: string[];
  /** Why this policy holds — kept next to the policy so they never drift apart. */
  rationale: string;
}

/**
 * Approved eligibility matrix (verified against provider terms 2026-11-28):
 * - Gemini free-tier terms: "Google uses the content you submit to the
 *   Services and any generated responses to provide, improve, and develop
 *   Google products and services and machine learning technologies" and
 *   "human reviewers may read, annotate, and process your API input and
 *   output" — therefore Gemini Free is eligible for public-tier content only.
 * - Cloudflare Workers AI data-usage terms: "Cloudflare does not use Customer
 *   Content processed by Workers AI to train AI models" — eligible for
 *   internal-tier content.
 */
export const DEFAULT_TIER_POLICIES: Record<DataTier, TierPolicyDefinition> = {
  public: {
    externalProcessing: "allowed",
    eligibleEmbeddingProviders: ["gemini-free", "cloudflare-workers-ai", "openrouter-free", "jina-free"],
    rationale:
      "Already-public or explicitly public-safe artifacts (e.g. research records built exclusively from public web sources). Gemini Free may process this tier; its free-tier data-use terms are the reason every other tier is excluded from it.",
  },
  internal: {
    externalProcessing: "allowed",
    eligibleEmbeddingProviders: ["cloudflare-workers-ai"],
    rationale:
      "Internal reports, task and project documentation, non-sensitive organizational memory. Cloudflare's verified no-training terms make Workers AI eligible; Gemini Free is not eligible for non-public content.",
  },
  confidential: {
    externalProcessing: "deferred",
    eligibleEmbeddingProviders: [],
    rationale:
      "Proprietary code, strategy, financials, unreleased product details. No free external embedding provider with verified no-training terms exists today: vector indexing is deferred and keyword search stays functional. Local (Ollama) remains a future worker-host opt-in, never required.",
  },
  restricted: {
    externalProcessing: "never",
    eligibleEmbeddingProviders: [],
    rationale:
      "Credentials, personal data, customer-identifying data, NDA material. Never leaves the platform for embedding; secret material is blocked from memory records at write time by policy, independent of this gate.",
  },
};

export function isDataTier(value: unknown): value is DataTier {
  return typeof value === "string" && (DATA_TIERS as readonly string[]).includes(value);
}

/**
 * The embedding gate calls this before any embedding request (enforced in
 * Phase 5; the types and policy constants land in Phase 2). A provider that
 * is not explicitly eligible for the tier is treated as ineligible —
 * eligibility is an allowlist, never a denylist.
 */
export function isProviderEligibleForTier(
  policy: { externalProcessing: ExternalProcessingPolicy; eligibleEmbeddingProviders: string[] },
  providerId: string,
): boolean {
  return policy.externalProcessing === "allowed" && policy.eligibleEmbeddingProviders.includes(providerId);
}
