import { isDataTier, type DataTier } from "../classification/tiers.js";
import type { MemoryGateAction, MemoryGateDecision } from "./types.js";
import { MemoryWriteRejectedError } from "./types.js";

/**
 * The classification gate (Phase 5): runs before EVERY embedding request —
 * including query embedding — and decides embed / defer / reject. Never a
 * silent substitution: every decision carries its reason and an audit line.
 *
 * Tier rules (approved matrix, config-carried):
 * - restricted: never leaves the platform — keyword-only storage, no
 *   embedding at all (local included).
 * - confidential: deferred — keyword-only until an approved provider exists;
 *   the operator MAY opt into LOCAL (Ollama) embeddings, never external.
 * - internal: Cloudflare Workers AI (verified no-training terms) only.
 * - public: the free providers whose terms permit it.
 *
 * Write-time policy: secret-shaped content is rejected outright (never
 * stored), independent of tier.
 */

export interface MemoryGatePolicies {
  [tier: string]: { externalProcessing: "allowed" | "deferred" | "never"; eligibleEmbeddingProviders: string[] };
}

export interface MemoryGateOptions {
  policies: MemoryGatePolicies;
  defaultTier: DataTier;
  /** Operator opt-in: confidential-tier content may use LOCAL (Ollama) embeddings — never external. */
  localEmbeddingOptIn: boolean;
  /** Registered, active adapter provider ids. */
  activeProviders: string[];
  /** Whether a credential is currently resolvable for a provider (credential source). */
  hasCredential(providerId: string): boolean;
}

/** Secret-shaped content patterns blocked from memory records at write time. */
const SECRET_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /\b(?:gsk|sk|csk)-[A-Za-z0-9_-]{16,}\b/, label: "provider API key" },
  { pattern: /\bghp_[A-Za-z0-9]{20,}\b/, label: "GitHub token" },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/, label: "GitHub fine-grained token" },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/, label: "AWS access key id" },
  { pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/, label: "Google API key" },
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, label: "private key block" },
];

export function detectSecretShapedContent(content: string): string | null {
  for (const { pattern, label } of SECRET_PATTERNS) {
    if (pattern.test(content)) return label;
  }
  return null;
}

export function decideMemoryGate(
  input: { content: string; labeledTier?: string },
  options: MemoryGateOptions,
): MemoryGateDecision {
  // Write-time policy: secret-shaped content is never stored at all.
  const secretLabel = detectSecretShapedContent(input.content);
  if (secretLabel) {
    throw new MemoryWriteRejectedError(
      `content contains a ${secretLabel} — secret material is blocked from memory records by policy (independent of tier)`,
    );
  }

  const tier: DataTier = input.labeledTier !== undefined && isDataTier(input.labeledTier) ? input.labeledTier : options.defaultTier;
  const policy = options.policies[tier] ?? { externalProcessing: "never" as const, eligibleEmbeddingProviders: [] };
  const active = new Set(options.activeProviders);

  if (policy.externalProcessing === "never") {
    return decision(tier, "defer", null, [], "restricted-tier content never leaves the platform — stored keyword-only, no embedding (local included)");
  }

  if (policy.externalProcessing === "deferred") {
    if (options.localEmbeddingOptIn && active.has("ollama-local")) {
      return decision(
        tier,
        "embed",
        "ollama-local",
        ["ollama-local"],
        "confidential tier: LOCAL embedding opt-in enabled (content stays on the worker host; never sent to an external provider)",
      );
    }
    return decision(tier, "defer", null, [], "confidential tier is deferred — keyword-only until an approved provider exists (local opt-in is off)");
  }

  // allowed: first eligible (policy order) provider that is active AND credentialed.
  const eligible = policy.eligibleEmbeddingProviders.filter((providerId) => active.has(providerId));
  const chosen = eligible.find((providerId) => options.hasCredential(providerId)) ?? null;
  if (chosen) {
    return decision(tier, "embed", chosen, eligible, `tier-eligible provider "${chosen}" selected for embedding`);
  }
  return decision(
    tier,
    "defer",
    null,
    eligible,
    eligible.length === 0
      ? "no tier-eligible embedding provider is active — keyword-only storage"
      : "no tier-eligible embedding provider is credentialed — keyword-only storage (never a silent substitution)",
  );
}

function decision(
  tier: DataTier,
  action: MemoryGateAction,
  providerId: string | null,
  eligibleProviders: string[],
  reason: string,
): MemoryGateDecision {
  return {
    tier,
    action,
    providerId,
    eligibleProviders,
    reason,
    logged: `memory-gate tier=${tier} action=${action}${providerId ? ` provider=${providerId}` : ""} :: ${reason}`,
  };
}
