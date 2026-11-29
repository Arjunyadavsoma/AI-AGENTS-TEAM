import { describe, expect, it } from "vitest";

import { loadPlatformConfig, SecretInConfigError } from "./load.js";

/**
 * Phase 4 config sources: credential bindings (secret_ref vault references)
 * arrive ONLY through the host plugin configuration; the FILE path rejects
 * credential-shaped keys by design (fail-closed), and the routing section
 * merges from the host config over the defaults.
 */

const VALID_BINDING = {
  id: "work",
  providerId: "groq",
  poolId: "groq:org1",
  secretRef: { type: "secret_ref", secretId: "sec-groq-work", version: "latest" },
};

describe("host plugin configuration (Phase 4)", () => {
  it("accepts credential bindings from hostConfig and parses them", () => {
    const config = loadPlatformConfig({
      env: {},
      hostConfig: { credentials: [VALID_BINDING] },
    });
    expect(config.credentials).toHaveLength(1);
    expect(config.credentials[0]).toMatchObject({ id: "work", providerId: "groq", poolId: "groq:org1" });
    expect(config.credentials[0]?.secretRef).toEqual({ type: "secret_ref", secretId: "sec-groq-work", version: "latest" });
  });

  it("defaults credentials to an empty list (no host config)", () => {
    const config = loadPlatformConfig({ env: {} });
    expect(config.credentials).toEqual([]);
    expect(config.routing.strategy).toBe("free-first");
    expect(config.routing.maxConcurrentPerCredential).toBe(2);
    expect(config.routing.maxConcurrentPerPool).toBe(4);
    expect(config.routing.maxCandidates).toBe(3);
  });

  it("rejects credential-shaped keys in the configuration FILE (fail-closed by design)", () => {
    expect(() =>
      loadPlatformConfig({
        env: {},
        file: { credentials: [VALID_BINDING] },
      }),
    ).toThrow(SecretInConfigError);
    expect(() =>
      loadPlatformConfig({
        env: {},
        file: { providers: { groq: { enabled: true, api_key: "raw" } } },
      }),
    ).toThrow(SecretInConfigError);
  });

  it("merges the routing section from hostConfig over the defaults", () => {
    const config = loadPlatformConfig({
      env: {},
      hostConfig: { routing: { strategy: "most-quota", weights: { groq: 10 }, maxCandidates: 5 } },
    });
    expect(config.routing.strategy).toBe("most-quota");
    expect(config.routing.weights).toEqual({ groq: 10 });
    expect(config.routing.maxCandidates).toBe(5);
    expect(config.routing.maxConcurrentPerCredential).toBe(2); // untouched default
  });

  it("ignores unrecognized host-config sections (only credentials and routing merge)", () => {
    const config = loadPlatformConfig({
      env: {},
      hostConfig: { somethingElse: { nested: true } },
    });
    expect(config.credentials).toEqual([]);
    expect(config.routing.strategy).toBe("free-first");
  });

  it("still rejects unknown AWP_* environment variables", () => {
    expect(() => loadPlatformConfig({ env: { AWP_NOT_A_THING: "1" } })).toThrow(/Unknown AWP_\* environment variable/);
  });
});
