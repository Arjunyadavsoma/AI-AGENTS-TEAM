import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PaidAuthorizer } from "./authorizer.js";
import { FileAuthorizationStore } from "./store.js";
import { verifyAuditChain, verifyStoreIntegrity } from "./signing.js";

const SECRET = "concurrency-and-audit-test-secret";

describe("concurrent authorization changes (atomicity)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "awp-concurrency-"));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("persists every concurrent grant through one store (no lost updates)", async () => {
    const storePath = path.join(dir, "parallel-grants.json");
    const authorizer = new PaidAuthorizer(new FileAuthorizationStore(storePath), { signingSecret: SECRET });
    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        authorizer.grant({ providerId: `provider-${index % 3}`, principal: "owner", purpose: `grant ${index}` }),
      ),
    );
    const file = await new FileAuthorizationStore(storePath).load();
    expect(file.records).toHaveLength(12);
    expect(file.audit).toHaveLength(12);
    expect(verifyAuditChain(file.audit, SECRET)).toEqual({ valid: true, entries: 12 });
  });

  it("serializes concurrent grants across two store instances on the same path (CLI vs worker)", async () => {
    const storePath = path.join(dir, "cross-instance.json");
    const cli = new PaidAuthorizer(new FileAuthorizationStore(storePath), { signingSecret: SECRET, actor: "cli" });
    const worker = new PaidAuthorizer(new FileAuthorizationStore(storePath), { signingSecret: SECRET, actor: "worker" });
    await Promise.all([
      cli.grant({ providerId: "groq", principal: "owner", purpose: "from cli" }),
      worker.grant({ providerId: "cerebras", principal: "owner", purpose: "from worker" }),
      cli.grant({ providerId: "mistral", principal: "owner", purpose: "from cli again" }),
    ]);
    const file = await new FileAuthorizationStore(storePath).load();
    expect(file.records.map((record) => record.providerId).sort()).toEqual(["cerebras", "groq", "mistral"]);
    expect(file.audit).toHaveLength(3);
    expect(verifyAuditChain(file.audit, SECRET).valid).toBe(true);
  });

  it("keeps revocation atomic under a concurrent grant (state stays consistent)", async () => {
    const storePath = path.join(dir, "revoke-race.json");
    const authorizer = new PaidAuthorizer(new FileAuthorizationStore(storePath), { signingSecret: SECRET });
    const record = await authorizer.grant({ providerId: "cerebras", principal: "owner", purpose: "first" });
    await Promise.all([
      authorizer.revoke({ recordId: record.id, by: "owner" }),
      authorizer.grant({ providerId: "groq", principal: "owner", purpose: "second" }),
    ]);
    const file = await new FileAuthorizationStore(storePath).load();
    expect(file.records.find((entry) => entry.id === record.id)?.status).toBe("revoked");
    expect(file.records).toHaveLength(2);
    expect(verifyAuditChain(file.audit, SECRET).valid).toBe(true);
  });

  it("recovers from a stale lock file left by a crashed process", async () => {
    const storePath = path.join(dir, "stale-lock.json");
    const lockPath = `${storePath}.lock`;
    await fs.writeFile(lockPath, "99999\n", "utf8");
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(lockPath, old, old);
    const authorizer = new PaidAuthorizer(new FileAuthorizationStore(storePath), { signingSecret: SECRET });
    await expect(
      authorizer.grant({ providerId: "groq", principal: "owner", purpose: "after stale lock" }),
    ).resolves.toMatchObject({ status: "active" });
    expect(await fs.readFile(lockPath, "utf8").catch(() => "gone")).toBe("gone");
  });

  it("leaves the store untouched when a mutation inside update() throws", async () => {
    const storePath = path.join(dir, "failed-mutation.json");
    const authorizer = new PaidAuthorizer(new FileAuthorizationStore(storePath), { signingSecret: SECRET });
    await authorizer.grant({ providerId: "groq", principal: "owner", purpose: "kept" });
    await expect(authorizer.revoke({ recordId: "missing-id", by: "owner" })).rejects.toThrow();
    const file = await new FileAuthorizationStore(storePath).load();
    expect(file.records).toHaveLength(1);
    expect(file.records[0]!.status).toBe("active");
    expect(verifyAuditChain(file.audit, SECRET).valid).toBe(true);
  });
});

describe("audit tamper-evidence (hash chain)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "awp-audit-chain-"));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function seededAuthorizer(): Promise<{ authorizer: PaidAuthorizer; storePath: string }> {
    const storePath = path.join(dir, `store-${Math.random().toString(36).slice(2)}.json`);
    const authorizer = new PaidAuthorizer(new FileAuthorizationStore(storePath), { signingSecret: SECRET });
    return { authorizer, storePath };
  }

  it("verifies an intact chain and a matching seal built by grant, revoke and explicit verify", async () => {
    const { authorizer } = await seededAuthorizer();
    const record = await authorizer.grant({ providerId: "cerebras", principal: "owner", purpose: "p" });
    await authorizer.verifyWithAudit("cerebras");
    await authorizer.revoke({ recordId: record.id, by: "owner" });
    const all = await authorizer.list();
    expect(all.audit.length).toBeGreaterThanOrEqual(3);
    expect(verifyAuditChain(all.audit, SECRET)).toEqual({ valid: true, entries: all.audit.length });
    expect(verifyStoreIntegrity(all, SECRET)).toEqual({
      auditChain: { valid: true, entries: all.audit.length },
      fileSeal: true,
    });
  });

  it("detects a silently modified audit entry (attacker with file access)", async () => {
    const { authorizer, storePath } = await seededAuthorizer();
    const record = await authorizer.grant({ providerId: "cerebras", principal: "owner", purpose: "p" });
    await authorizer.revoke({ recordId: record.id, by: "owner" });
    // Attacker edits the trail on disk, bypassing every store method.
    const raw = JSON.parse(await fs.readFile(storePath, "utf8"));
    raw.audit[0].result = "nothing-happened";
    await fs.writeFile(storePath, JSON.stringify(raw, null, 2));
    // Middle-entry modification: the CHAIN catches it (the seal covers counts
    // + chain head only — contents of middle entries are the chain's job).
    const verification = verifyAuditChain(raw.audit, SECRET);
    expect(verification.valid).toBe(false);
    expect(verification.firstInvalidIndex).toBe(0);
    const integrity = verifyStoreIntegrity(raw, SECRET);
    expect(integrity.auditChain.valid).toBe(false);
    expect(integrity.fileSeal).toBe(true); // seal is content-blind for middle entries — by design
  });

  it("detects a deleted middle audit entry (chain) AND tail truncation (seal)", async () => {
    const { authorizer } = await seededAuthorizer();
    await authorizer.grant({ providerId: "groq", principal: "owner", purpose: "1" });
    await authorizer.grant({ providerId: "gemini", principal: "owner", purpose: "2" });
    await authorizer.grant({ providerId: "mistral", principal: "owner", purpose: "3" });
    const all = await authorizer.list();
    expect(all.audit).toHaveLength(3);

    // Middle deletion: the orphaned successor breaks the chain.
    const middleDeleted = [...all.audit];
    middleDeleted.splice(1, 1);
    expect(verifyAuditChain(middleDeleted, SECRET).valid).toBe(false);

    // Tail truncation: the surviving chain is internally consistent, but the
    // signed seal (record/audit counts + chain head) catches the missing events.
    const tailTruncated = { ...all, audit: all.audit.slice(0, 2) };
    expect(verifyAuditChain(tailTruncated.audit, SECRET).valid).toBe(true);
    expect(verifyStoreIntegrity(tailTruncated, SECRET).fileSeal).toBe(false);
  });

  it("detects a forged inserted entry", async () => {
    const { authorizer } = await seededAuthorizer();
    await authorizer.grant({ providerId: "groq", principal: "owner", purpose: "1" });
    const { audit } = await authorizer.list();
    const forged = [
      {
        at: new Date().toISOString(),
        actor: "attacker",
        action: "grant" as const,
        providerId: "cerebras",
        recordId: "fake",
        result: "granted",
        signature: "0".repeat(64),
      },
      ...audit,
    ];
    const verification = verifyAuditChain(forged, SECRET);
    expect(verification.valid).toBe(false);
    expect(verification.firstInvalidIndex).toBe(0);
  });

  it("rejects a chain verified with a different signing secret", async () => {
    const { authorizer } = await seededAuthorizer();
    await authorizer.grant({ providerId: "groq", principal: "owner", purpose: "1" });
    const { audit } = await authorizer.list();
    expect(verifyAuditChain(audit, SECRET).valid).toBe(true);
    expect(verifyAuditChain(audit, "attacker-secret").valid).toBe(false);
  });
});
