import { createHash, randomUUID } from "node:crypto";

import { checkPgVector, type SqlExecutor } from "../db/pgvector.js";
import { isDataTier, type DataTier } from "../classification/tiers.js";
import type { MemoryRecord, MemoryScope } from "./types.js";

/**
 * Memory store (Phase 5): company-scoped records with tier, scope and ACLs,
 * content-hash dedup, TTL expiry, human edit/delete, keyword search (ts)
 * and vector search. All user-derived values are parameterized ($1…).
 *
 * Embeddings are stored as double precision[] — portable across vanilla
 * Postgres and Neon. When pgvector is present (Neon direct endpoints), the
 * vector search runs in SQL via a cast to the vector type and the cosine
 * distance operator; otherwise cosine is computed in-process over the
 * company-scoped candidate set (correct, not index-accelerated — the
 * keyword prefilter and dimension filter bound the scan).
 */

export const MEMORY_TABLE = "awp_memory_records";

export interface MemoryStoreInfo {
  pgVector: boolean;
  pgVectorVersion: string | null;
}

export class MemoryStore {
  private constructor(
    private readonly executor: SqlExecutor,
    readonly info: MemoryStoreInfo,
    private readonly defaultTtlDays: number,
  ) {}

  /** Creates the schema (idempotent) and reports the pgvector path. */
  static async create(executor: SqlExecutor, options: { defaultTtlDays?: number } = {}): Promise<MemoryStore> {
    const status = await checkPgVector(executor);
    await executor.exec(`
      CREATE TABLE IF NOT EXISTS ${MEMORY_TABLE} (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id text NOT NULL,
        agent_id text,
        scope text NOT NULL CHECK (scope IN ('agent-private', 'shared')),
        tier text NOT NULL,
        content text NOT NULL,
        content_hash text NOT NULL,
        embedding double precision[],
        embedding_model text,
        embedding_dims integer,
        created_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz,
        updated_at timestamptz NOT NULL DEFAULT now(),
        updated_by text NOT NULL,
        CONSTRAINT awp_memory_hash_unique UNIQUE (company_id, content_hash)
      )`);
    await executor.exec(`CREATE INDEX IF NOT EXISTS awp_memory_company_scope_idx ON ${MEMORY_TABLE} (company_id, scope)`);
    await executor.exec(
      `CREATE INDEX IF NOT EXISTS awp_memory_keywords_idx ON ${MEMORY_TABLE} USING gin (to_tsvector('simple', content))`,
    );
    if (status.installed) {
      // Accelerates the SQL cosine path; correctness does not depend on it.
      await executor
        .exec(`CREATE INDEX IF NOT EXISTS awp_memory_embedding_vec_idx ON ${MEMORY_TABLE} USING hnsw ((embedding::vector) vector_cosine_ops)`)
        .catch(() => undefined); // index creation is best-effort (older pgvector versions lack hnsw)
    }
    return new MemoryStore(
      executor,
      { pgVector: status.installed, pgVectorVersion: status.installedVersion ?? null },
      options.defaultTtlDays ?? 180,
    );
  }

  contentHash(content: string): string {
    return createHash("sha256").update(content).digest("hex");
  }

  expiryFrom(ttlDays?: number): string | null {
    const days = ttlDays ?? this.defaultTtlDays;
    if (days <= 0) return null;
    const expires = Date.now() + days * 24 * 60 * 60 * 1000;
    return new Date(expires).toISOString();
  }

  /** Insert-or-replace by (companyId, contentHash): dedup is structural. */
  async upsert(input: {
    companyId: string;
    agentId: string | null;
    scope: MemoryScope;
    tier: DataTier;
    content: string;
    embedding: number[] | null;
    embeddingModel: string | null;
    ttlDays?: number;
    updatedBy: string;
    expiresAt?: string | null;
  }): Promise<MemoryRecord> {
    const hash = this.contentHash(input.content);
    const expiresAt = input.expiresAt !== undefined ? input.expiresAt : this.expiryFrom(input.ttlDays);
    const dims = input.embedding ? input.embedding.length : null;
    const rows = await this.executor.exec(
      `INSERT INTO ${MEMORY_TABLE}
         (company_id, agent_id, scope, tier, content, content_hash, embedding, embedding_model, embedding_dims, expires_at, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (company_id, content_hash) DO UPDATE SET
         content = EXCLUDED.content,
         tier = EXCLUDED.tier,
         embedding = EXCLUDED.embedding,
         embedding_model = EXCLUDED.embedding_model,
         embedding_dims = EXCLUDED.embedding_dims,
         expires_at = EXCLUDED.expires_at,
         updated_at = now(),
         updated_by = EXCLUDED.updated_by
       RETURNING *`,
      [
        input.companyId,
        input.agentId,
        input.scope,
        input.tier,
        input.content,
        hash,
        input.embedding,
        input.embeddingModel,
        dims,
        expiresAt,
        input.updatedBy,
      ],
    );
    return toRecord(rows[0]);
  }

  async get(companyId: string, id: string): Promise<MemoryRecord | null> {
    const rows = await this.executor.exec(
      `SELECT * FROM ${MEMORY_TABLE} WHERE company_id = $1 AND id = $2::uuid`,
      [companyId, id],
    );
    return rows[0] ? toRecord(rows[0]) : null;
  }

  /** Human deletion: hard delete, company-scoped. */
  async delete(companyId: string, id: string, by: string): Promise<boolean> {
    const rows = await this.executor.exec(
      `DELETE FROM ${MEMORY_TABLE} WHERE company_id = $1 AND id = $2::uuid RETURNING id`,
      [companyId, id],
    );
    void by;
    return rows.length > 0;
  }

  /** Human edit: content (and optionally tier) change, re-gated by the caller. */
  async edit(
    companyId: string,
    id: string,
    update: { content?: string; tier?: DataTier; embedding?: number[] | null; embeddingModel?: string | null },
    by: string,
  ): Promise<MemoryRecord | null> {
    const existing = await this.get(companyId, id);
    if (!existing) return null;
    const content = update.content ?? existing.content;
    const hash = this.contentHash(content);
    const embedding = update.embedding !== undefined ? update.embedding : existing.embedding;
    const model = update.embeddingModel !== undefined ? update.embeddingModel : existing.embeddingModel;
    const rows = await this.executor.exec(
      `UPDATE ${MEMORY_TABLE}
       SET content = $3, content_hash = $4, tier = $5, embedding = $6, embedding_model = $7,
           embedding_dims = $8, updated_at = now(), updated_by = $9
       WHERE company_id = $1 AND id = $2::uuid
       RETURNING *`,
      [
        companyId,
        id,
        content,
        hash,
        update.tier ?? existing.tier,
        embedding,
        model,
        embedding ? embedding.length : null,
        by,
      ],
    );
    return rows[0] ? toRecord(rows[0]) : null;
  }

  /** Keyword search: two explicit SQL shapes (with/without agent scope) keep every placeholder statically numbered. */
  async searchKeyword(
    companyId: string,
    agentId: string | null,
    query: string,
    limit: number,
  ): Promise<Array<{ record: MemoryRecord; rank: number }>> {
    // Two explicit SQL shapes (with/without agent scope) keep every
    // placeholder statically numbered — no string substitution of params.
    const [sqlText, params] =
      agentId === null || agentId === undefined
        ? [
            `SELECT *, ts_rank(to_tsvector('simple', content), plainto_tsquery('simple', $2)) AS rank
             FROM ${MEMORY_TABLE}
             WHERE company_id = $1 AND (scope = 'shared' OR agent_id IS NULL)
               AND to_tsvector('simple', content) @@ plainto_tsquery('simple', $2)
             ORDER BY rank DESC, created_at DESC
             LIMIT $3`,
            [companyId, query, limit],
          ]
        : [
            `SELECT *, ts_rank(to_tsvector('simple', content), plainto_tsquery('simple', $3)) AS rank
             FROM ${MEMORY_TABLE}
             WHERE company_id = $1 AND (scope = 'shared' OR agent_id IS NULL OR agent_id = $2)
               AND to_tsvector('simple', content) @@ plainto_tsquery('simple', $3)
             ORDER BY rank DESC, created_at DESC
             LIMIT $4`,
            [companyId, agentId, query, limit],
          ];
    const rows = await this.executor.exec(sqlText, params);
    return rows.map((row) => ({ record: toRecord(row), rank: Number(row["rank"] ?? 0) }));
  }

  /**
   * Vector search. pgVector: SQL cosine distance over the cast column.
   * Portable path: company-scoped, dimension-filtered candidates with
   * in-process cosine.
   */
  async searchVector(
    companyId: string,
    agentId: string | null,
    queryEmbedding: number[],
    dimensions: number,
    limit: number,
  ): Promise<Array<{ record: MemoryRecord; similarity: number }>> {
    if (this.info.pgVector) {
      const vectorLiteral = `[${queryEmbedding.join(",")}]`;
      const [sqlText, params] =
        agentId === null || agentId === undefined
          ? [
              `SELECT *, 1 - (embedding::vector <=> $3::vector) AS similarity
               FROM ${MEMORY_TABLE}
               WHERE company_id = $1 AND (scope = 'shared' OR agent_id IS NULL)
                 AND embedding IS NOT NULL AND embedding_dims = $2
               ORDER BY similarity DESC
               LIMIT $4`,
              [companyId, dimensions, vectorLiteral, limit],
            ]
          : [
              `SELECT *, 1 - (embedding::vector <=> $4::vector) AS similarity
               FROM ${MEMORY_TABLE}
               WHERE company_id = $1 AND (scope = 'shared' OR agent_id IS NULL OR agent_id = $2)
                 AND embedding IS NOT NULL AND embedding_dims = $3
               ORDER BY similarity DESC
               LIMIT $5`,
              [companyId, agentId, dimensions, vectorLiteral, limit],
            ];
      const rows = await this.executor.exec(sqlText, params);
      return rows.map((row) => ({ record: toRecord(row), similarity: Number(row["similarity"] ?? 0) }));
    }
    // Portable path: in-process cosine over the ACL-scoped candidate set.
    const candidates = await this.candidates(companyId, agentId, dimensions);
    const scored = candidates
      .map((record) => ({ record, similarity: cosine(queryEmbedding, record.embedding ?? []) }))
      .filter((entry) => Number.isFinite(entry.similarity))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, limit);
    return scored;
  }

  private async candidates(companyId: string, agentId: string | null, dimensions: number): Promise<MemoryRecord[]> {
    const [sqlText, params] =
      agentId === null || agentId === undefined
        ? [
            `SELECT * FROM ${MEMORY_TABLE}
             WHERE company_id = $1 AND (scope = 'shared' OR agent_id IS NULL)
               AND embedding IS NOT NULL AND embedding_dims = $2`,
            [companyId, dimensions],
          ]
        : [
            `SELECT * FROM ${MEMORY_TABLE}
             WHERE company_id = $1 AND (scope = 'shared' OR agent_id IS NULL OR agent_id = $2)
               AND embedding IS NOT NULL AND embedding_dims = $3`,
            [companyId, agentId, dimensions],
          ];
    const rows = await this.executor.exec(sqlText, params);
    return rows.map(toRecord);
  }

  async sweepExpired(now: Date = new Date()): Promise<number> {
    const rows = await this.executor.exec(
      `DELETE FROM ${MEMORY_TABLE} WHERE expires_at IS NOT NULL AND expires_at < $1 RETURNING id`,
      [now.toISOString()],
    );
    return rows.length;
  }

  async stats(companyId: string): Promise<{
    total: number;
    byTier: Record<string, number>;
    byScope: Record<string, number>;
    embedded: number;
    dimensions: number[];
  }> {
    const rows = await this.executor.exec(
      `SELECT tier, scope, COUNT(*)::int AS count,
              COUNT(embedding) FILTER (WHERE embedding IS NOT NULL)::int AS embedded,
              array_agg(DISTINCT embedding_dims) FILTER (WHERE embedding_dims IS NOT NULL) AS dims
       FROM ${MEMORY_TABLE} WHERE company_id = $1 GROUP BY tier, scope`,
      [companyId],
    );
    const byTier: Record<string, number> = {};
    const byScope: Record<string, number> = {};
    const dims = new Set<number>();
    let total = 0;
    let embedded = 0;
    for (const row of rows) {
      const count = Number(row["count"]);
      byTier[String(row["tier"])] = (byTier[String(row["tier"])] ?? 0) + count;
      byScope[String(row["scope"])] = (byScope[String(row["scope"])] ?? 0) + count;
      total += count;
      embedded += Number(row["embedded"]);
      for (const dim of (row["dims"] as number[] | null) ?? []) dims.add(dim);
    }
    return { total, byTier, byScope, embedded, dimensions: [...dims].sort((a, b) => a - b) };
  }

  /** Batch listing for re-embedding (companyId-scoped). */
  async listForReembedding(companyId: string, fromModel: string | null): Promise<MemoryRecord[]> {
    if (fromModel === null) {
      const rows = await this.executor.exec(
        `SELECT * FROM ${MEMORY_TABLE} WHERE company_id = $1 AND embedding IS NOT NULL ORDER BY created_at`,
        [companyId],
      );
      return rows.map(toRecord);
    }
    const rows = await this.executor.exec(
      `SELECT * FROM ${MEMORY_TABLE} WHERE company_id = $1 AND embedding_model = $2 ORDER BY created_at`,
      [companyId, fromModel],
    );
    return rows.map(toRecord);
  }
}

export function cosine(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return Number.NaN;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    dot += a[index]! * b[index]!;
    normA += a[index]! * a[index]!;
    normB += b[index]! * b[index]!;
  }
  if (normA === 0 || normB === 0) return Number.NaN;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function toRecord(row: Record<string, unknown>): MemoryRecord {
  const tier = String(row["tier"]);
  return {
    id: String(row["id"]),
    companyId: String(row["company_id"]),
    agentId: row["agent_id"] === null || row["agent_id"] === undefined ? null : String(row["agent_id"]),
    scope: row["scope"] === "shared" ? "shared" : "agent-private",
    tier: isDataTier(tier) ? tier : "restricted",
    content: String(row["content"]),
    contentHash: String(row["content_hash"]),
    embedding: Array.isArray(row["embedding"]) ? (row["embedding"] as number[]) : null,
    embeddingModel: row["embedding_model"] === null || row["embedding_model"] === undefined ? null : String(row["embedding_model"]),
    embeddingDimensions:
      row["embedding_dims"] === null || row["embedding_dims"] === undefined ? null : Number(row["embedding_dims"]),
    createdAt: toIso(row["created_at"]),
    expiresAt: row["expires_at"] === null || row["expires_at"] === undefined ? null : toIso(row["expires_at"]),
    updatedAt: toIso(row["updated_at"]),
    updatedBy: String(row["updated_by"]),
  };
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return new Date(String(value)).toISOString();
}

export { randomUUID };
