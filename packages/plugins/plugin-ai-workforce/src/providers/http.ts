import { ProviderError, providerErrorFromStatus } from "./errors.js";

/**
 * Provider HTTP layer: timeouts via AbortController, bounded retries with
 * exponential backoff, Retry-After support, and uniform error normalization.
 *
 * Retry policy (spec section 6 — bounded, never indefinite, never on
 * permanent failures):
 * - 429 rate limit: retried after Retry-After (capped at 30s) or backoff
 * - 5xx server: retried with exponential backoff
 * - network failure: retried with exponential backoff
 * - timeouts are NOT retried here: the request may already have executed, and
 *   a blind retry could double-spend quota; the health tracker cools down
 *   instead
 * - auth/permission/quota/invalid-request/not-found: never retried
 */

export type FetchLike = typeof globalThis.fetch;

export interface ProviderHttpRequest {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface ProviderHttpResponse {
  status: number;
  headers: Record<string, string>;
  bodyText: string;
  /** Parsed JSON body (null when not JSON). */
  json(): unknown;
}

export interface ProviderHttpOptions {
  providerId: string;
  /** Injectable fetch for tests and the plugin worker's ctx.http.fetch. */
  fetchImpl?: FetchLike;
  defaultTimeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  onRetry?: (info: { attempt: number; category: "rate_limit" | "server" | "network"; retryAfterMs?: number }) => void;
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
export const MAX_RETRIES = 2;
export const RETRY_BASE_DELAY_MS = 500;
export const RETRY_AFTER_CAP_MS = 30_000;

export class ProviderHttpClient {
  private readonly fetchImpl: FetchLike;
  private readonly providerId: string;
  private readonly defaultTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly onRetry: ProviderHttpOptions["onRetry"];

  constructor(options: ProviderHttpOptions) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.providerId = options.providerId;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? MAX_RETRIES;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? RETRY_BASE_DELAY_MS;
    this.onRetry = options.onRetry;
  }

  async request(request: ProviderHttpRequest): Promise<ProviderHttpResponse> {
    const response = await this.fetchWithRetries(request);
    const headers: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      headers[name.toLowerCase()] = value;
    });
    const bodyText = await response.text();
    let parsedJson: unknown = null;
    let jsonParsed = false;
    return {
      status: response.status,
      headers,
      bodyText,
      json() {
        if (!jsonParsed) {
          jsonParsed = true;
          try {
            parsedJson = bodyText === "" ? null : JSON.parse(bodyText);
          } catch {
            parsedJson = null;
          }
        }
        return parsedJson;
      },
    };
  }

  /**
   * Streaming path: identical retry/timeout/error handling, but returns the
   * raw Response with its body unconsumed, for SSE iteration.
   */
  async requestStream(request: ProviderHttpRequest): Promise<Response> {
    return this.fetchWithRetries(request);
  }

  private async fetchWithRetries(request: ProviderHttpRequest): Promise<Response> {
    let attempt = 0;
    for (;;) {
      attempt += 1;
      const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      let response: Response;
      try {
        response = await this.fetchImpl(request.url, {
          method: request.method,
          headers: request.headers,
          body: request.body,
          signal: controller.signal,
        });
      } catch (error) {
        clearTimeout(timeout);
        if (controller.signal.aborted) {
          // Timeout: never auto-retry a possibly-executed request.
          throw new ProviderError(`${this.providerId}: request timed out after ${timeoutMs}ms`, {
            providerId: this.providerId,
            category: "timeout",
            retryable: false,
          });
        }
        if (attempt <= this.maxRetries) {
          this.notifyRetry(attempt, "network");
          await delay(this.backoffDelayMs(attempt));
          continue;
        }
        throw new ProviderError(`${this.providerId}: network error (${describeError(error)})`, {
          providerId: this.providerId,
          category: "network",
          retryable: false,
        });
      }
      clearTimeout(timeout);

      if (response.status >= 400) {
        const bodyText = await response.text().catch(() => "");
        const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
        const error = providerErrorFromStatus(this.providerId, response.status, bodyText, {
          retryAfterMs,
          retryable: true,
        });
        if (
          (error.category === "rate_limit" || error.category === "server") &&
          attempt <= this.maxRetries
        ) {
          this.notifyRetry(attempt, error.category, retryAfterMs);
          await delay(retryAfterMs ?? this.backoffDelayMs(attempt));
          continue;
        }
        // Non-retryable category, or retries exhausted: surface with retryable
        // reflecting that this layer will not retry again.
        throw new ProviderError(error.message, {
          providerId: error.providerId,
          category: error.category,
          retryable: false,
          status: error.status,
          providerMessage: error.providerMessage,
          retryAfterMs: error.retryAfterMs,
        });
      }

      return response;
    }
  }

  /**
   * Iterates SSE `data:` payloads from a streaming response body. The
   * `[DONE]` sentinel is passed through; adapters decide what to do with it.
   * Handles events separated by `\n\n` or `\r\n\r\n`, multi-line data fields,
   * and comment/keep-alive lines (emitted only when the event carries data).
   */
  static async *iterateSseData(response: Response): AsyncGenerator<string> {
    const body = response.body;
    if (!body) throw new Error("Streaming response has no body");
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (value) buffer += decoder.decode(value, { stream: true });
        if (done) buffer += decoder.decode();
        let boundary = findEventBoundary(buffer);
        while (boundary !== null) {
          const event = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary.length);
          const data = extractDataPayload(event);
          if (data !== null) yield data;
          boundary = findEventBoundary(buffer);
        }
        if (done) {
          const tail = extractDataPayload(buffer);
          if (tail !== null) yield tail;
          break;
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  private backoffDelayMs(attempt: number): number {
    return this.retryBaseDelayMs * 2 ** (attempt - 1);
  }

  private notifyRetry(attempt: number, category: "rate_limit" | "server" | "network", retryAfterMs?: number): void {
    this.onRetry?.({ attempt, category, retryAfterMs });
  }
}

/** Finds the earliest event boundary (`\n\n` or `\r\n\r\n`) in the buffer. */
function findEventBoundary(buffer: string): { index: number; length: number } | null {
  const lf = buffer.indexOf("\n\n");
  const crlf = buffer.indexOf("\r\n\r\n");
  if (lf < 0 && crlf < 0) return null;
  if (crlf >= 0 && (lf < 0 || crlf < lf)) return { index: crlf, length: 4 };
  return { index: lf, length: 2 };
}

/** Joins an SSE event's `data:` lines; null when the event carries no data. */
function extractDataPayload(event: string): string | null {
  const lines = event.split(/\r?\n/).filter((line) => line.startsWith("data:"));
  if (lines.length === 0) return null;
  return lines.map((line) => line.slice(5).replace(/^ /, "")).join("\n");
}

/** Parses Retry-After as delay-seconds or HTTP-date; capped, null when absent/invalid. */
export function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(Number(trimmed) * 1000, RETRY_AFTER_CAP_MS);
  }
  const date = Date.parse(trimmed);
  if (!Number.isNaN(date)) {
    return Math.max(0, Math.min(date - Date.now(), RETRY_AFTER_CAP_MS));
  }
  return undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
