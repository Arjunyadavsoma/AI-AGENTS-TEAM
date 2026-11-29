import { describe, expect, it } from "vitest";

import {
  InvalidEnvValueError,
  SecretInConfigError,
  UnknownEnvVarError,
  loadPlatformConfig,
} from "./load.js";

const NO_ENV: Record<string, string | undefined> = {};

describe("loadPlatformConfig", () => {
  it("loads the approved defaults with no file and no env", () => {
    const config = loadPlatformConfig({ env: NO_ENV });
    expect(config.providers.groq?.enabled).toBe(false);
    expect(config.budget.paidRoutingEnabled).toBe(false);
    expect(config.classification.defaultTier).toBe("restricted");
    expect(Object.keys(config.classification.tiers).sort()).toEqual([
      "confidential",
      "internal",
      "public",
      "restricted",
    ]);
  });

  it("returns a deeply frozen configuration", () => {
    const config = loadPlatformConfig({ env: NO_ENV });
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.providers)).toBe(true);
    expect(Object.isFrozen(config.budget)).toBe(true);
    expect(Object.isFrozen(config.classification.tiers)).toBe(true);
  });

  it("rejects secret-looking keys anywhere in the file", () => {
    expect(() => loadPlatformConfig({ file: { apiKey: "sk-123" }, env: NO_ENV })).toThrow(SecretInConfigError);
    expect(() => loadPlatformConfig({ file: { worker: { apiToken: "x" } }, env: NO_ENV })).toThrow(SecretInConfigError);
    expect(() =>
      loadPlatformConfig({ file: { providers: { groq: { note: "fine", secretKey: "x" } } }, env: NO_ENV }),
    ).toThrow(SecretInConfigError);
  });

  it("merges file providers and tiers over the defaults (partial files never drop defaults)", () => {
    const config = loadPlatformConfig({ file: { providers: { groq: { enabled: true } } }, env: NO_ENV });
    expect(config.providers.groq?.enabled).toBe(true);
    expect(config.providers.groq?.credentialClass).toBe("free"); // per-entry default fills in
    expect(config.providers.gemini?.enabled).toBe(false); // untouched providers keep defaults
  });

  it("applies env overrides over the file", () => {
    const config = loadPlatformConfig({
      file: { features: { memory: false } },
      env: { AWP_FEATURE_MEMORY: "true", AWP_PROVIDER_GROQ_ENABLED: "1", AWP_CLASSIFICATION_DEFAULT_TIER: "internal" },
    });
    expect(config.features.memory).toBe(true);
    expect(config.providers.groq?.enabled).toBe(true);
    expect(config.classification.defaultTier).toBe("internal");
  });

  it("rejects unknown AWP_* env variables so typos fail loudly", () => {
    expect(() => loadPlatformConfig({ env: { AWP_FEATURE_MEMMORY: "true" } })).toThrow(UnknownEnvVarError);
  });

  it("rejects invalid boolean env values", () => {
    expect(() => loadPlatformConfig({ env: { AWP_FEATURE_MEMORY: "yes" } })).toThrow(InvalidEnvValueError);
  });

  it("rejects an env override that violates the schema (paid escalation is unrepresentable)", () => {
    expect(() => loadPlatformConfig({ env: { AWP_BUDGET_ON_FREE_EXHAUSTION: "escalate-paid" } })).toThrow(
      /Invalid platform configuration/,
    );
  });

  it("rejects an env override enabling a paid provider through configuration", () => {
    // Enabling via env sets only `enabled`; cerebras keeps its default paid
    // class, which the schema refuses to enable through configuration.
    expect(() => loadPlatformConfig({ env: { AWP_PROVIDER_CEREBRAS_ENABLED: "true" } })).toThrow(
      /Invalid platform configuration/,
    );
  });

  it("maps runtime store paths but never surfaces the signing secret", () => {
    const config = loadPlatformConfig({
      env: {
        AWP_PROVIDER_STATE_PATH: "/tmp/awp-state.json",
        AWP_PAID_AUTHORIZATION_STORE_PATH: "/tmp/awp-authz.json",
        AWP_PAID_AUTH_SIGNING_SECRET: "super-secret-value-must-never-appear",
      },
    });
    expect(config.runtime.providerStatePath).toBe("/tmp/awp-state.json");
    expect(config.runtime.paidAuthorizationStorePath).toBe("/tmp/awp-authz.json");
    // The signing secret is allowlisted but deliberately never mapped: it must
    // not surface anywhere in the parsed configuration.
    expect(JSON.stringify(config)).not.toContain("super-secret-value-must-never-appear");
  });

  it("accepts model overrides in the configuration file", () => {
    const config = loadPlatformConfig({
      file: { models: { groq: [{ modelId: "openai/gpt-oss-120b", contextWindow: 131072, note: "pinned" }] } },
      env: NO_ENV,
    });
    expect(config.models.groq).toEqual([{ modelId: "openai/gpt-oss-120b", contextWindow: 131072, note: "pinned" }]);
  });
});
