import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  AuthorizationRecordNotFoundError,
  InvalidGrantInputError,
  MissingSigningSecretError,
  PaidAuthorizer,
} from "./authorizer.js";
import { signAuthorizationRecord, verifyAuthorizationSignature } from "./signing.js";
import {
  FileAuthorizationStore,
  MemoryAuthorizationStore,
  type AuthorizationStore,
} from "./store.js";
import { DEFAULT_AUTHORIZATION_TTL_SECONDS, MAX_AUTHORIZATION_TTL_SECONDS } from "./types.js";

const SECRET = "test-signing-secret-for-paid-authorization";

function makeAuthorizer(store: AuthorizationStore, now?: () => Date): PaidAuthorizer {
  return new PaidAuthorizer(store, { signingSecret: SECRET, now });
}

describe("PaidAuthorizer.grant", () => {
  it("creates an active, correctly signed authorization", async () => {
    const store = new MemoryAuthorizationStore();
    const authorizer = makeAuthorizer(store);
    const record = await authorizer.grant({ providerId: "cerebras", principal: "owner@example", purpose: "approved eval" });

    expect(record.status).toBe("active");
    expect(record.providerId).toBe("cerebras");
    expect(verifyAuthorizationSignature(record, SECRET)).toBe(true);
    const decision = await authorizer.isAuthorized("cerebras");
    expect(decision).toMatchObject({ authorized: true });
  });

  it("defaults to a 7-day expiry and rejects out-of-bounds TTLs", async () => {
    const store = new MemoryAuthorizationStore();
    const authorizer = makeAuthorizer(store);
    const record = await authorizer.grant({ providerId: "cerebras", principal: "owner", purpose: "p" });
    const ttl = (new Date(record.expiresAt).getTime() - new Date(record.grantedAt).getTime()) / 1000;
    expect(ttl).toBe(DEFAULT_AUTHORIZATION_TTL_SECONDS);

    await expect(
      authorizer.grant({ providerId: "cerebras", principal: "owner", purpose: "p", ttlSeconds: MAX_AUTHORIZATION_TTL_SECONDS + 1 }),
    ).rejects.toThrow(InvalidGrantInputError);
    await expect(authorizer.grant({ providerId: "cerebras", principal: "owner", purpose: "p", ttlSeconds: 0 })).rejects.toThrow(
      InvalidGrantInputError,
    );
  });

  it("refuses to grant without the signing secret (fail closed)", async () => {
    const authorizer = new PaidAuthorizer(new MemoryAuthorizationStore(), { signingSecret: undefined });
    await expect(authorizer.grant({ providerId: "mistral", principal: "owner", purpose: "p" })).rejects.toThrow(
      MissingSigningSecretError,
    );
  });

  it("records a grant audit entry", async () => {
    const store = new MemoryAuthorizationStore();
    const authorizer = makeAuthorizer(store);
    const record = await authorizer.grant({ providerId: "cerebras", principal: "owner", purpose: "eval window" });
    const { audit } = await authorizer.list();
    expect(audit).toContainEqual(
      expect.objectContaining({ action: "grant", providerId: "cerebras", recordId: record.id, result: "granted" }),
    );
  });
});

describe("PaidAuthorizer.isAuthorized (fail-closed checks)", () => {
  it("denies with no record for the provider (never cross-provider)", async () => {
    const authorizer = makeAuthorizer(new MemoryAuthorizationStore());
    await authorizer.grant({ providerId: "groq", principal: "owner", purpose: "p" });
    const decision = await authorizer.isAuthorized("mistral");
    expect(decision).toMatchObject({ authorized: false, reason: "no-record" });
  });

  it("denies immediately after revocation", async () => {
    const store = new MemoryAuthorizationStore();
    const authorizer = makeAuthorizer(store);
    const record = await authorizer.grant({ providerId: "cerebras", principal: "owner", purpose: "p" });
    await authorizer.revoke({ recordId: record.id, by: "owner" });
    const decision = await authorizer.isAuthorized("cerebras");
    expect(decision).toMatchObject({ authorized: false, reason: "revoked" });
  });

  it("denies expired authorizations (expiry takes effect immediately)", async () => {
    let now = new Date("2026-11-29T00:00:00Z");
    const store = new MemoryAuthorizationStore();
    const authorizer = makeAuthorizer(store, () => now);
    await authorizer.grant({ providerId: "cerebras", principal: "owner", purpose: "p", ttlSeconds: 60 });
    now = new Date("2026-11-29T00:01:01Z"); // one second past expiry
    const decision = await authorizer.isAuthorized("cerebras");
    expect(decision).toMatchObject({ authorized: false, reason: "expired" });
  });

  it("denies tampered records (signature covers status and revocation fields)", async () => {
    const store = new MemoryAuthorizationStore();
    const authorizer = makeAuthorizer(store);
    const granted = await authorizer.grant({ providerId: "cerebras", principal: "owner", purpose: "p2" });
    await authorizer.revoke({ recordId: granted.id, by: "owner" });
    // Tamper: flip the revoked record back to active, without the secret.
    const file = await store.load();
    const tampered = file.records.find((record) => record.id === granted.id);
    expect(tampered).toBeDefined();
    if (tampered) {
      tampered.status = "active";
      tampered.revokedAt = undefined;
      tampered.revokedBy = undefined;
    }
    await store.save(file);
    const decision = await authorizer.isAuthorized("cerebras");
    expect(decision).toMatchObject({ authorized: false, reason: "bad-signature" });
  });

  it("enforces the optional model scope", async () => {
    const store = new MemoryAuthorizationStore();
    const authorizer = makeAuthorizer(store);
    await authorizer.grant({
      providerId: "cerebras",
      principal: "owner",
      purpose: "p",
      allowedModels: ["gpt-oss-120b"],
    });
    await expect(authorizer.isAuthorized("cerebras", { modelId: "gpt-oss-120b" })).resolves.toMatchObject({
      authorized: true,
    });
    await expect(authorizer.isAuthorized("cerebras", { modelId: "qwen-3.8-27b" })).resolves.toMatchObject({
      authorized: false,
      reason: "model-not-in-scope",
    });
  });

  it("denies when the signing secret is missing, even with records present", async () => {
    const store = new MemoryAuthorizationStore();
    const authorizer = makeAuthorizer(store);
    await authorizer.grant({ providerId: "cerebras", principal: "owner", purpose: "p" });
    const secretless = new PaidAuthorizer(store, { signingSecret: undefined });
    await expect(secretless.isAuthorized("cerebras")).resolves.toMatchObject({
      authorized: false,
      reason: "signing-secret-missing",
    });
  });

  it("denies when the store is corrupt (fail closed, no throw)", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "awp-authz-"));
    const storePath = path.join(dir, "paid-authorizations.json");
    await fs.writeFile(storePath, "{ not json", "utf8");
    const authorizer = new PaidAuthorizer(new FileAuthorizationStore(storePath), { signingSecret: SECRET });
    await expect(authorizer.isAuthorized("cerebras")).resolves.toMatchObject({
      authorized: false,
      reason: "store-unavailable",
    });
    await fs.rm(dir, { recursive: true, force: true });
  });
});

describe("PaidAuthorizer.revoke", () => {
  it("revokes and records who revoked; idempotent on repeat", async () => {
    const store = new MemoryAuthorizationStore();
    const authorizer = makeAuthorizer(store);
    const record = await authorizer.grant({ providerId: "mistral", principal: "owner", purpose: "p" });
    const revoked = await authorizer.revoke({ recordId: record.id, by: "operator@example" });
    expect(revoked.status).toBe("revoked");
    expect(revoked.revokedBy).toBe("operator@example");
    expect(verifyAuthorizationSignature(revoked, SECRET)).toBe(true);
    await expect(authorizer.revoke({ recordId: record.id, by: "operator@example" })).resolves.toMatchObject({
      status: "revoked",
    });
    const { audit } = await authorizer.list();
    expect(audit.filter((entry) => entry.action === "revoke")).toHaveLength(2);
  });

  it("throws for unknown record ids", async () => {
    const authorizer = makeAuthorizer(new MemoryAuthorizationStore());
    await expect(authorizer.revoke({ recordId: "missing", by: "owner" })).rejects.toThrow(
      AuthorizationRecordNotFoundError,
    );
  });
});

describe("FileAuthorizationStore", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "awp-authz-file-"));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("persists authorizations across authorizer instances (worker restarts)", async () => {
    const storePath = path.join(dir, "paid-authorizations.json");
    const first = makeAuthorizer(new FileAuthorizationStore(storePath));
    const record = await first.grant({ providerId: "cerebras", principal: "owner", purpose: "p" });

    const second = makeAuthorizer(new FileAuthorizationStore(storePath));
    await expect(second.isAuthorized("cerebras")).resolves.toMatchObject({ authorized: true });

    await second.revoke({ recordId: record.id, by: "owner" });
    const third = makeAuthorizer(new FileAuthorizationStore(storePath));
    await expect(third.isAuthorized("cerebras")).resolves.toMatchObject({
      authorized: false,
      reason: "revoked",
    });
  });

  it("writes records and audit entries to the store file", async () => {
    const storePath = path.join(dir, "paid-authorizations.json");
    const authorizer = makeAuthorizer(new FileAuthorizationStore(storePath));
    await authorizer.grant({ providerId: "cerebras", principal: "owner", purpose: "p" });
    const raw = JSON.parse(await fs.readFile(storePath, "utf8"));
    expect(raw.records).toHaveLength(1);
    expect(raw.audit).toEqual([expect.objectContaining({ action: "grant" })]);
  });
});

describe("authorization signing", () => {
  it("is deterministic and secret-bound", async () => {
    const store = new MemoryAuthorizationStore();
    const authorizer = makeAuthorizer(store);
    const record = await authorizer.grant({ providerId: "cerebras", principal: "owner", purpose: "p" });
    expect(verifyAuthorizationSignature(record, SECRET)).toBe(true);
    expect(verifyAuthorizationSignature(record, "other-secret")).toBe(false);
    const { signature: _omitted, ...payload } = record;
    expect(signAuthorizationRecord(payload, SECRET)).toBe(record.signature);
  });
});
