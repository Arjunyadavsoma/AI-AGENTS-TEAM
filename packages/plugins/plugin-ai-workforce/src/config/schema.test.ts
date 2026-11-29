import { describe, expect, it } from "vitest";

import { platformConfigSchema } from "./schema.js";

describe("platformConfigSchema defaults", () => {
  it("parses empty input into the approved defaults", () => {
    const config = platformConfigSchema.parse({});
    expect(config.budget.zeroCostDefault).toBe(true);
    expect(config.budget.paidRoutingEnabled).toBe(false);
    expect(config.budget.onFreeExhaustion).toBe("queue");
    expect(config.classification.defaultTier).toBe("restricted");
    expect(config.worker.hosting).toBe("undecided");
    expect(config.worker.outboundOnly).toBe(true);
    expect(config.storage.provider).toBe("upstream-storage-service");
    for (const id of ["groq", "gemini", "openrouter", "cerebras", "sambanova", "mistral", "ollama"]) {
      expect(config.providers[id]?.enabled).toBe(false);
    }
    expect(config.providers.cerebras?.credentialClass).toBe("paid");
    expect(config.providers.mistral?.credentialClass).toBe("paid");
    expect(config.providers.ollama?.credentialClass).toBe("free-local");
    expect(config.providers.groq?.credentialClass).toBe("free");
    // Features activate with their phases: memory shipped with Phase 5 and
    // research with Phase 6 (the classification gate and free backends
    // govern them); later features stay off.
    expect(config.features).toEqual({ memory: true, research: true, workforce: false, approvals: false, observability: false });
    // Phase 5 memory defaults.
    expect(config.memory.localEmbeddingOptIn).toBe(false);
    expect(config.memory.defaultTtlDays).toBe(180);
    expect(config.memory.recallK).toBe(8);
    // Phase 6 research defaults (free backends only).
    expect(config.research.searxngUrl).toBeUndefined();
    expect(config.research.maxSources).toBe(12);
    expect(config.research.maxSubqueries).toBe(4);
  });

  it("keeps all four classification tiers with the approved eligibility matrix", () => {
    const { tiers } = platformConfigSchema.parse({}).classification;
    expect(tiers.public?.externalProcessing).toBe("allowed");
    expect(tiers.public?.eligibleEmbeddingProviders).toContain("gemini-free");
    expect(tiers.internal?.eligibleEmbeddingProviders).toEqual(["cloudflare-workers-ai"]);
    expect(tiers.internal?.eligibleEmbeddingProviders).not.toContain("gemini-free");
    expect(tiers.confidential?.externalProcessing).toBe("deferred");
    expect(tiers.confidential?.eligibleEmbeddingProviders).toEqual([]);
    expect(tiers.restricted?.externalProcessing).toBe("never");
    expect(tiers.restricted?.eligibleEmbeddingProviders).toEqual([]);
  });

  it("has no representable paid-routing state (schema-level zero-cost enforcement)", () => {
    expect(() => platformConfigSchema.parse({ budget: { paidRoutingEnabled: true } })).toThrow();
    expect(() => platformConfigSchema.parse({ budget: { zeroCostDefault: false } })).toThrow();
    expect(() => platformConfigSchema.parse({ budget: { onFreeExhaustion: "escalate-paid" } })).toThrow();
  });

  it("rejects enabling a paid provider through configuration", () => {
    expect(() =>
      platformConfigSchema.parse({ providers: { cerebras: { enabled: true, credentialClass: "paid" } } }),
    ).toThrow(/paid/);
  });

  it("rejects unknown keys, including secret-looking fields (fail loudly, never strip)", () => {
    expect(() => platformConfigSchema.parse({ providers: { groq: { enabled: true, apiKey: "x" } } })).toThrow(/apiKey/);
    expect(() => platformConfigSchema.parse({ features: { memmory: true } })).toThrow();
  });

  it("rejects a never/deferred tier that lists external providers", () => {
    const tiers = {
      public: { externalProcessing: "allowed", eligibleEmbeddingProviders: [] },
      internal: { externalProcessing: "allowed", eligibleEmbeddingProviders: [] },
      confidential: { externalProcessing: "deferred", eligibleEmbeddingProviders: [] },
      restricted: { externalProcessing: "never", eligibleEmbeddingProviders: ["gemini-free"] },
    };
    expect(() => platformConfigSchema.parse({ classification: { tiers } })).toThrow(/restricted/);
  });

  it("rejects configs missing a canonical tier", () => {
    expect(() =>
      platformConfigSchema.parse({ classification: { tiers: { public: { externalProcessing: "allowed" } } } }),
    ).toThrow(/confidential|internal|restricted/);
  });
});
