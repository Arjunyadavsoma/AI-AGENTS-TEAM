import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "@paperclipai/db";

import { sqlExecutorFromPostgresJs, type SqlExecutor } from "../db/pgvector.js";
import { MemoryStore } from "./store.js";

/**
 * Real-Postgres verification of the memory store: schema creation, dedup,
 * company/agent ACL isolation, keyword search, TTL sweep, edit/delete,
 * vector search (portable path — the embedded cluster ships no pgvector,
 * exactly what the availability check reports) and dimension filtering.
 */
const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("memory store against a real embedded Postgres", () => {
  let testDb!: EmbeddedPostgresTestDatabase;
  let sql!: ReturnType<typeof postgres>;
  let executor!: SqlExecutor;
  let store!: MemoryStore;

  beforeAll(async () => {
    testDb = await startEmbeddedPostgresTestDatabase("awp-memory");
    sql = postgres(testDb.connectionString, { max: 1, prepare: false });
    executor = sqlExecutorFromPostgresJs(sql);
    store = await MemoryStore.create(executor, { defaultTtlDays: 180 });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    try {
      await sql?.end({ timeout: 5 });
    } catch {
      // connection was never opened
    }
    await testDb?.cleanup();
  });

  it("creates the schema and reports the portable (non-pgvector) path honestly", () => {
    expect(store.info.pgVector).toBe(false); // vanilla embedded Postgres: no pgvector
  });

  it("upserts with structural dedup: same company + same content = one record", async () => {
    const first = await store.upsert({
      companyId: "co-a", agentId: null, scope: "shared", tier: "public",
      content: "alpha public note one", embedding: [1, 0, 0, 0], embeddingModel: "fake-model",
      updatedBy: "test",
    });
    const second = await store.upsert({
      companyId: "co-a", agentId: null, scope: "shared", tier: "public",
      content: "alpha public note one", embedding: [1, 0, 0, 0], embeddingModel: "fake-model",
      updatedBy: "test-2",
    });
    expect(second.id).toBe(first.id);
    expect(second.updatedBy).toBe("test-2"); // replaced, not duplicated
    // Same content in ANOTHER company is a separate record (tenant isolation).
    const other = await store.upsert({
      companyId: "co-b", agentId: null, scope: "shared", tier: "public",
      content: "alpha public note one", embedding: null, embeddingModel: null, updatedBy: "test",
    });
    expect(other.id).not.toBe(first.id);
  });

  it("enforces company isolation: another company can never read these records", async () => {
    await store.upsert({
      companyId: "co-a", agentId: null, scope: "shared", tier: "public",
      content: "isolation probe alpha text", embedding: null, embeddingModel: null, updatedBy: "test",
    });
    const inCompany = await store.searchKeyword("co-a", null, "isolation probe", 10);
    expect(inCompany.length).toBeGreaterThan(0);
    const crossCompany = await store.searchKeyword("co-b", null, "isolation probe", 10);
    expect(crossCompany).toEqual([]);
    const direct = await store.get("co-b", inCompany[0]!.record.id);
    expect(direct).toBeNull();
    const deleted = await store.delete("co-b", inCompany[0]!.record.id, "attacker");
    expect(deleted).toBe(false); // cross-company delete is a no-op
  });

  it("enforces agent ACLs: agent-private records are invisible to other agents", async () => {
    const record = await store.upsert({
      companyId: "co-a", agentId: "agent-1", scope: "agent-private", tier: "public",
      content: "agent one private beta note", embedding: null, embeddingModel: null, updatedBy: "agent-1",
    });
    const own = await store.searchKeyword("co-a", "agent-1", "private beta", 10);
    expect(own.map((hit) => hit.record.id)).toContain(record.id);
    const other = await store.searchKeyword("co-a", "agent-2", "private beta", 10);
    expect(other.map((hit) => hit.record.id)).not.toContain(record.id);
    const shared = await store.upsert({
      companyId: "co-a", agentId: "agent-1", scope: "shared", tier: "public",
      content: "shared gamma note for everyone", embedding: null, embeddingModel: null, updatedBy: "agent-1",
    });
    const everyone = await store.searchKeyword("co-a", "agent-2", "shared gamma", 10);
    expect(everyone.map((hit) => hit.record.id)).toContain(shared.id);
  });

  it("keyword search ranks matching documents", async () => {
    await store.upsert({
      companyId: "co-a", agentId: null, scope: "shared", tier: "public",
      content: "the delta document about routing strategies", embedding: null, embeddingModel: null, updatedBy: "test",
    });
    const hits = await store.searchKeyword("co-a", null, "routing strategies delta", 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.record.content).toContain("delta document");
    expect(hits[0]!.rank).toBeGreaterThan(0);
    const none = await store.searchKeyword("co-a", null, "zzzzunmatchable", 5);
    expect(none).toEqual([]);
  });

  it("vector search (portable path) ranks by cosine and filters by dimensions", async () => {
    await store.upsert({
      companyId: "co-vec", agentId: null, scope: "shared", tier: "public",
      content: "north pole vector document", embedding: [1, 0, 0, 0], embeddingModel: "m", updatedBy: "test",
    });
    await store.upsert({
      companyId: "co-vec", agentId: null, scope: "shared", tier: "public",
      content: "south pole vector document", embedding: [0, 1, 0, 0], embeddingModel: "m", updatedBy: "test",
    });
    // A different-dimension record must never mix into the 4-dim search space.
    await store.upsert({
      companyId: "co-vec", agentId: null, scope: "shared", tier: "public",
      content: "north pole mismatched dims document", embedding: [1, 0, 0, 0, 0, 0, 0, 0], embeddingModel: "other",
      updatedBy: "test",
    });
    const hits = await store.searchVector("co-vec", null, [0.9, 0.1, 0, 0], 4, 10);
    expect(hits.length).toBe(2);
    expect(hits[0]!.record.content).toContain("north pole");
    expect(hits[0]!.similarity).toBeGreaterThan(hits[1]!.similarity);
    expect(hits.every((hit) => hit.record.embeddingDimensions === 4)).toBe(true);
  });

  it("sweeps expired records and keeps permanent ones", async () => {
    const expiring = await store.upsert({
      companyId: "co-ttl", agentId: null, scope: "shared", tier: "public",
      content: "this note expires immediately", embedding: null, embeddingModel: null,
      updatedBy: "test", expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const permanent = await store.upsert({
      companyId: "co-ttl", agentId: null, scope: "shared", tier: "public",
      content: "this note never expires", embedding: null, embeddingModel: null,
      updatedBy: "test", expiresAt: null,
    });
    const swept = await store.sweepExpired();
    expect(swept).toBeGreaterThanOrEqual(1);
    expect(await store.get("co-ttl", expiring.id)).toBeNull();
    expect(await store.get("co-ttl", permanent.id)).not.toBeNull();
  });

  it("human edit updates content and re-embedding; human delete removes", async () => {
    const record = await store.upsert({
      companyId: "co-edit", agentId: null, scope: "shared", tier: "public",
      content: "original epsilon content", embedding: [1, 0], embeddingModel: "old-model", updatedBy: "test",
    });
    const edited = await store.edit(
      "co-edit",
      record.id,
      { content: "edited zeta content", tier: "public", embedding: [0, 1], embeddingModel: "new-model" },
      "human-editor",
    );
    expect(edited).toMatchObject({ content: "edited zeta content", embeddingModel: "new-model", updatedBy: "human-editor" });
    expect(edited!.contentHash).not.toBe(record.contentHash);
    expect(await store.delete("co-edit", record.id, "human-deleter")).toBe(true);
    expect(await store.get("co-edit", record.id)).toBeNull();
  });

  it("stats aggregates by tier, scope and dimensions", async () => {
    const stats = await store.stats("co-vec");
    expect(stats.total).toBeGreaterThanOrEqual(3);
    expect(stats.embedded).toBeGreaterThanOrEqual(2);
    expect(stats.dimensions).toContain(4);
    expect(stats.dimensions).toContain(8);
    expect(stats.byTier["public"]).toBeGreaterThanOrEqual(3);
  });
});
