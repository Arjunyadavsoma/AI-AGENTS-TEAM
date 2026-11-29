/**
 * Provider error normalization (spec section 4: "error normalization"; section
 * 6: do not retry permanent failures as though they were temporary). Every
 * adapter failure surfaces as a ProviderError with a category that drives
 * retry and health decisions.
 */

export type ProviderErrorCategory =
  | "auth" // 401: invalid credential — never retried
  | "permission" // 403: authenticated but not allowed — never retried
  | "quota" // 402-style: out of credits/quota — stops work (budget policy), not retried
  | "rate_limit" // 429: throttled — retried with backoff / Retry-After, then cooldown
  | "invalid_request" // 400/422: our request shape is wrong — never retried
  | "not_found" // 404: unknown model/endpoint — never retried
  | "server" // 5xx: provider-side failure — retried with backoff
  | "network" // connection-level failure — retried with backoff
  | "timeout" // aborted by our deadline — NOT auto-retried (the request may have executed)
  | "canceled" // caller canceled
  | "unknown";

/** Categories the HTTP layer may retry. Auth/permission/quota/invalid-request never retry. */
export const RETRYABLE_CATEGORIES: ReadonlySet<ProviderErrorCategory> = new Set(["rate_limit", "server", "network"]);

export class ProviderError extends Error {
  readonly providerId: string;
  readonly category: ProviderErrorCategory;
  /** Whether this layer may retry the request (false once attempts are exhausted). */
  readonly retryable: boolean;
  readonly status?: number;
  /** The provider's own error text, sanitized of headers/secrets. */
  readonly providerMessage?: string;
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    options: {
      providerId: string;
      category: ProviderErrorCategory;
      retryable: boolean;
      status?: number;
      providerMessage?: string;
      retryAfterMs?: number;
    },
  ) {
    super(message);
    this.name = "ProviderError";
    this.providerId = options.providerId;
    this.category = options.category;
    this.retryable = options.retryable;
    this.status = options.status;
    this.providerMessage = options.providerMessage;
    this.retryAfterMs = options.retryAfterMs;
  }
}

/** Best-effort extraction of a human-readable message from a provider error body. */
export function extractProviderMessage(bodyText: string): string | null {
  if (bodyText === "") return null;
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (parsed !== null && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      // OpenAI-compatible: { error: { message } } | { message }
      const error = record.error;
      if (error !== null && typeof error === "object" && typeof (error as Record<string, unknown>).message === "string") {
        return (error as Record<string, unknown>).message as string;
      }
      if (typeof error === "string") return error;
      if (typeof record.message === "string") return record.message;
      // Google: { error: { message, status } } (covered above) — final fallback
    }
  } catch {
    // not JSON
  }
  return bodyText.length <= 300 ? bodyText : bodyText.slice(0, 300) + "…";
}

/** Maps an HTTP failure status to a categorized, retryability-annotated ProviderError. */
export function providerErrorFromStatus(
  providerId: string,
  status: number,
  bodyText: string,
  options: { retryAfterMs?: number; retryable?: boolean } = {},
): ProviderError {
  const providerMessage = extractProviderMessage(bodyText);
  const suffix = providerMessage ? `: ${providerMessage}` : "";
  const retryable = options.retryable ?? false;
  const base = { providerId, status, providerMessage: providerMessage ?? undefined };

  if (status === 401) {
    return new ProviderError(`${providerId}: authentication failed (HTTP 401)${suffix}`, { ...base, category: "auth", retryable: false });
  }
  if (status === 402) {
    return new ProviderError(`${providerId}: quota or credits exhausted (HTTP 402)${suffix}`, { ...base, category: "quota", retryable: false });
  }
  if (status === 403) {
    return new ProviderError(`${providerId}: permission denied (HTTP 403)${suffix}`, { ...base, category: "permission", retryable: false });
  }
  if (status === 404) {
    return new ProviderError(`${providerId}: not found (HTTP 404)${suffix}`, { ...base, category: "not_found", retryable: false });
  }
  if (status === 429) {
    return new ProviderError(`${providerId}: rate limited (HTTP 429)${suffix}`, {
      ...base,
      category: "rate_limit",
      retryable,
      retryAfterMs: options.retryAfterMs,
    });
  }
  if (status >= 500) {
    return new ProviderError(`${providerId}: server error (HTTP ${status})${suffix}`, { ...base, category: "server", retryable });
  }
  if (status === 408) {
    return new ProviderError(`${providerId}: request timed out (HTTP 408)${suffix}`, { ...base, category: "timeout", retryable: false });
  }
  return new ProviderError(`${providerId}: request rejected (HTTP ${status})${suffix}`, { ...base, category: "invalid_request", retryable: false });
}
