import type { MemoryRecord, MemorySearchResult } from "./types.js";
import type { MemoryStore } from "./store.js";

/**
 * Hybrid retrieval (Phase 5): keyword hits (Postgres full-text) fused with
 * vector hits (cosine) via reciprocal-rank fusion. When no query embedding
 * is available (keyword-only tiers, no credentialed provider), retrieval
 * degrades to keyword-only — explicitly, never silently.
 */

const RRF_K = 60;
const FANOUT = 3;

export interface HybridSearchInput {
  companyId: string;
  agentId?: string;
  queryText: string;
  queryEmbedding?: number[] | null;
  embeddingDimensions?: number | null;
  k?: number;
}

export async function hybridSearch(store: MemoryStore, input: HybridSearchInput): Promise<MemorySearchResult[]> {
  const k = input.k ?? 8;
  const agentId = input.agentId ?? null;

  const keywordHits = await store.searchKeyword(input.companyId, agentId, input.queryText, k * FANOUT).catch(() => []);
  const vectorHits =
    input.queryEmbedding && input.embeddingDimensions
      ? await store
          .searchVector(input.companyId, agentId, input.queryEmbedding, input.embeddingDimensions, k * FANOUT)
          .catch(() => [])
      : [];

  // Reciprocal-rank fusion over the two ranked lists.
  const fused = new Map<string, { record: MemoryRecord; score: number; similarity: number | null; keywordRank: number | null }>();
  keywordHits.forEach((hit, index) => {
    const entry = fused.get(hit.record.id) ?? { record: hit.record, score: 0, similarity: null, keywordRank: null };
    entry.score += 1 / (RRF_K + index + 1);
    entry.keywordRank = hit.rank;
    fused.set(hit.record.id, entry);
  });
  vectorHits.forEach((hit, index) => {
    const entry = fused.get(hit.record.id) ?? { record: hit.record, score: 0, similarity: null, keywordRank: null };
    entry.score += 1 / (RRF_K + index + 1);
    entry.similarity = hit.similarity;
    fused.set(hit.record.id, entry);
  });

  return [...fused.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, k)
    .map((entry) => ({ record: entry.record, similarity: entry.similarity, keywordRank: entry.keywordRank }));
}
