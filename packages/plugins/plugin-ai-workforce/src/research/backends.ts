import { createHash } from "node:crypto";

import type { FetchLike } from "../providers/http.js";
import type { ResearchBackend, SearchResultItem } from "./types.js";

/**
 * Jina free-tier research backend (the roadmap's default): the Reader
 * (r.jina.ai/{url}) for retrieval and Search (s.jina.ai/?q=…) for discovery,
 * with the free JINA_API_KEY as a bearer credential. No payment method is
 * required for the free tier; rate limits are runtime-observed (429
 * handling), never guessed.
 */

const JINA_SEARCH_URL = "https://s.jina.ai/";
const JINA_READER_PREFIX = "https://r.jina.ai/";
const TIMEOUT_MS = 45_000;

export interface JinaBackendOptions {
  apiKey?: string;
  fetchImpl?: FetchLike;
}

export class JinaResearchBackend implements ResearchBackend {
  readonly backendId = "jina-free";
  readonly displayName = "Jina (free tier)";
  readonly credentialClass = "free" as const;
  private readonly apiKey: string | undefined;
  private readonly fetchImpl: FetchLike;

  constructor(options: JinaBackendOptions = {}) {
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey && this.apiKey.trim() !== "");
  }

  async search(query: string, limit: number): Promise<SearchResultItem[]> {
    const url = `${JINA_SEARCH_URL}?q=${encodeURIComponent(query)}&num=${limit}`;
    const text = await this.fetchText(url);
    return parseJinaSearch(text, limit);
  }

  async retrieve(url: string): Promise<{ url: string; title: string; content: string }> {
    const text = await this.fetchText(`${JINA_READER_PREFIX}${url}`);
    return { url, title: extractTitle(text, url), content: text };
  }

  private async fetchText(url: string): Promise<string> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        headers: {
          accept: "application/json",
          ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw new Error(`Jina request failed: ${String(error)}`);
    }
    if (!response.ok) {
      throw new Error(`Jina responded ${response.status}`);
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const body = (await response.json()) as { data?: unknown; title?: string; content?: string; code?: number };
      if (body.code !== undefined && body.code !== 200) {
        throw new Error(`Jina error ${body.code}`);
      }
      const data = body.data;
      if (Array.isArray(data)) {
        return JSON.stringify(data); // search JSON shape — parsed by parseJinaSearch
      }
      return body.content ?? "";
    }
    return response.text();
  }
}

/**
 * Parses Jina search output into result items. The search endpoint returns
 * JSON ({data: [{url, title, snippet}]}) when the accept header is honored,
 * and markdown ("[title](url)\nsnippet") otherwise — both are handled.
 */
export function parseJinaSearch(text: string, limit: number): SearchResultItem[] {
  const items: SearchResultItem[] = [];
  // JSON shape.
  try {
    const parsed = JSON.parse(text) as { data?: Array<{ url?: string; title?: string; snippet?: string; description?: string }> };
    if (Array.isArray(parsed.data)) {
      for (const entry of parsed.data) {
        if (entry?.url) {
          items.push({ url: entry.url, title: entry.title ?? entry.url, snippet: entry.snippet ?? entry.description ?? "" });
        }
      }
      if (items.length > 0) return items.slice(0, limit);
    }
  } catch {
    // Not JSON — markdown shape below.
  }
  // Markdown shape: [Title](url) lines followed by snippet text.
  const linkPattern = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
  for (const match of text.matchAll(linkPattern)) {
    const title = match[1] ?? "";
    const url = match[2] ?? "";
    if (!url) continue;
    const rest = text.slice((match.index ?? 0) + match[0].length);
    const snippet = rest.split(/\n\s*\n|\n\[/)[0]?.trim().slice(0, 300) ?? "";
    items.push({ url, title: title || url, snippet });
    if (items.length >= limit) break;
  }
  return items.slice(0, limit);
}

export function extractTitle(markdown: string, fallback: string): string {
  const heading = markdown.match(/^Title:\s*(.+)$/m)?.[1] ?? markdown.match(/^#\s+(.+)$/m)?.[1];
  return (heading ?? fallback).trim();
}

export function contentHashOf(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}
