import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { extractReadable, extractSalientQuotes, evaluateSourceQuality } from "./extract.js";
import { JinaResearchBackend, extractTitle, parseJinaSearch } from "./backends.js";
import { ResearchService, verifyResearchIntegrity } from "./service.js";
import { SearxngResearchBackend } from "./searxng.js";
import type { ResearchBackend, RetrievedSource, SearchResultItem } from "./types.js";
import { normalizeUrl } from "./types.js";

/** Deterministic fake backend for orchestration tests. */
class FakeBackend implements ResearchBackend {
  readonly backendId = "fake";
  readonly displayName = "Fake";
  readonly credentialClass = "free" as const;
  constructor(
    private readonly searchResults: Record<string, SearchResultItem[]>,
    private readonly documents: Record<string, { title: string; content: string }>,
  ) {}
  isConfigured(): boolean {
    return true;
  }
  async search(query: string, limit: number): Promise<SearchResultItem[]> {
    const results = this.searchResults[query];
    if (results === undefined) throw new Error(`search failed for "${query}"`);
    return results.slice(0, limit);
  }
  async retrieve(url: string) {
    const document = this.documents[url];
    if (document === undefined) throw new Error(`retrieval failed for ${url}`);
    return { url, ...document };
  }
}

const LONG_SENTENCE_A =
  "The measurement returned 42 units in 2026, which exceeded the projected baseline by 18 percent across all monitored regions.";
const LONG_SENTENCE_B =
  "Independent verification in 2025 confirmed the finding across 3 continents and 12 research stations, totaling 4,000 samples.";
const LONG_SENTENCE_C =
  "The protocol requires 2 independent reviewers and takes 90 days per cycle, according to the published standard.";

describe("research backend parsing", () => {
  it("parses Jina JSON search results", () => {
    const items = parseJinaSearch(
      JSON.stringify({ code: 200, data: [{ url: "https://a.example/x", title: "A", snippet: "sa" }, { url: "https://b.example/y", title: "B", snippet: "sb" }] }),
      5,
    );
    expect(items).toEqual([
      { url: "https://a.example/x", title: "A", snippet: "sa" },
      { url: "https://b.example/y", title: "B", snippet: "sb" },
    ]);
  });

  it("parses Jina markdown search output as a fallback", () => {
    const items = parseJinaSearch("[First](https://a.example/one)\nsnippet one\n\n[Second](https://b.example/two)\nsnippet two", 5);
    expect(items.map((item) => item.url)).toEqual(["https://a.example/one", "https://b.example/two"]);
    expect(items[0]!.snippet).toContain("snippet one");
  });

  it("extracts titles from reader output", () => {
    expect(extractTitle("Title: Real Title\n\nBody", "fallback")).toBe("Real Title");
    expect(extractTitle("# Heading\nBody", "fallback")).toBe("Heading");
    expect(extractTitle("plain text", "fallback")).toBe("fallback");
  });

  it("normalizes URLs for duplicate detection (tracking params, case, fragments)", () => {
    expect(normalizeUrl("https://Example.com/a?utm_source=x&b=2#frag")).toBe(normalizeUrl("http://example.com/a?b=2"));
    expect(normalizeUrl("https://example.com/")).toBe("example.com");
    expect(normalizeUrl("https://example.com/a")).not.toBe(normalizeUrl("https://example.com/b"));
  });
});

describe("extraction and quality", () => {
  it("extracts readable text and strips non-content regions", () => {
    const html = `<html><head><title>Doc Title</title><style>.a{}</style><script>var x=1;</script></head>
      <body><nav>menu item menu item</nav><main><p>${LONG_SENTENCE_A}</p><p>${LONG_SENTENCE_B}</p></main>
      <footer>copyright notice text</footer></body></html>`;
    const { title, text } = extractReadable(html, "https://x.example/doc");
    expect(title).toBe("Doc Title");
    expect(text).toContain("42 units");
    expect(text).not.toContain("menu item");
    expect(text).not.toContain("copyright");
  });

  it("extracts verbatim salient quotes with true offsets", () => {
    const content = `${LONG_SENTENCE_A} ${LONG_SENTENCE_B}\n${LONG_SENTENCE_C}`;
    const quotes = extractSalientQuotes(content, 3);
    expect(quotes.length).toBeGreaterThan(0);
    for (const quote of quotes) {
      expect(content.slice(quote.offset, quote.offset + quote.quote.length)).toBe(quote.quote);
    }
  });

  it("evaluates source quality with reasons", () => {
    const good = evaluateSourceQuality({ url: "https://a.example/x", content: "word ".repeat(400) });
    expect(good.quality).toBeGreaterThan(0.6);
    expect(good.reasons).toContain("https");
    const thin = evaluateSourceQuality({ url: "http://a.example/x", content: "few words" });
    expect(thin.quality).toBeLessThan(0.5);
    expect(thin.reasons).toContain("not-https");
  });
});

describe("research service orchestration", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "awp-research-"));
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  function backend(): FakeBackend {
    return new FakeBackend(
      {
        "topic alpha": [
          { url: "https://a.example/one", title: "A1", snippet: "sa" },
          { url: "https://a.example/two", title: "A2", snippet: "sb" },
          { url: "https://shared.example/dup", title: "Shared", snippet: "sc" },
        ],
        "topic beta": [
          { url: "https://shared.example/dup?utm_source=beta", title: "Shared again", snippet: "sc" }, // URL duplicate
          { url: "https://b.example/mirror", title: "Mirror", snippet: "sd" }, // CONTENT duplicate of A1
          { url: "https://b.example/one", title: "B1", snippet: "se" },
        ],
        "topic broken": [], // never used — replaced below by throwing subquery
      },
      {
        "https://a.example/one": { title: "Doc A1", content: `${LONG_SENTENCE_A} ${LONG_SENTENCE_C}` },
        "https://a.example/two": { title: "Doc A2", content: `${LONG_SENTENCE_B}` },
        "https://shared.example/dup": { title: "Shared Doc", content: `${LONG_SENTENCE_A}` },
        "https://b.example/mirror": { title: "Mirror Doc", content: `${LONG_SENTENCE_A} ${LONG_SENTENCE_C}` }, // EXACT content duplicate of a.example/one
        "https://b.example/one": { title: "Doc B1", content: `${LONG_SENTENCE_C}` },
      },
    );
  }

  it("runs subqueries in parallel, merges, detects URL and content duplicates", async () => {
    const service = new ResearchService({ backends: [backend()], recordPath: null });
    const record = await service.run({ query: "topic alpha and beta", subqueries: ["topic alpha", "topic beta"] });
    // URL duplicate: shared.example appears once regardless of tracking params.
    const sharedUrls = record.sources.filter((source) => source.normalizedUrl.includes("shared.example"));
    expect(sharedUrls).toHaveLength(1);
    expect(sharedUrls[0]!.foundBy.sort()).toEqual(["topic alpha", "topic beta"]); // parallel merge provenance
    // Content duplicate: b.example/mirror mirrors a.example/one's content → recorded as duplicate.
    expect(record.duplicates.some((duplicate) => duplicate.url === "https://b.example/mirror" && duplicate.reason === "content")).toBe(true);
    // Every source carries provenance.
    for (const source of record.sources) {
      expect(source.retrievedAt).toBeTruthy();
      expect(source.url).toMatch(/^https:\/\//);
      expect(source.contentHash).toHaveLength(64);
    }
  });

  it("recovers failed subqueries and failed retrievals — records them, fabricates nothing", async () => {
    const fake = backend();
    fake.search("topic gamma", 4).catch(() => undefined); // warm nothing
    const service = new ResearchService({ backends: [fake], recordPath: null });
    // "topic gamma" is not in the fake's search map → the subquery throws.
    const record = await service.run({
      query: "mixed",
      subqueries: ["topic gamma", "topic alpha"],
    });
    expect(record.verification.failedSubqueries).toEqual([
      { subtask: "topic gamma", error: expect.stringContaining("search failed") },
    ]);
    expect(record.sources.length).toBeGreaterThan(0); // recovered — others continued
  });

  it("verification pass: fabricated evidence is detected and reported", () => {
    const sources: RetrievedSource[] = [
      {
        sourceId: "s1", url: "https://a.example/one", normalizedUrl: "a.example/one", title: "A",
        snippet: "", content: LONG_SENTENCE_A, contentHash: "h", retrievedAt: new Date().toISOString(),
        foundBy: ["q"], quality: 0.8, qualityReasons: [],
      },
    ];
    const valid = verifyResearchIntegrity(
      sources,
      [{ evidenceId: "e1", quote: LONG_SENTENCE_A, sourceId: "s1", quoteOffset: 0, subtask: "q" }],
      [],
    );
    expect(valid.citationsVerified).toBe(true);
    expect(valid.verifiedEvidenceCount).toBe(1);
    const tampered = verifyResearchIntegrity(
      sources,
      [{ evidenceId: "e2", quote: "A fabricated quote that appears nowhere in the source.", sourceId: "s1", quoteOffset: 999, subtask: "q" }],
      [],
    );
    expect(tampered.citationsVerified).toBe(false);
    expect(tampered.unverifiedEvidence).toEqual(["e2"]);
    const dangling = verifyResearchIntegrity(
      sources,
      [{ evidenceId: "e3", quote: LONG_SENTENCE_A, sourceId: "s9", quoteOffset: 0, subtask: "q" }],
      [],
    );
    expect(dangling.noDanglingCitations).toBe(false);
  });

  it("produces a consolidated report where every claim carries a citation and sources are complete", async () => {
    const service = new ResearchService({ backends: [backend()], recordPath: null });
    const record = await service.run({ query: "topic alpha", subqueries: ["topic alpha"] });
    expect(record.report).toContain("# Research: topic alpha");
    const claimLines = record.report.split("\n").filter((line) => line.startsWith("- "));
    expect(claimLines.length).toBe(record.evidence.length);
    for (const line of claimLines) {
      expect(line).toMatch(/\[s\d+\]$/); // every claim cites a source
    }
    for (const source of record.sources) {
      expect(record.report).toContain(source.url);
      expect(record.report).toContain(source.retrievedAt);
    }
    expect(record.verification.citationsVerified).toBe(true);
  });

  it("persists records append-only with provenance", async () => {
    const recordPath = path.join(dir, "records.jsonl");
    const service = new ResearchService({ backends: [backend()], recordPath });
    const first = await service.run({ query: "topic alpha" });
    const second = await service.run({ query: "topic beta", subqueries: ["topic beta"] });
    const persisted = (await fs.readFile(recordPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { recordId: string });
    expect(persisted.map((entry) => entry.recordId)).toEqual([first.recordId, second.recordId]);
    expect(service.recentRecords(5)[0]!.recordId).toBe(second.recordId);
  });

  it("fails closed with clear guidance when no backend is configured", async () => {
    const service = new ResearchService({ backends: [new JinaResearchBackend({ apiKey: undefined })], recordPath: null });
    await expect(service.run({ query: "anything" })).rejects.toThrow(/No research backend is configured/);
  });

  it("SearXNG drop-in builds the JSON API request and parses results", async () => {
    let requested = "";
    const backend = new SearxngResearchBackend({
      baseUrl: "http://127.0.0.1:8888/",
      fetchImpl: (async (url: string) => {
        requested = String(url);
        return new Response(JSON.stringify({ results: [{ url: "https://x.example/r", title: "R", content: "snippet r" }] }), { status: 200 });
      }) as never,
    });
    expect(backend.isConfigured()).toBe(true);
    const items = await backend.search("a query", 3);
    expect(requested).toBe("http://127.0.0.1:8888/search?q=a%20query&format=json");
    expect(items).toEqual([{ url: "https://x.example/r", title: "R", snippet: "snippet r" }]);
  });
});
