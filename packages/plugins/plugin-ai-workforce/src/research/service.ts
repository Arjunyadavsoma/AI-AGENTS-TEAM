import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { evaluateSourceQuality, extractSalientQuotes, sha256 } from "./extract.js";
import type {
  EvidenceItem,
  ResearchBackend,
  ResearchRecord,
  ResearchVerification,
  RetrievedSource,
  SearchResultItem,
} from "./types.js";
import { normalizeUrl } from "./types.js";

/**
 * Research service (Phase 6): parallel subtask execution, duplicate-source
 * detection, evidence extraction with verbatim-quote citations, a
 * verification pass (no fabricated sources — every quote is located in its
 * source content), source-quality evaluation, a consolidated report, and
 * append-only JSONL persistence with full provenance (URLs + timestamps).
 */

export interface ResearchServiceOptions {
  /** Ordered candidate backends: the first CONFIGURED one serves the run. */
  backends: ResearchBackend[];
  maxSourcesPerSubtask?: number;
  maxEvidencePerSource?: number;
  /** Append-only record log; null disables persistence. */
  recordPath?: string | null;
  log?: (line: string) => void;
}

export interface ResearchRunInput {
  query: string;
  subqueries?: string[];
  maxSources?: number;
  actor?: string;
}

const DEFAULT_SOURCES_PER_SUBTASK = 4;
const DEFAULT_EVIDENCE_PER_SOURCE = 2;

export function defaultResearchRecordPath(): string {
  return path.join(os.homedir(), ".paperclip", "awp", "research-records.jsonl");
}

export class ResearchService {
  private readonly backends: ResearchBackend[];
  private readonly maxSourcesPerSubtask: number;
  private readonly maxEvidencePerSource: number;
  private readonly recordPath: string | null;
  private readonly log: (line: string) => void;
  private readonly ring: ResearchRecord[] = [];

  constructor(options: ResearchServiceOptions) {
    this.backends = options.backends;
    this.maxSourcesPerSubtask = options.maxSourcesPerSubtask ?? DEFAULT_SOURCES_PER_SUBTASK;
    this.maxEvidencePerSource = options.maxEvidencePerSource ?? DEFAULT_EVIDENCE_PER_SOURCE;
    this.recordPath = options.recordPath === undefined ? defaultResearchRecordPath() : options.recordPath;
    this.log = options.log ?? (() => undefined);
  }

  configuredBackends(): ResearchBackend[] {
    return this.backends.filter((backend) => backend.isConfigured());
  }

  /** Runs a research task: parallel subqueries → dedup → retrieve → verify → report. */
  async run(input: ResearchRunInput): Promise<ResearchRecord> {
    const backend = this.configuredBackends()[0];
    if (!backend) {
      throw new Error(
        "No research backend is configured — set JINA_API_KEY for the free Jina backend, or configure research.searxngUrl for a self-hosted SearXNG drop-in.",
      );
    }
    const startedAt = new Date().toISOString();
    const subqueries = (input.subqueries && input.subqueries.length > 0 ? input.subqueries : [input.query]).slice(0, 8);
    const maxSources = input.maxSources ?? subqueries.length * this.maxSourcesPerSubtask;

    // ── Parallel subtask execution (failures recovered, recorded). ──────────
    const searchResults = await Promise.allSettled(
      subqueries.map((subtask) => backend.search(subtask, this.maxSourcesPerSubtask)),
    );
    const failedSubqueries: ResearchVerification["failedSubqueries"] = [];
    const perSubtask: Array<{ subtask: string; items: SearchResultItem[] }> = [];
    searchResults.forEach((outcome, index) => {
      const subtask = subqueries[index]!;
      if (outcome.status === "fulfilled") {
        perSubtask.push({ subtask, items: outcome.value });
      } else {
        const error = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
        failedSubqueries.push({ subtask, error });
        this.log(`research: subquery "${subtask}" failed (recovered): ${error}`);
      }
    });

    // ── Merge + URL dedup across subtasks. ─────────────────────────────────
    const byNormalizedUrl = new Map<string, { item: SearchResultItem; foundBy: string[] }>();
    for (const { subtask, items } of perSubtask) {
      for (const item of items) {
        const key = normalizeUrl(item.url);
        const existing = byNormalizedUrl.get(key);
        if (existing) {
          if (!existing.foundBy.includes(subtask)) existing.foundBy.push(subtask);
        } else {
          byNormalizedUrl.set(key, { item, foundBy: [subtask] });
        }
      }
    }

    // ── Parallel retrieval (failed sources recovered, recorded). ───────────
    const candidates = [...byNormalizedUrl.values()].slice(0, maxSources);
    const retrieved = await Promise.allSettled(
      candidates.map(async ({ item, foundBy }) => {
        // SSRF guard before ANY backend retrieval — internal targets are
        // refused regardless of the backend transport (Phase 11).
        const { assertExternalHttpUrl } = await import("../security/ssrf.js");
        assertExternalHttpUrl(item.url);
        return { item, foundBy, document: await backend.retrieve(item.url) };
      }),
    );
    const duplicates: ResearchRecord["duplicates"] = [];
    const sources: RetrievedSource[] = [];
    const seenContentHashes = new Map<string, string>(); // hash -> sourceId
    retrieved.forEach((outcome) => {
      if (outcome.status === "rejected") {
        const error = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
        this.log(`research: source retrieval failed (recovered): ${error}`);
        return;
      }
      const { item, foundBy, document } = outcome.value;
      const contentHash = sha256(document.content);
      const duplicateOf = seenContentHashes.get(contentHash);
      if (duplicateOf) {
        duplicates.push({ url: item.url, duplicateOf, reason: "content" });
        return;
      }
      const { quality, reasons: qualityReasons } = evaluateSourceQuality({ url: item.url, content: document.content });
      const sourceId = `s${sources.length + 1}`;
      sources.push({
        sourceId,
        url: document.url,
        normalizedUrl: normalizeUrl(document.url),
        title: document.title || item.title,
        snippet: item.snippet,
        content: document.content,
        contentHash,
        retrievedAt: new Date().toISOString(),
        foundBy,
        quality,
        qualityReasons,
      });
      seenContentHashes.set(contentHash, sourceId);
    });

    // ── Evidence extraction: verbatim quotes only (offsets verified). ──────
    const evidence: EvidenceItem[] = [];
    for (const source of sources) {
      const quotes = extractSalientQuotes(source.content, this.maxEvidencePerSource);
      for (const quote of quotes) {
        evidence.push({
          evidenceId: `e${evidence.length + 1}`,
          quote: quote.quote,
          sourceId: source.sourceId,
          quoteOffset: quote.offset,
          subtask: source.foundBy[0] ?? input.query,
        });
      }
    }

    const verification = verifyResearchIntegrity(sources, evidence, failedSubqueries);
    const report = buildConsolidatedReport(input.query, sources, evidence, failedSubqueries, backend.backendId);
    const record: ResearchRecord = {
      recordId: randomUUID(),
      query: input.query,
      subqueries,
      startedAt,
      finishedAt: new Date().toISOString(),
      sources,
      duplicates,
      evidence,
      report,
      verification,
      backendId: backend.backendId,
    };
    this.ring.push(record);
    if (this.ring.length > 50) this.ring.shift();
    await this.persist(record);
    this.log(
      `research: "${input.query}" complete — ${sources.length} sources, ${evidence.length} verified evidence items, ${duplicates.length} duplicates, ${failedSubqueries.length} failed subqueries (backend: ${backend.backendId})`,
    );
    return record;
  }

  recentRecords(limit = 20): ResearchRecord[] {
    return this.ring.slice(-limit).reverse();
  }

  private async persist(record: ResearchRecord): Promise<void> {
    if (!this.recordPath) return;
    try {
      await fs.mkdir(path.dirname(this.recordPath), { recursive: true });
      await fs.appendFile(this.recordPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    } catch {
      // Persistence must never break a research run; the ring keeps serving.
    }
  }
}

// ─── Verification pass (no fabricated sources — verified) ─────────────────────

export function verifyResearchIntegrity(
  sources: RetrievedSource[],
  evidence: EvidenceItem[],
  failedSubqueries: ResearchVerification["failedSubqueries"],
): ResearchVerification {
  const sourceIds = new Set(sources.map((source) => source.sourceId));
  const unverifiedEvidence: string[] = [];
  let verifiedEvidenceCount = 0;

  for (const item of evidence) {
    const source = sources.find((entry) => entry.sourceId === item.sourceId);
    let ok = source !== undefined;
    if (ok) {
      // The quote must appear VERBATIM at its recorded offset.
      ok = source!.content.slice(item.quoteOffset, item.quoteOffset + item.quote.length) === item.quote;
    }
    if (ok) {
      verifiedEvidenceCount += 1;
    } else {
      unverifiedEvidence.push(item.evidenceId);
    }
  }

  const noDanglingCitations = evidence.every((item) => sourceIds.has(item.sourceId));

  return {
    citationsVerified: unverifiedEvidence.length === 0,
    noDanglingCitations,
    allClaimsCited: evidence.length > 0,
    verifiedEvidenceCount,
    unverifiedEvidence,
    failedSubqueries,
  };
}

// ─── Consolidated report ─────────────────────────────────────────────────────

export function buildConsolidatedReport(
  query: string,
  sources: RetrievedSource[],
  evidence: EvidenceItem[],
  failedSubqueries: ResearchVerification["failedSubqueries"],
  backendId: string,
): string {
  const lines: string[] = [];
  lines.push(`# Research: ${query}`);
  lines.push("");
  lines.push(`Backend: ${backendId} · ${sources.length} sources · ${evidence.length} evidence items · retrieved ${new Date().toISOString()}`);
  lines.push("");
  lines.push("## Findings");
  if (evidence.length === 0) {
    lines.push("_No verifiable evidence was extracted — this report makes no claims._");
  }
  for (const item of evidence) {
    const source = sources.find((entry) => entry.sourceId === item.sourceId);
    const marker = source ? `[${source.sourceId}]` : "[?]";
    lines.push(`- ${item.quote} ${marker}`);
  }
  if (failedSubqueries.length > 0) {
    lines.push("");
    lines.push("## Failed subqueries (recovered — no fabricated results)");
    for (const failure of failedSubqueries) {
      lines.push(`- "${failure.subtask}": ${failure.error}`);
    }
  }
  lines.push("");
  lines.push("## Sources");
  sources.forEach((source, index) => {
    lines.push(
      `${index + 1}. [${source.sourceId}] ${source.title} — ${source.url} (retrieved ${source.retrievedAt}; quality ${source.quality.toFixed(2)}: ${source.qualityReasons.join(", ")})`,
    );
  });
  return lines.join("\n");
}
