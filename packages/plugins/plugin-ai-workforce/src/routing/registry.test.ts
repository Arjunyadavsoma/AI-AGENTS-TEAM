import { describe, expect, it } from "vitest";

import { CredentialRegistry, type ConfigCredentialInput } from "./registry.js";
import type { SecretsClient } from "./types.js";

const ENV = {
  GROQ_API_KEY: "gsk_registry_probe_1111",
  CEREBRAS_API_KEY: "csk_registry_probe_2222",
};

interface SecretCall {
  secretId: string;
  configPath?: string;
}

function fakeSecrets(values: Record<string, string>, calls: SecretCall[] = []): SecretsClient {
  return {
    async resolve(ref, options) {
      const secretId = typeof ref === "string" ? ref : ref.secretId;
      calls.push({ secretId, configPath: options?.configPath });
      const value = values[secretId];
      if (value === undefined) throw new Error("binding_missing: not bound to this plugin");
      return value;
    },
  };
}

function binding(id: string, providerId: string, secretId: string, poolId?: string, configIndex?: number): ConfigCredentialInput {
  return { id, providerId, poolId, secretRef: { type: "secret_ref", secretId }, configIndex };
}

describe("CredentialRegistry", () => {
  it("registers env-bridge credentials with masked previews only (CLI/tests path)", () => {
    const registry = new CredentialRegistry({ env: ENV });
    const groq = registry.get("groq:env");
    expect(groq).toMatchObject({ providerId: "groq", source: "env", poolId: "groq:env", enabled: true });
    expect(groq?.maskedPreview).toBe("gsk_••••••••1111");
    // The raw value NEVER appears in the record.
    expect(JSON.stringify(registry.list())).not.toContain("gsk_registry_probe_1111");
  });

  it("registers local providers (auth none) without credentials", () => {
    const registry = new CredentialRegistry({ env: {} });
    const ollama = registry.get("ollama:local");
    expect(ollama).toMatchObject({ source: "auth-none", poolId: "ollama:local", status: "valid" });
  });

  it("groups host-config credentials into quota pools: same pool = shared quota, separate pools = separate capacity", () => {
    const registry = new CredentialRegistry({
      env: {},
      configCredentials: [
        binding("a", "groq", "sec-groq-a", "groq:org1"),
        binding("b", "groq", "sec-groq-b", "groq:org1"), // SAME organization → SAME pool (anti-bypass)
        binding("c", "groq", "sec-groq-c", "groq:org2"), // separate account → separate pool (legitimate)
      ],
      secretsClient: fakeSecrets({}),
    });
    const pools = registry.poolInfos();
    const org1 = pools.find((pool) => pool.poolId === "groq:org1");
    expect(org1?.credentialIds).toEqual(["groq:a", "groq:b"]);
    expect(pools.find((pool) => pool.poolId === "groq:org2")?.credentialIds).toEqual(["groq:c"]);
    // One shared pool carries the provider's published limits once.
    expect(org1?.limits).toBeNull(); // Groq free-tier numbers are UNKNOWN by verification
  });

  it("defaults un-pooled host-config credentials into one shared pool per provider (collapse by default)", () => {
    const registry = new CredentialRegistry({
      env: {},
      configCredentials: [binding("x", "openrouter", "sec-x"), binding("y", "openrouter", "sec-y")],
    });
    expect(registry.poolInfos().find((pool) => pool.poolId === "openrouter:default")?.credentialIds).toEqual([
      "openrouter:x",
      "openrouter:y",
    ]);
  });

  it("ignores malformed bindings fail-closed (no secret_ref, unknown provider)", () => {
    const registry = new CredentialRegistry({
      env: {},
      configCredentials: [
        { id: "bad1", providerId: "groq", secretRef: "not-a-binding" },
        { id: "bad2", providerId: "unknown-provider", secretRef: { type: "secret_ref", secretId: "s" } },
      ],
    });
    expect(registry.list().some((record) => record.id.startsWith("groq:bad1"))).toBe(false);
    expect(registry.list("unknown-provider")).toEqual([]);
  });

  it("resolves host-config credentials through the secrets client per call (rotation-safe, value never stored)", async () => {
    const calls: SecretCall[] = [];
    const registry = new CredentialRegistry({
      env: {},
      // configIndex 0 = the entry's position in the host config array — the
      // host writes binding rows at credentials.{index}.secretRef, and the
      // registry must resolve with exactly that path.
      configCredentials: [binding("a", "groq", "sec-groq-a", undefined, 0)],
      secretsClient: fakeSecrets({ "sec-groq-a": "gsk_vault_probe_aaaa1111" }, calls),
    });
    const secret = await registry.resolveAdapterSecret("groq", "groq:a");
    expect(secret.secret).toBe("gsk_vault_probe_aaaa1111");
    expect(secret.maskedPreview).toBe("gsk_••••••••1111");
    expect(secret.credentialId).toBe("groq:a");
    expect(calls).toEqual([{ secretId: "sec-groq-a", configPath: "credentials.0.secretRef" }]);
    // Second resolution goes through the vault again (rotation-compatible).
    await registry.resolveAdapterSecret("groq", "groq:a");
    expect(calls.length).toBe(2);
    // The record holds only the masked preview.
    expect(JSON.stringify(registry.get("groq:a"))).not.toContain("gsk_vault_probe_aaaa1111");
  });

  it("fails closed when the vault binding is missing or no secrets client exists", async () => {
    const missing = new CredentialRegistry({
      env: {},
      configCredentials: [binding("a", "groq", "sec-missing")],
      secretsClient: fakeSecrets({}),
    });
    const failed = await missing.resolveAdapterSecret("groq", "groq:a");
    expect(failed.secret).toBeUndefined();
    expect(failed.maskedPreview).toBeNull();
    expect(missing.get("groq:a")?.status).toBe("unresolvable");

    const noClient = new CredentialRegistry({ env: {}, configCredentials: [binding("b", "groq", "sec-b")] });
    const failed2 = await noClient.resolveAdapterSecret("groq", "groq:b");
    expect(failed2.secret).toBeUndefined();
    expect(noClient.get("groq:b")?.status).toBe("unresolvable");
  });

  it("returns the Phase 3 fail-closed shape when no usable credential exists", async () => {
    const registry = new CredentialRegistry({ env: {} });
    const secret = await registry.resolveAdapterSecret("groq");
    expect(secret).toMatchObject({ providerId: "groq", reference: "env:GROQ_API_KEY", maskedPreview: null });
    expect(secret.secret).toBeUndefined();
  });

  it("excludes disabled credentials from usable records and resolution", async () => {
    const registry = new CredentialRegistry({
      env: {},
      configCredentials: [binding("a", "groq", "sec-a"), binding("b", "groq", "sec-b")],
      secretsClient: fakeSecrets({ "sec-a": "gsk_aaaaaaaaaaaa1111", "sec-b": "gsk_bbbbbbbbbbbb2222" }),
    });
    registry.setEnabled("groq:a", false);
    expect(registry.usableRecords("groq").map((record) => record.id)).toEqual(["groq:b"]);
    const secret = await registry.resolveAdapterSecret("groq", "groq:a");
    // Explicitly requesting a disabled credential falls back to a usable one.
    expect(secret.credentialId).toBe("groq:b");
  });

  it("carries vault lifecycle metadata for the API Key Vault view (masked, reference-only)", async () => {
    const registry = new CredentialRegistry({
      env: {},
      configCredentials: [
        binding("a", "groq", "sec-groq-a", "groq:org1", 1),
        binding("b", "groq", "sec-groq-b", "groq:org1", 2),
      ],
      secretsClient: fakeSecrets({ "sec-groq-a": "gsk_vault_probe_aaaa1111" }),
    });
    const record = registry.get("groq:a")!;
    expect(record.configPath).toBe("credentials.1.secretRef");
    expect(record.createdAt).toBeTruthy();
    expect(record.updatedAt).toBeTruthy();
    expect(record.secretRef?.secretId).toBe("sec-groq-a");
    await registry.resolveAdapterSecret("groq", "groq:a");
    // Validation updates lifecycle timestamps, never stores the raw value.
    const updated = registry.get("groq:a")!;
    expect(updated.status).toBe("valid");
    expect(JSON.stringify(updated)).not.toContain("gsk_vault_probe_aaaa1111");
  });

  it("enforces per-credential and per-pool in-flight concurrency caps", () => {
    const registry = new CredentialRegistry({
      env: {},
      configCredentials: [
        binding("a", "groq", "sec-a", "groq:pool"),
        binding("b", "groq", "sec-b", "groq:pool"),
        binding("c", "groq", "sec-c", "groq:pool"),
      ],
      maxConcurrentPerCredential: 1,
      maxConcurrentPerPool: 2,
    });
    expect(registry.begin("groq:a")).toBe(true);
    expect(registry.begin("groq:a")).toBe(false); // per-credential cap 1
    expect(registry.begin("groq:b")).toBe(true);
    expect(registry.begin("groq:c")).toBe(false); // pool cap 2 (a + b in flight)
    registry.end("groq:a");
    expect(registry.begin("groq:c")).toBe(true);
    // In flight now: b and c (a was released) — two entries with live pool counts.
    expect(registry.inFlightSnapshot().length).toBe(2);
  });
});
