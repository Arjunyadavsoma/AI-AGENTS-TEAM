import type { DataTier } from "../classification/tiers.js";
import { decideMemoryGate, detectSecretShapedContent, type MemoryGateOptions } from "./gate.js";
import { hybridSearch } from "./retrieval.js";
import type { MemoryStore } from "./store.js";
import type {
  EmbeddingProvider,
  MemoryRecord,
  MemorySearchResult,
} from "./types.js";
import { MemoryWriteRejectedError } from "./types.js";

/**
 * Memory service (Phase 5): the classification gate before every embedding
 * request (writes AND queries), the eligible-provider embedding path, the
 * company-scoped store with ACLs, TTL, dedup, human edit/delete and hybrid
 * retrieval with keyword fallback.
 */

export interface MemoryServiceOptions {
  gate: MemoryGateOptions;
  store: MemoryStore;
  providers: Map<string, EmbeddingProvider>;
  resolveCredential: (providerId: string) => Promise<{ secret?: string; maskedPreview: string | null; parameters?: Record<string, string> }>;
  log?: (line: string) => void;
}

export interface RememberInput {
  companyId: string;
  agentId?: string;
  scope: "agent-private" | "shared";
  content: string;
  labeledTier?: string;
  ttlDays?: number;
  actor: string;
}

export interface RecallInput {
  companyId: string;
  agentId?: string;
  query: string;
  k?: number;
}

export class MemoryService {
  private readonly gateOptions: MemoryGateOptions;
  private readonly store: MemoryStore;
  private readonly providers: Map<string, EmbeddingProvider>;
  private readonly resolveCredential: MemoryServiceOptions["resolveCredential"];
  private readonly log: (line: string) => void;

  constructor(options: MemoryServiceOptions) {
    this.gateOptions = options.gate;
    this.store = options.store;
    this.providers = options.providers;
    this.resolveCredential = options.resolveCredential;
    this.log = options.log ?? (() => undefined);
  }

  /** Write path: secret-scan → gate → embed (eligible provider only) → dedup-store. */
  async remember(input: RememberInput): Promise<{ record: MemoryRecord; gate: ReturnType<typeof decideMemoryGate> }> {
    if (input.content.trim() === "") throw new MemoryWriteRejectedError("content is empty");
    const gate = decideMemoryGate({ content: input.content, labeledTier: input.labeledTier }, this.gateOptions);
    this.log(gate.logged);

    let embedding: number[] | null = null;
    let model: string | null = null;
    if (gate.action === "embed" && gate.providerId) {
      const provider = this.providers.get(gate.providerId);
      if (!provider) {
        // Registered as active but no adapter: fail closed to keyword-only.
        this.log(`memory-gate: provider "${gate.providerId}" has no adapter — keyword-only`);
      } else {
        const secret = await this.resolveCredential(gate.providerId);
        const result = await provider.embed([input.content], {
          providerId: gate.providerId,
          reference: `provider:${gate.providerId}`,
          maskedPreview: secret.maskedPreview,
          secret: secret.secret,
          parameters: secret.parameters,
        });
        embedding = result.vectors[0] ?? null;
        model = result.model;
      }
    }

    const record = await this.store.upsert({
      companyId: input.companyId,
      agentId: input.agentId ?? null,
      scope: input.scope,
      tier: gate.tier,
      content: input.content,
      embedding,
      embeddingModel: model,
      ttlDays: input.ttlDays,
      updatedBy: input.actor,
    });
    return { record, gate };
  }

  /** Read path: the QUERY is classified too, then hybrid retrieval (keyword fallback). */
  async recall(input: RecallInput): Promise<{ results: MemorySearchResult[]; gate: ReturnType<typeof decideMemoryGate> }> {
    const gate = decideMemoryGate({ content: input.query }, this.gateOptions);
    this.log(gate.logged);

    let queryEmbedding: number[] | null = null;
    let dimensions: number | null = null;
    if (gate.action === "embed" && gate.providerId) {
      const provider = this.providers.get(gate.providerId);
      if (provider) {
        const secret = await this.resolveCredential(gate.providerId);
        const result = await provider.embed([input.query], {
          providerId: gate.providerId,
          reference: `provider:${gate.providerId}`,
          maskedPreview: secret.maskedPreview,
          secret: secret.secret,
          parameters: secret.parameters,
        });
        queryEmbedding = result.vectors[0] ?? null;
        dimensions = result.dimensions;
      }
    }

    const results = await hybridSearch(this.store, {
      companyId: input.companyId,
      agentId: input.agentId,
      queryText: input.query,
      queryEmbedding,
      embeddingDimensions: dimensions,
      k: input.k,
    });
    return { results, gate };
  }

  /** Human edit: re-gate the new content, re-embed, update in place. */
  async edit(
    companyId: string,
    recordId: string,
    update: { content?: string; labeledTier?: string },
    actor: string,
  ): Promise<MemoryRecord | null> {
    const existing = await this.store.get(companyId, recordId);
    if (!existing) return null;
    const newContent = update.content ?? existing.content;
    if (detectSecretShapedContent(newContent)) {
      throw new MemoryWriteRejectedError("edited content contains secret-shaped material — blocked by policy");
    }
    const gate = decideMemoryGate({ content: newContent, labeledTier: update.labeledTier ?? existing.tier }, this.gateOptions);
    this.log(gate.logged);
    let embedding: number[] | null | undefined;
    let model: string | null | undefined;
    if (gate.action === "embed" && gate.providerId) {
      const provider = this.providers.get(gate.providerId);
      if (provider) {
        const secret = await this.resolveCredential(gate.providerId);
        const result = await provider.embed([newContent], {
          providerId: gate.providerId,
          reference: `provider:${gate.providerId}`,
          maskedPreview: secret.maskedPreview,
          secret: secret.secret,
          parameters: secret.parameters,
        });
        embedding = result.vectors[0] ?? null;
        model = result.model;
      }
    }
    return this.store.edit(
      companyId,
      recordId,
      {
        content: newContent,
        tier: gate.tier,
        embedding: embedding !== undefined ? embedding : existing.embedding,
        embeddingModel: model !== undefined ? model : existing.embeddingModel,
      },
      actor,
    );
  }

  async delete(companyId: string, recordId: string, actor: string): Promise<boolean> {
    return this.store.delete(companyId, recordId, actor);
  }

  async sweep(): Promise<number> {
    return this.store.sweepExpired();
  }

  /**
   * Batch re-embedding: re-embeds records whose embedding model differs from
   * the chosen provider's current model (or that lack embeddings) using an
   * eligible, credentialed provider — tier policy still applies per record.
   */
  async reembed(
    companyId: string,
    options: { providerId?: string; fromModel?: string } = {},
    actor = "reembed-batch",
  ): Promise<{ processed: number; reembedded: number; skipped: number }> {
    const records = await this.store.listForReembedding(companyId, options.fromModel ?? null);
    let reembedded = 0;
    let skipped = 0;
    for (const record of records) {
      const providerId = options.providerId ?? record.embeddingModel ?? null;
      const provider = providerId ? this.providers.get(providerId) : undefined;
      if (!provider) {
        skipped += 1;
        continue;
      }
      const gate = decideMemoryGate({ content: record.content, labeledTier: record.tier }, this.gateOptions);
      if (gate.action !== "embed" || gate.providerId !== provider.definition.providerId) {
        skipped += 1; // tier no longer permits this provider for this record
        continue;
      }
      const secret = await this.resolveCredential(provider.definition.providerId);
      const result = await provider.embed([record.content], {
        providerId: provider.definition.providerId,
        reference: `provider:${provider.definition.providerId}`,
        maskedPreview: secret.maskedPreview,
        secret: secret.secret,
        parameters: secret.parameters,
      });
      await this.store.edit(
        companyId,
        record.id,
        { embedding: result.vectors[0] ?? null, embeddingModel: result.model },
        actor,
      );
      reembedded += 1;
    }
    return { processed: records.length, reembedded, skipped };
  }

  async stats(companyId: string) {
    return this.store.stats(companyId);
  }
}

export type { DataTier };
