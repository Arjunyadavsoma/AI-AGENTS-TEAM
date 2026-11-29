/**
 * Phase 6 — research infrastructure (provider-neutral).
 *
 * A ResearchBackend searches and retrieves sources; the research service
 * runs parallel subqueries, deduplicates sources (normalized URL + content
 * hash), extracts evidence with citations, verifies every citation against
 * the source content (no fabricated sources — ever), evaluates source
 * quality, runs a verification pass and persists records with provenance
 * (source URLs + retrieval timestamps).
 *
 * Default backends are free: the Jina free-tier key and a self-hosted
 * SearXNG drop-in. No paid search API is used by default, and provider
 * terms are verified before any backend is enabled.
 */

// ─── Backends ───────────────────────────────────────────────────────────────

export interface SearchResultItem {
  url: string;
  title: string;
  snippet: string;
}

export interface ResearchBackend {
  readonly backendId: string;
  readonly displayName: string;
  /** Free-tier status of the backend's terms. */
  credentialClass: "free" | "free-local" | "paid";
  isConfigured(): boolean;
  search(query: string, limit: number): Promise<SearchResultItem[]>;
  /** Retrieves a source document's content (readable text). */
  retrieve(url: string): Promise<{ url: string; title: string; content: string }>;
}

// ─── Sources and records ────────────────────────────────────────────────────

export interface RetrievedSource {
  /** Stable id within a research run (s1, s2, …). */
  sourceId: string;
  url: string;
  /** Normalized URL used for duplicate detection. */
  normalizedUrl: string;
  title: string;
  snippet: string;
  content: string;
  /** SHA-256 of the content — duplicate content across URLs is detected too. */
  contentHash: string;
  retrievedAt: string;
  /** Which subqueries surfaced this source. */
  foundBy: string[];
  /** Quality score in [0,1] (heuristics: https, domain diversity, depth, recency). */
  quality: number;
  qualityReasons: string[];
}

export interface EvidenceItem {
  evidenceId: string;
  /** The claim as stated in the report — a VERBATIM quote from the source. */
  quote: string;
  sourceId: string;
  /** Character offset of the quote inside the source content (citation integrity). */
  quoteOffset: number;
  subtask: string;
}

export interface ResearchRecord {
  recordId: string;
  query: string;
  subqueries: string[];
  startedAt: string;
  finishedAt: string;
  sources: RetrievedSource[];
  /** Deduplicated sources that were skipped as duplicates (URL or content). */
  duplicates: Array<{ url: string; duplicateOf: string; reason: "url" | "content" }>;
  evidence: EvidenceItem[];
  report: string;
  verification: ResearchVerification;
  backendId: string;
}

export interface ResearchVerification {
  /** Every citation's quote was found verbatim in its source. */
  citationsVerified: boolean;
  /** Every evidence item cites a source that exists in the record. */
  noDanglingCitations: boolean;
  /** Every claim in the report carries at least one citation. */
  allClaimsCited: boolean;
  verifiedEvidenceCount: number;
  unverifiedEvidence: string[];
  /** Subqueries that failed (recovered — their sources are absent, not fabricated). */
  failedSubqueries: Array<{ subtask: string; error: string }>;
}

export class ResearchIntegrityError extends Error {
  constructor(message: string) {
    super(`Research integrity violation: ${message}`);
    this.name = "ResearchIntegrityError";
  }
}

/** Normalizes a URL for duplicate detection (scheme equivalence, host case, tracking params, fragments). */
export function normalizeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    parsed.hostname = parsed.hostname.toLowerCase();
    if (parsed.pathname === "/") parsed.pathname = "";
    for (const key of [...parsed.searchParams.keys()]) {
      // Drop common tracking parameters; keep everything semantic.
      if (/^(utm_.+|ref|referrer|fbclid|gclid|igshid|mc_cid|mc_eid)$/i.test(key)) {
        parsed.searchParams.delete(key);
      }
    }
    // http/https equivalence: the same resource reached over either scheme
    // is one source (the scheme is not identity for dedup).
    const search = parsed.searchParams.toString();
    const pathname = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.hostname}${pathname}${search ? `?${search}` : ""}`;
  } catch {
    return url.trim().toLowerCase();
  }
}
