/**
 * Phase 11 — SSRF guard: the research layer retrieves user-influenced URLs
 * (search results), so retrieval must refuse to fetch internal targets.
 * Blocks non-http(s) schemes, loopback, private, link-local and cloud
 * metadata addresses by literal IP and by hostname. DNS-rebinding (a public
 * hostname resolving to a private IP at fetch time) is a host-level concern
 * documented as a residual limitation — the guard here closes the direct
 * internal-target class.
 */

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "metadata.google.internal",
  "instance-data",
]);

export class SsrfBlockedError extends Error {
  constructor(public readonly url: string, reason: string) {
    super(`Blocked internal target (${reason}): ${url}`);
    this.name = "SsrfBlockedError";
  }
}

/** Validates an http(s) URL for external retrieval; throws SsrfBlockedError otherwise. */
export function assertExternalHttpUrl(rawUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError(rawUrl, "unparseable URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SsrfBlockedError(rawUrl, `scheme "${parsed.protocol}" not allowed`);
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (BLOCKED_HOSTNAMES.has(hostname)) {
    throw new SsrfBlockedError(rawUrl, `hostname "${hostname}" is internal`);
  }
  if (isBlockedIpLiteral(hostname)) {
    throw new SsrfBlockedError(rawUrl, `address "${hostname}" is internal`);
  }
  // Hostnames that END in .internal / .local / .home are internal by convention.
  if (hostname.endsWith(".internal") || hostname.endsWith(".local") || hostname.endsWith(".home") || hostname.endsWith(".localhost")) {
    throw new SsrfBlockedError(rawUrl, `hostname "${hostname}" is an internal domain`);
  }
}

export function isBlockedIpLiteral(hostname: string): boolean {
  if (hostname.includes(":")) return isBlockedIpv6(hostname);
  const parts = hostname.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => Number(part));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return false;
  const [a, b] = octets as [number, number, number, number];
  if (a === 127) return true; // loopback
  if (a === 10) return true; // private
  if (a === 0) return true; // reserved
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 168) return true; // private
  if (a === 169 && b === 254) return true; // link-local + cloud metadata (169.254.169.254)
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  return false;
}

function isBlockedIpv6(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  if (normalized === "::" || normalized === "::1") return true;
  if (normalized.startsWith("fe80")) return true; // link-local
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true; // unique local
  if (normalized.startsWith("::ffff:")) {
    // IPv4-mapped: check the embedded v4 literal.
    return isBlockedIpLiteral(normalized.slice("::ffff:".length));
  }
  return false;
}
