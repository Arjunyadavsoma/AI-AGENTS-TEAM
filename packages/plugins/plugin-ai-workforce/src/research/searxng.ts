import type { FetchLike } from "../providers/http.js";
import type { ResearchBackend, SearchResultItem } from "./types.js";

/**
 * SearXNG drop-in backend (self-hosted, free): the same ResearchBackend
 * interface over a self-hosted SearXNG instance's JSON API. Retrieval
 * fetches the source directly and extracts readable text locally — no
 * third-party reader service, no key, content never leaves beyond the
 * operator's own infrastructure.
 */

const TIMEOUT_MS = 45_000;

export interface SearxngBackendOptions {
  baseUrl: string;
  fetchImpl?: FetchLike;
}

export class SearxngResearchBackend implements ResearchBackend {
  readonly backendId = "searxng";
  readonly displayName = "SearXNG (self-hosted)";
  readonly credentialClass = "free-local" as const;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(options: SearxngBackendOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  isConfigured(): boolean {
    try {
      return new URL(`${this.baseUrl}/search`).protocol.startsWith("http");
    } catch {
      return false;
    }
  }

  async search(query: string, limit: number): Promise<SearchResultItem[]> {
    const url = `${this.baseUrl}/search?q=${encodeURIComponent(query)}&format=json`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (error) {
      throw new Error(`SearXNG request failed: ${String(error)}`);
    }
    if (!response.ok) throw new Error(`SearXNG responded ${response.status}`);
    const body = (await response.json()) as {
      results?: Array<{ url?: string; title?: string; content?: string }>;
    };
    return (body.results ?? [])
      .filter((entry) => typeof entry.url === "string" && entry.url.length > 0)
      .slice(0, limit)
      .map((entry) => ({
        url: entry.url!,
        title: entry.title ?? entry.url!,
        snippet: entry.content ?? "",
      }));
  }

  async retrieve(url: string): Promise<{ url: string; title: string; content: string }> {
    // SSRF guard: search results are user-influenced URLs — internal targets
    // are refused before any fetch (Phase 11).
    const { assertExternalHttpUrl } = await import("../security/ssrf.js");
    assertExternalHttpUrl(url);
    let response: Response;
    try {
      response = await this.fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (error) {
      throw new Error(`source fetch failed: ${String(error)}`);
    }
    if (!response.ok) throw new Error(`source responded ${response.status}`);
    const { extractReadable } = await import("./extract.js");
    const html = await response.text();
    const { title, text } = extractReadable(html, url);
    return { url, title, content: text };
  }
}
