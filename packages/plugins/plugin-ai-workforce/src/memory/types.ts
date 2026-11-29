import type { DataTier } from "../classification/tiers.js";

/**
 * Phase 5 — shared memory and embeddings.
 *
 * The classification gate runs before EVERY embedding request (including
 * query embedding): it maps content to a tier, resolves the tier's eligible
 * embedding providers from the approved matrix, and decides embed / defer /
 * reject — never a silent substitution. Restricted content never leaves the
 * platform for embedding (keyword-only storage); confidential content stays
 * keyword-only until an approved provider exists; Gemini Free serves PUBLIC
 * tier only (its free-tier terms train on submitted content).
 */

export interface EmbeddingUsage {
  inputTokens?: number;
  /** Some providers report token counts differently; totals stay optional. */
  totalTokens?: number;
}

export interface EmbeddingResult {
  /** One vector per input text, in input order. */
  vectors: number[][];
  model: string;
  dimensions: number;
  usage?: EmbeddingUsage;
}

/** The unified embedding adapter contract (mirrors AIProviderAdapter discipline). */
export interface EmbeddingProvider {
  readonly definition: EmbeddingProviderDefinition;
  embed(texts: string[], secret: EmbeddingSecret): Promise<EmbeddingResult>;
  checkHealth(secret: EmbeddingSecret): Promise<{ ok: boolean; detail?: string }>;
}

export interface EmbeddingSecret {
  providerId: string;
  reference: string;
  maskedPreview: string | null;
  secret?: string;
  /** Non-secret extra parameters (e.g. Cloudflare account id). */
  parameters?: Record<string, string>;
}

export type EmbeddingTierEligibility = "public" | "internal" | "confidential" | "restricted";

export interface EmbeddingProviderDefinition {
  providerId: string;
  displayName: string;
  credentialClass: "free" | "free-local";
  auth: { type: "bearer" | "x-goog-api-key" | "none"; envVar?: string };
  endpoint: string;
  /** Default embedding model offered by this provider. */
  model: string;
  /** Output dimensions of the default model (verified). */
  dimensions: number;
  /** Data-use terms summary (verified). */
  dataUseTerms: { trainsOnContent: boolean | "unknown"; summary: string; sourceUrl: string };
  verification: { verifiedAt: string; sourceUrls: string[]; notes?: string[] };
}

// ─── Memory records ─────────────────────────────────────────────────────────

export type MemoryScope = "agent-private" | "shared";

export interface MemoryRecord {
  id: string;
  companyId: string;
  agentId: string | null;
  scope: MemoryScope;
  tier: DataTier;
  content: string;
  contentHash: string;
  embedding: number[] | null;
  embeddingModel: string | null;
  embeddingDimensions: number | null;
  createdAt: string;
  expiresAt: string | null;
  updatedAt: string;
  updatedBy: string;
}

export interface MemorySearchResult {
  record: MemoryRecord;
  /** Vector cosine similarity in [-1, 1] (null for keyword-only results). */
  similarity: number | null;
  /** Keyword ts_rank score (null for vector-only results). */
  keywordRank: number | null;
}

// ─── Gate decisions ──────────────────────────────────────────────────────────

export type MemoryGateAction =
  /** Store with an embedding through an eligible provider. */
  | "embed"
  /** Store keyword-only: tier policy is deferred, or no eligible provider is credentialed. */
  | "defer"
  /** Do not store at all: content failed the write-time policy (e.g. secret-shaped). */
  | "reject";

export interface MemoryGateDecision {
  tier: DataTier;
  action: MemoryGateAction;
  /** Chosen provider for "embed" (first eligible, credentialed, free-tier provider). */
  providerId: string | null;
  /** Every eligible provider id for the tier (policy matrix ∩ registered adapters). */
  eligibleProviders: string[];
  /** Why this action was taken — always recorded, never silent. */
  reason: string;
  /** Human-readable audit line for the memory journal. */
  logged: string;
}

/** Write-time policy rejection (never stored). */
export class MemoryWriteRejectedError extends Error {
  constructor(public readonly reason: string) {
    super(`Memory write rejected: ${reason}`);
    this.name = "MemoryWriteRejectedError";
  }
}
