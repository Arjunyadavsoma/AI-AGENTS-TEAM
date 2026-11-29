import { describe, expect, it } from "vitest";

import { DEFAULT_TIER_POLICIES } from "../classification/tiers.js";
import { decideMemoryGate, detectSecretShapedContent } from "./gate.js";
import type { MemoryGateOptions } from "./gate.js";
import { MemoryWriteRejectedError } from "./types.js";

/** Gate options with full control over credentials. */
function gateOptions(overrides: Partial<MemoryGateOptions> = {}): MemoryGateOptions {
  return {
    policies: Object.fromEntries(
      Object.entries(DEFAULT_TIER_POLICIES).map(([tier, policy]) => [
        tier,
        { externalProcessing: policy.externalProcessing, eligibleEmbeddingProviders: [...policy.eligibleEmbeddingProviders] },
      ]),
    ),
    defaultTier: "public",
    localEmbeddingOptIn: false,
    activeProviders: ["gemini-free", "cloudflare-workers-ai", "jina-free", "ollama-local"],
    hasCredential: () => false,
    ...overrides,
  };
}

describe("classification gate (before every embedding request)", () => {
  it("selects a tier-eligible, credentialed provider for public content", () => {
    const decision = decideMemoryGate(
      { content: "public research note" },
      gateOptions({ hasCredential: (id) => id === "gemini-free" }),
    );
    expect(decision).toMatchObject({ tier: "public", action: "embed", providerId: "gemini-free" });
    expect(decision.logged).toContain("tier=public action=embed provider=gemini-free");
  });

  it("NEVER sends internal-tier content to Gemini Free (public-tier-only provider)", () => {
    const decision = decideMemoryGate(
      { content: "internal architecture note", labeledTier: "internal" },
      gateOptions({ hasCredential: (id) => id === "gemini-free" }), // ONLY gemini is credentialed
    );
    expect(decision.action).toBe("defer");
    expect(decision.eligibleProviders).toEqual(["cloudflare-workers-ai"]); // gemini-free excluded by policy
    expect(decision.providerId).toBeNull();
    expect(decision.reason).toContain("keyword-only");
    expect(decision.logged).toContain("tier=internal action=defer");
  });

  it("internal content embeds through the verified no-training provider when credentialed", () => {
    const decision = decideMemoryGate(
      { content: "internal architecture note", labeledTier: "internal" },
      gateOptions({ hasCredential: (id) => id === "cloudflare-workers-ai" }),
    );
    expect(decision).toMatchObject({ tier: "internal", action: "embed", providerId: "cloudflare-workers-ai" });
  });

  it("restricted content is never embedded — even with the local opt-in enabled", () => {
    const decision = decideMemoryGate(
      { content: "restricted: customer PII", labeledTier: "restricted" },
      gateOptions({ localEmbeddingOptIn: true, hasCredential: () => true }),
    );
    expect(decision.action).toBe("defer");
    expect(decision.providerId).toBeNull();
    expect(decision.reason).toContain("never leaves the platform");
  });

  it("confidential content defers (keyword-only) unless the LOCAL opt-in is enabled", () => {
    const deferred = decideMemoryGate(
      { content: "confidential strategy", labeledTier: "confidential" },
      gateOptions({ hasCredential: () => true }),
    );
    expect(deferred.action).toBe("defer");
    expect(deferred.reason).toContain("keyword-only");

    const local = decideMemoryGate(
      { content: "confidential strategy", labeledTier: "confidential" },
      gateOptions({ localEmbeddingOptIn: true, hasCredential: () => true }),
    );
    expect(local).toMatchObject({ action: "embed", providerId: "ollama-local" });
    expect(local.reason).toContain("LOCAL");
  });

  it("defers with an explicit reason when no eligible provider is credentialed — never silent", () => {
    const decision = decideMemoryGate({ content: "public note" }, gateOptions({ hasCredential: () => false }));
    expect(decision).toMatchObject({ action: "defer", providerId: null });
    expect(decision.reason).toContain("no tier-eligible embedding provider is credentialed");
    expect(decision.logged).toContain("action=defer");
  });

  it("unknown labeled tiers fall back to the configured default tier", () => {
    const decision = decideMemoryGate({ content: "note", labeledTier: "not-a-tier" }, gateOptions());
    expect(decision.tier).toBe("public");
  });

  it("rejects secret-shaped content at write time, independent of tier", () => {
    for (const content of [
      "my key is gsk-abcdefghijklmnop1234",
      "token: ghp_abcdefghijklmnopqrst",
      "AWS AKIAIOSFODNN7EXAMPLE",
      "google AIzaSyA1234567890abcdefghijklmnopqrstuv",
      "-----BEGIN RSA PRIVATE KEY-----",
    ]) {
      expect(() => decideMemoryGate({ content }, gateOptions())).toThrow(MemoryWriteRejectedError);
    }
    expect(detectSecretShapedContent("clean text")).toBeNull();
  });
});
