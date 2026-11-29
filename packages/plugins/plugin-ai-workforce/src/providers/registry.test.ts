import { describe, expect, it } from "vitest";

import { PROVIDER_DEFINITIONS, VERIFICATION_DATE } from "./definitions.js";
import { CapabilityNotSupportedError, ModelNotFoundError } from "./registry-errors.js";
import { ModelRegistry } from "./registry.js";

function makeRegistry(): ModelRegistry {
  return new ModelRegistry(PROVIDER_DEFINITIONS);
}

describe("definitions integrity (verified facts)", () => {
  it("lists all seven providers in the approved rollout order", () => {
    expect(PROVIDER_DEFINITIONS.map((definition) => definition.providerId)).toEqual([
      "groq",
      "gemini",
      "openrouter",
      "cerebras",
      "sambanova",
      "mistral",
      "ollama",
    ]);
  });

  it("carries verification dates and source URLs for every provider", () => {
    for (const definition of PROVIDER_DEFINITIONS) {
      expect(definition.verification.verifiedAt).toBe(VERIFICATION_DATE);
      expect(definition.verification.sourceUrls.length).toBeGreaterThanOrEqual(4);
      expect(definition.endpoints.docsUrl).toMatch(/^https:\/\//);
      expect(definition.quotaScope.sourceUrl).toMatch(/^https:\/\//);
      expect(definition.dataUseTerms.sourceUrl).toMatch(/^https:\/\//);
    }
  });

  it("records the verified quota scopes", () => {
    const scopes = Object.fromEntries(
      PROVIDER_DEFINITIONS.map((definition) => [definition.providerId, definition.quotaScope.level]),
    );
    expect(scopes).toEqual({
      groq: "organization",
      gemini: "project",
      openrouter: "account",
      cerebras: "organization",
      sambanova: "account",
      mistral: "account",
      ollama: "local",
    });
  });

  it("marks exactly the paid providers, and only those require payment", () => {
    const paid = PROVIDER_DEFINITIONS.filter((definition) => definition.credentialClass === "paid");
    expect(paid.map((definition) => definition.providerId).sort()).toEqual(["cerebras", "mistral"]);
    for (const definition of PROVIDER_DEFINITIONS) {
      expect(definition.paymentRequired).toBe(definition.credentialClass === "paid");
    }
  });

  it("records Gemini's free-tier training terms (the classification-gate fact)", () => {
    const gemini = PROVIDER_DEFINITIONS.find((definition) => definition.providerId === "gemini");
    expect(gemini?.dataUseTerms.trainsOnContent).toBe(true);
    expect(gemini?.dataUseTerms.summary).toContain("PUBLIC-tier");
  });

  it("declares generation capabilities accurately and defers embeddings to Phase 5", () => {
    for (const definition of PROVIDER_DEFINITIONS) {
      expect(definition.capabilities.generation).toBe(true);
      expect(definition.capabilities.streaming).toBe(true);
      expect(definition.capabilities.embeddings).toBe(false);
    }
  });
});

describe("ModelRegistry", () => {
  it("seeds verified model snapshots", () => {
    const registry = makeRegistry();
    const model = registry.lookup("groq", "openai/gpt-oss-120b");
    expect(model).toMatchObject({ contextWindow: 131_072, freeTier: "free", source: "snapshot" });
    expect(registry.lookup("mistral", "mistral-large-4-0")).toMatchObject({ freeTier: "paid" });
  });

  it("throws a clear ModelNotFoundError naming available models", () => {
    const registry = makeRegistry();
    expect(() => registry.requireModel("groq", "nope")).toThrow(ModelNotFoundError);
    try {
      registry.requireModel("groq", "nope");
    } catch (error) {
      expect((error as ModelNotFoundError).message).toContain("openai/gpt-oss-120b");
    }
  });

  it("rejects unsupported capability requests before contacting the provider", () => {
    const registry = makeRegistry();
    registry.applyOverrides("groq", [{ modelId: "openai/gpt-oss-120b", toolCalling: false }]);
    expect(() => registry.requireCapabilities("groq", "openai/gpt-oss-120b", { toolCalling: true })).toThrow(
      CapabilityNotSupportedError,
    );
    expect(() => registry.requireCapabilities("groq", "openai/gpt-oss-120b", { structuredOutput: true })).not.toThrow();
  });

  it("layers discovery over snapshots and applies configured overrides", () => {
    const registry = makeRegistry();
    registry.registerDiscovered("openrouter", [
      {
        providerId: "openrouter",
        modelId: "some/model:free",
        capabilities: {
          toolCalling: true,
          structuredOutput: true,
          streaming: true,
          inputModalities: ["text"],
          outputModalities: ["text"],
        },
        freeTier: "free",
        source: "discovered",
      },
      {
        providerId: "openrouter",
        modelId: "some/paid-model",
        capabilities: {
          toolCalling: true,
          structuredOutput: true,
          streaming: true,
          inputModalities: ["text"],
          outputModalities: ["text"],
        },
        freeTier: "paid",
        source: "discovered",
      },
    ]);
    expect(registry.isFreeTierEligible("openrouter", "some/model:free")).toBe(true);
    expect(registry.isFreeTierEligible("openrouter", "some/paid-model")).toBe(false);

    registry.applyOverrides("openrouter", [{ modelId: "some/paid-model", freeTier: "free", contextWindow: 8192 }]);
    expect(registry.isFreeTierEligible("openrouter", "some/paid-model")).toBe(true);
    expect(registry.lookup("openrouter", "some/paid-model")).toMatchObject({
      contextWindow: 8192,
      source: "override",
    });
  });

  it("creates conservative entries for overrides of unknown models (capabilities default off)", () => {
    const registry = makeRegistry();
    registry.applyOverrides("gemini", [{ modelId: "gemini-x-future", contextWindow: 65_536 }]);
    expect(registry.lookup("gemini", "gemini-x-future")).toMatchObject({ freeTier: "unknown", source: "override" });
    expect(registry.lookup("gemini", "gemini-x-future")?.capabilities.toolCalling).toBe(false);
  });

  it("treats unknown free-tier status as NOT free-tier eligible (fail conservative)", () => {
    const registry = makeRegistry();
    expect(registry.isFreeTierEligible("sambanova", "MiniMax-M3.1-Flash")).toBe(false); // unknown, not verified
    expect(registry.isFreeTierEligible("sambanova", "gpt-oss-120b")).toBe(true); // verified free
    expect(registry.isFreeTierEligible("ollama", "llama3.2:1b")).toBe(false); // not registered at all
  });

  it("preserves agent model preferences through overrides", () => {
    const registry = makeRegistry();
    registry.applyOverrides("gemini", [{ modelId: "gemini-4-hydrogen", contextWindow: 2_000_000, note: "pinned by operator" }]);
    expect(registry.lookup("gemini", "gemini-4-hydrogen")).toMatchObject({
      contextWindow: 2_000_000,
      note: "pinned by operator",
    });
  });
});
