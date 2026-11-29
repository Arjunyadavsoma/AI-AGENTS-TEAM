import { describe, expect, it } from "vitest";

import { DATA_TIERS, DEFAULT_TIER_POLICIES, isDataTier, isProviderEligibleForTier } from "./tiers.js";

/**
 * Phase 3.1 section 8: negative tests for every forbidden provider/classification
 * combination. Eligibility is an allowlist — anything not explicitly eligible
 * (including unknown providers) is rejected, and the two non-external tiers
 * (confidential: deferred, restricted: never) reject everything.
 */

const KNOWN_EMBEDDING_PROVIDERS = ["gemini-free", "cloudflare-workers-ai", "openrouter-free", "jina-free"] as const;
const NON_ELIGIBLE_PROVIDERS = [
  "groq",
  "gemini",
  "sambanova",
  "some-future-embedding-provider",
  "",
] as const;

/** The approved matrix, stated once: tier -> provider -> eligible. */
const EXPECTED_MATRIX: Record<string, Record<string, boolean>> = {
  public: {
    "gemini-free": true,
    "cloudflare-workers-ai": true,
    "openrouter-free": true,
    "jina-free": true,
  },
  internal: {
    // Gemini Free trains on submitted content: public data ONLY.
    "gemini-free": false,
    "cloudflare-workers-ai": true,
    "openrouter-free": false,
    "jina-free": false,
  },
  confidential: {
    "gemini-free": false,
    "cloudflare-workers-ai": false,
    "openrouter-free": false,
    "jina-free": false,
  },
  restricted: {
    "gemini-free": false,
    "cloudflare-workers-ai": false,
    "openrouter-free": false,
    "jina-free": false,
  },
};

describe("data classification eligibility matrix", () => {
  it("covers all four tiers", () => {
    expect([...DATA_TIERS]).toEqual(["public", "internal", "confidential", "restricted"]);
    for (const tier of DATA_TIERS) expect(isDataTier(tier)).toBe(true);
    expect(isDataTier("secret")).toBe(false);
    expect(isDataTier(undefined)).toBe(false);
  });

  it("applies the approved matrix: every allowed combination passes and every forbidden combination is rejected", () => {
    for (const tier of DATA_TIERS) {
      const policy = DEFAULT_TIER_POLICIES[tier];
      for (const provider of KNOWN_EMBEDDING_PROVIDERS) {
        const eligible = isProviderEligibleForTier(policy, provider);
        expect(eligible, `${provider} on ${tier}`).toBe(EXPECTED_MATRIX[tier]![provider]);
      }
    }
  });

  it("rejects unknown-generation providers and unknown terms on every tier", () => {
    for (const tier of DATA_TIERS) {
      const policy = DEFAULT_TIER_POLICIES[tier];
      for (const provider of NON_ELIGIBLE_PROVIDERS) {
        expect(isProviderEligibleForTier(policy, provider), `"${provider}" on ${tier}`).toBe(false);
      }
    }
  });

  it("Gemini Free is public-tier only (the free-tier training-terms restriction)", () => {
    expect(isProviderEligibleForTier(DEFAULT_TIER_POLICIES.public, "gemini-free")).toBe(true);
    expect(isProviderEligibleForTier(DEFAULT_TIER_POLICIES.internal, "gemini-free")).toBe(false);
    expect(isProviderEligibleForTier(DEFAULT_TIER_POLICIES.confidential, "gemini-free")).toBe(false);
    expect(isProviderEligibleForTier(DEFAULT_TIER_POLICIES.restricted, "gemini-free")).toBe(false);
  });

  it("confidential is deferred: no provider is eligible, even the internal-eligible one", () => {
    const policy = DEFAULT_TIER_POLICIES.confidential;
    expect(policy.externalProcessing).toBe("deferred");
    expect(policy.eligibleEmbeddingProviders).toEqual([]);
    for (const provider of [...KNOWN_EMBEDDING_PROVIDERS, ...NON_ELIGIBLE_PROVIDERS]) {
      expect(isProviderEligibleForTier(policy, provider)).toBe(false);
    }
  });

  it("restricted never leaves the platform: every provider is rejected", () => {
    const policy = DEFAULT_TIER_POLICIES.restricted;
    expect(policy.externalProcessing).toBe("never");
    expect(policy.eligibleEmbeddingProviders).toEqual([]);
    for (const provider of [...KNOWN_EMBEDDING_PROVIDERS, ...NON_ELIGIBLE_PROVIDERS]) {
      expect(isProviderEligibleForTier(policy, provider)).toBe(false);
    }
  });

  it("internal permits only the verified no-training provider (Cloudflare Workers AI)", () => {
    const policy = DEFAULT_TIER_POLICIES.internal;
    expect(policy.eligibleEmbeddingProviders).toEqual(["cloudflare-workers-ai"]);
  });
});
