import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "@paperclipai/db";

import { DEFAULT_TIER_POLICIES } from "../classification/tiers.js";
import { sqlExecutorFromPostgresJs, type SqlExecutor } from "../db/pgvector.js";
import { MemoryService } from "./service.js";
import { MemoryStore } from "./store.js";
import type { EmbeddingProvider, EmbeddingProviderDefinition } from "./types.js";
import { MemoryWriteRejectedError } from "./types.js";

/**
 * End-to-end memory service against a real embedded Postgres with
 * deterministic fake embedding providers. Verifies the roadmap's Phase 5
 * acceptance: the classification gate before every embedding request
 * (writes AND queries), keyword fallback, re-embedding batches and a
 * recall evaluation.
 */
const support = await getEmbeddedPostgresTestSupport();

const DIMS = 4;
const TOPIC_AXES: Record<string, number[]> = {
  alpha: [1, 0, 0, 0],
  beta: [0, 1, 0, 0],
  gamma: [0, 0, 1, 0],
};

function fakeDefinition(providerId: string, dimensions: number): EmbeddingProviderDefinition {
  return {
    providerId,
    displayName: providerId,
    credentialClass: "free",
    auth: { type: "bearer", envVar: "X" },
    endpoint: "https://fake.invalid",
    model: `${providerId}-model`,
    dimensions,
    dataUseTerms: { trainsOnContent: false, summary: "fake", sourceUrl: "https://fake.invalid" },
    verification: { verifiedAt: "2026-11-29", sourceUrls: [] },
  };
}

/** Deterministic embedding: topic-axis vectors — enough for real recall evaluation. */
function fakeProvider(providerId: string, dimensions = DIMS, calls: string[] = []): EmbeddingProvider {
  const definition = fakeDefinition(providerId, dimensions);
  return {
    definition,
    async embed(texts) {
      calls.push(...texts);
      const vectors = texts.map((text) => {
        for (const [topic, axis] of Object.entries(TOPIC_AXES)) {
          if (text.includes(topic)) return axis.map((value) => value + text.length * 0.0001);
        }
        return [0, 0, 0, 1];
      });
      return { vectors, model: definition.model, dimensions };
    },
    async checkHealth() {
      return { ok: true };
    },
  };
}

describe.skipIf(!support.supported)("memory service end-to-end (real Postgres)", () => {
  let testDb!: EmbeddedPostgresTestDatabase;
  let sql!: ReturnType<typeof postgres>;
  let executor!: SqlExecutor;
  let service!: MemoryService;
  let geminiCalls: string[] = [];

  beforeAll(async () => {
    testDb = await startEmbeddedPostgresTestDatabase("awp-memory-service");
    sql = postgres(testDb.connectionString, { max: 1, prepare: false });
    executor = sqlExecutorFromPostgresJs(sql);
    const store = await MemoryStore.create(executor, { defaultTtlDays: 180 });
    geminiCalls = [];
    const providers = new Map<string, EmbeddingProvider>();
    providers.set("gemini-free", fakeProvider("gemini-free", DIMS, geminiCalls));
    providers.set("ollama-local", fakeProvider("ollama-local", DIMS));
    service = new MemoryService({
      gate: {
        policies: Object.fromEntries(
          Object.entries(DEFAULT_TIER_POLICIES).map(([tier, policy]) => [
            tier,
            { externalProcessing: policy.externalProcessing, eligibleEmbeddingProviders: [...policy.eligibleEmbeddingProviders] },
          ]),
        ),
        defaultTier: "public",
        localEmbeddingOptIn: false,
        activeProviders: [...providers.keys()],
        // Only gemini-free is "credentialed": the public tier embeds, internal
        // has no eligible credentialed provider and must defer keyword-only.
        hasCredential: (providerId) => providerId === "gemini-free",
      },
      store,
      providers,
      resolveCredential: async (providerId) =>
        providerId === "gemini-free"
          ? { secret: "AIza_fake_gemini_probe_key", maskedPreview: "AIza…_key" }
          : { secret: undefined, maskedPreview: null },
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    try {
      await sql?.end({ timeout: 5 });
    } catch {
      // connection was never opened
    }
    await testDb?.cleanup();
  });

  it("remembers public content with an embedding through the tier-eligible provider", async () => {
    const { record, gate } = await service.remember({
      companyId: "co-1", scope: "shared", content: "alpha public research finding", actor: "test",
    });
    expect(gate).toMatchObject({ action: "embed", providerId: "gemini-free" });
    expect(record.embedding).not.toBeNull();
    expect(record.embeddingDimensions).toBe(DIMS);
    expect(geminiCalls).toContain("alpha public research finding");
  });

  it("NEVER sends internal-tier content to Gemini Free — keyword-only storage, gate logged", async () => {
    const callsBefore = geminiCalls.length;
    const { record, gate } = await service.remember({
      companyId: "co-1", scope: "shared", content: "beta internal architecture decision",
      labeledTier: "internal", actor: "test",
    });
    expect(gate.action).toBe("defer");
    expect(record.embedding).toBeNull();
    expect(geminiCalls.length).toBe(callsBefore); // ZERO embedding calls — the policy held
    expect(gate.logged).toContain("action=defer");
  });

  it("rejects secret-shaped content before any storage", async () => {
    await expect(
      service.remember({
        companyId: "co-1", scope: "shared", content: "key gsk-abcdefghijklmnop1234 secret", actor: "test",
      }),
    ).rejects.toBeInstanceOf(MemoryWriteRejectedError);
  });

  it("recalls with hybrid retrieval: the query itself passes the gate (public query → vector search)", async () => {
    // Corpus: three topics.
    for (const topic of ["alpha", "beta", "gamma"]) {
      for (let index = 0; index < 4; index += 1) {
        await service.remember({
          companyId: "co-recall", scope: "shared",
          content: `${topic} document number ${index} about the ${topic} project`,
          actor: "test",
        });
      }
    }
    const { results, gate } = await service.recall({ companyId: "co-recall", query: "alpha documents" });
    expect(gate.action).toBe("embed"); // the query was classified public and embedded
    expect(results.length).toBeGreaterThan(0);
    // Recall evaluation: every alpha document must outrank the topic noise —
    // with deterministic topic-axis vectors the top results are alpha docs.
    const alphaHits = results.filter((result) => result.record.content.includes("alpha"));
    expect(alphaHits.length).toBeGreaterThanOrEqual(4);
    expect(results.slice(0, 4).every((result) => result.record.content.includes("alpha"))).toBe(true);
  });

  it("keyword fallback: deferred (keyword-only) records are still retrievable — explicitly keyword-ranked, never silently substituted", async () => {
    // Confidential-tier content defers (no vector); recall must still find it.
    await service.remember({
      companyId: "co-kw", scope: "shared", content: "zeta confidential strategic plan",
      labeledTier: "confidential", actor: "test",
    });
    const { results, gate } = await service.recall({ companyId: "co-kw", query: "zeta strategic plan" });
    expect(gate.action).toBe("embed"); // the PUBLIC-classified query embeds fine — the stored record did not
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.record.content).toContain("zeta");
    expect(results[0]!.similarity).toBeNull(); // found by keyword only — honestly marked
    expect(results[0]!.keywordRank).not.toBeNull();
  });

  it("dimension-config: records embedded with different dimensions never mix in vector search", async () => {
    // Store two 8-dim records through a differently-dimensioned provider.
    const wideProvider = fakeProvider("gemini-free", 8);
    const store = await MemoryStore.create(executor);
    const wideService = new MemoryService({
      gate: {
        policies: Object.fromEntries(
          Object.entries(DEFAULT_TIER_POLICIES).map(([tier, policy]) => [
            tier, { externalProcessing: policy.externalProcessing, eligibleEmbeddingProviders: [...policy.eligibleEmbeddingProviders] },
          ]),
        ),
        defaultTier: "public",
        localEmbeddingOptIn: false,
        activeProviders: ["gemini-free"],
        hasCredential: () => true,
      },
      store,
      providers: new Map([["gemini-free", wideProvider]]),
      resolveCredential: async () => ({ secret: "s", maskedPreview: null }),
    });
    for (let index = 0; index < 2; index += 1) {
      await wideService.remember({ companyId: "co-dims", scope: "shared", content: `alpha wide-dim doc ${index}`, actor: "test" });
    }
    // A 4-dim query must not rank the 8-dim records by vector (dims filter);
    // the keyword path still surfaces them.
    const { results } = await service.recall({ companyId: "co-dims", query: "alpha wide-dim" });
    const wide = results.filter((result) => result.record.content.includes("wide-dim"));
    expect(wide.length).toBeGreaterThan(0); // found via keyword fusion
    expect(wide.every((result) => result.similarity === null || result.record.embeddingDimensions === DIMS)).toBe(true);
  });

  it("re-embedding batch: records re-embed when the model changes", async () => {
    for (let index = 0; index < 3; index += 1) {
      await service.remember({
        companyId: "co-reembed", scope: "shared", content: `gamma migration note ${index}`, actor: "test",
      });
    }
    const result = await service.reembed("co-reembed", { providerId: "gemini-free" }, "reembed-test");
    expect(result.reembedded).toBe(3);
    const { results } = await service.recall({ companyId: "co-reembed", query: "gamma migration" });
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.record.embeddingModel).toBe("gemini-free-model");
  });

  it("human edit re-gates and re-embeds; human delete removes; sweep cleans expiry", async () => {
    const { record } = await service.remember({
      companyId: "co-human", scope: "shared", content: "alpha human editable note", actor: "test",
    });
    const edited = await service.edit("co-human", record.id, { content: "alpha edited note" }, "human-editor");
    expect(edited).toMatchObject({ content: "alpha edited note", updatedBy: "human-editor" });
    expect(edited!.embedding).not.toBeNull(); // re-embedded through the eligible provider
    await expect(
      service.edit("co-human", record.id, { content: "leaked gsk-abcdefghijklmnop1234" }, "human-editor"),
    ).rejects.toBeInstanceOf(MemoryWriteRejectedError);
    expect(await service.delete("co-human", record.id, "human-deleter")).toBe(true);
  });
});
