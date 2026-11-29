import { createHash } from "node:crypto";

/**
 * Local readable-text extraction (the Trafilatura-style pass without the
 * dependency): strips non-content regions, then converts the remaining HTML
 * to text. Deterministic and dependency-free; the Playwright sandbox plugin
 * remains the hosting-phase extension for JavaScript-rendered sources.
 */

export function extractReadable(html: string, sourceUrl: string): { title: string; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeEntities(titleMatch[1]!).trim() : sourceUrl;

  let body = html;
  // Remove non-content regions entirely.
  body = body.replace(/<!--[\s\S]*?-->/g, " ");
  body = body.replace(/<(script|style|noscript|template|svg|iframe|form|nav|header|footer|aside)[\s\S]*?<\/\1>/gi, " ");
  // Keep article/main/section content and paragraphs; mark block boundaries.
  body = body.replace(/<\/(p|div|li|h[1-6]|blockquote|article|section|tr)>/gi, "\n");
  body = body.replace(/<br\s*\/?>/gi, "\n");
  body = body.replace(/<[^>]+>/g, " ");

  const lines = decodeEntities(body)
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0);

  const text = lines
    // Boilerplate heuristics: navigation remnants, cookie banners, share rows.
    .filter((line) => !/^(cookie|accept all|skip to|advertisement|subscribe|sign in|share this)/i.test(line))
    .filter((line) => line.length >= 20)
    .join("\n");

  return { title, text };
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)));
}

/** Deterministic salient-sentence extraction: quotes are verbatim source text. */
export function extractSalientQuotes(content: string, maxQuotes: number): Array<{ quote: string; offset: number }> {
  const sentences = content
    .split(/(?<=[.!?])\s+|\n/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length >= 60 && sentence.length <= 400);
  // Prefer sentences carrying concrete signal (numbers, named entities).
  const scored = sentences.map((sentence) => {
    const digits = (sentence.match(/\d/g) ?? []).length;
    return { sentence, score: digits * 2 + sentence.length / 100 };
  });
  scored.sort((a, b) => b.score - a.score);
  const quotes: Array<{ quote: string; offset: number }> = [];
  for (const { sentence } of scored) {
    const offset = content.indexOf(sentence);
    if (offset >= 0) quotes.push({ quote: sentence, offset });
    if (quotes.length >= maxQuotes) break;
  }
  return quotes;
}

/** Source-quality heuristics in [0,1] with reasons — never a fabricated score. */
export function evaluateSourceQuality(source: { url: string; content: string }): { quality: number; reasons: string[] } {
  const reasons: string[] = [];
  let quality = 0.5;
  try {
    const parsed = new URL(source.url);
    if (parsed.protocol === "https:") {
      quality += 0.15;
      reasons.push("https");
    } else {
      quality -= 0.15;
      reasons.push("not-https");
    }
  } catch {
    quality -= 0.2;
    reasons.push("unparseable-url");
  }
  const words = source.content.split(/\s+/).length;
  if (words >= 300) {
    quality += 0.2;
    reasons.push(`substantial content (${words} words)`);
  } else if (words >= 80) {
    quality += 0.1;
    reasons.push(`moderate content (${words} words)`);
  } else {
    quality -= 0.2;
    reasons.push(`thin content (${words} words)`);
  }
  return { quality: Math.max(0, Math.min(1, quality)), reasons };
}

export function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}
