import { describe, expect, it } from "vitest";

import { EnvCredentialResolver, maskSecret } from "./credentials.js";

describe("maskSecret", () => {
  it("masks long keys to a head/tail preview", () => {
    expect(maskSecret("gsk_ABCDEFGHIJKLMNOP1234")).toBe("gsk_••••••••1234");
  });

  it("fully masks short values", () => {
    expect(maskSecret("short")).toBe("••••••••");
    expect(maskSecret("exactly-11c")).toBe("••••••••");
  });
});

describe("EnvCredentialResolver", () => {
  it("resolves configured credentials with a masked preview and never stores them beyond the call", () => {
    const env = { GROQ_API_KEY: "gsk_super_secret_key_9876" };
    const resolver = new EnvCredentialResolver({ env });
    const secret = resolver.resolve("groq");
    expect(secret).toMatchObject({
      providerId: "groq",
      reference: "env:GROQ_API_KEY",
      maskedPreview: "gsk_••••••••9876",
    });
    expect(secret.secret).toBe("gsk_super_secret_key_9876");
  });

  it("reports unconfigured credentials without a secret", () => {
    const resolver = new EnvCredentialResolver({ env: {} });
    const secret = resolver.resolve("groq");
    expect(secret).toMatchObject({ reference: "env:GROQ_API_KEY", maskedPreview: null });
    expect(secret.secret).toBeUndefined();
  });

  it("uses no credential for local providers (Ollama)", () => {
    const resolver = new EnvCredentialResolver({ env: { OLLAMA_HOST: "http://127.0.0.1:11434" } });
    const secret = resolver.resolve("ollama");
    expect(secret).toMatchObject({ reference: "local (no credential)", maskedPreview: null });
    expect(secret.secret).toBeUndefined();
  });

  it("audits access with the reference only — never the secret value", () => {
    const accessed: string[] = [];
    const resolver = new EnvCredentialResolver({
      env: { MISTRAL_API_KEY: "mistral-secret-value-xyz" },
      onAccess: (providerId, reference) => accessed.push(`${providerId}:${reference}`),
    });
    resolver.resolve("mistral");
    expect(accessed).toEqual(["mistral:env:MISTRAL_API_KEY"]);
    expect(accessed.join(" ")).not.toContain("mistral-secret-value-xyz");
  });

  it("re-reads the environment per call (rotation-compatible)", () => {
    const env: Record<string, string | undefined> = { GROQ_API_KEY: "gsk_first_rotation_key" };
    const resolver = new EnvCredentialResolver({ env });
    expect(resolver.resolve("groq").secret).toBe("gsk_first_rotation_key");
    env.GROQ_API_KEY = "gsk_second_rotation_key";
    expect(resolver.resolve("groq").secret).toBe("gsk_second_rotation_key");
    delete env.GROQ_API_KEY;
    expect(resolver.resolve("groq").secret).toBeUndefined();
  });
});
