import type { ProviderDefinition } from "../providers/types.js";

/**
 * Phase 4 — credentials, quota-aware routing and cost controls.
 *
 * Three deliberately separate stores, mirroring the approved roadmap split:
 * - CredentialRegistry  WHO can serve a provider (credential records, masked,
 *                         resolved server-side on demand, never stored raw)
 * - QuotaLedger          HOW MUCH a quota pool may still spend (published
 *                         limits pre-request + runtime-exhaustion marks)
 * - RoutingEngine        WHICH provider/model/credential/pool serves a request
 *                         (ten strategies, fallback chains, never paid
 *                         automatically, cancellation-aware)
 *
 * Quota pools are the anti-bypass rule made executable: credentials that
 * share a pool share counters — multiple keys in one organization/project/
 * account NEVER multiply capacity; multiple pools (legitimately separate
 * accounts/projects) are separate capacity.
 */

// ─── Secret references (host vault) ─────────────────────────────────────────

/** The host's secret_ref binding shape (PLUGIN_SPEC; bound per plugin config path). */
export interface SecretRefBinding {
  type: "secret_ref";
  secretId: string;
  version?: number | "latest";
}

export function isSecretRefBinding(value: unknown): value is SecretRefBinding {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Partial<SecretRefBinding>;
  return candidate.type === "secret_ref" && typeof candidate.secretId === "string" && candidate.secretId.length > 0;
}

/** Narrow view of the host's ctx.secrets (the SDK's PluginSecretsClient). */
export interface SecretsClient {
  resolve(
    secretRef: string | SecretRefBinding,
    options?: { companyId?: string; configPath?: string },
  ): Promise<string>;
}

// ─── Credentials ────────────────────────────────────────────────────────────

export type CredentialSource = "host-config" | "env" | "auth-none";

export type CredentialStatus = "unknown" | "valid" | "invalid" | "unresolvable";

export interface CredentialRecord {
  /** Stable credential id (config-declared or env-derived). */
  id: string;
  providerId: string;
  label: string;
  /** host-config = a secret_ref binding in the operator's plugin config; env = the AWP_*-era bridge (CLI/tests); auth-none = no credential needed. */
  source: CredentialSource;
  /** secret_ref binding for host-config credentials (never the value). */
  secretRef?: SecretRefBinding;
  /** Environment variable name for env-bridge credentials. */
  envVar?: string;
  /** Quota pool: credentials sharing a poolId share quota (never multiply). */
  poolId: string;
  /** The host binding's config path (credentials.{index}.secretRef) — required for ctx.secrets.resolve. */
  configPath?: string;
  enabled: boolean;
  status: CredentialStatus;
  lastValidatedAt?: string;
  /** Masked preview (e.g. "gsk_••••••••9xK2"); filled only after a successful resolution; NEVER the raw value. */
  maskedPreview?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

// ─── Quota pools and limits ─────────────────────────────────────────────────

export type QuotaScopeLevel = ProviderDefinition["quotaScope"]["level"];

import type { QuotaLimits as ProviderQuotaLimits } from "../providers/types.js";
export type { QuotaLimits } from "../providers/types.js";

export interface QuotaPoolInfo {
  poolId: string;
  providerId: string;
  scopeLevel: QuotaScopeLevel;
  credentialIds: string[];
  /** Structured published limits (null = UNKNOWN for this pool: runtime-enforced only). */
  limits: ProviderQuotaLimits | null;
}

// ─── Routing ────────────────────────────────────────────────────────────────

/** The ten approved routing strategies. "explicit" ignores order; the rest order free-tier candidates. */
export const ROUTING_STRATEGIES = [
  "explicit",
  "round-robin",
  "weighted",
  "priority",
  "capability",
  "latency",
  "least-used",
  "most-quota",
  "free-first",
  "local-first",
] as const;
export type RoutingStrategyId = (typeof ROUTING_STRATEGIES)[number];

export interface RoutingCandidate {
  providerId: string;
  modelId: string;
  credentialId: string | null;
  poolId: string | null;
}

export type RoutingOutcome = "selected" | "fell-back" | "blocked" | "failed" | "cancelled" | "exhausted";

export interface RoutingDecision {
  id: string;
  at: string;
  strategy: RoutingStrategyId;
  providerId: string;
  modelId: string;
  credentialId?: string;
  poolId?: string;
  outcome: RoutingOutcome;
  reason: string;
  latencyMs?: number;
}

export interface UsageEvent {
  at: string;
  providerId: string;
  modelId: string;
  credentialId: string | null;
  poolId: string | null;
  inputTokens: number;
  outputTokens: number;
}

// ─── Runtime admission results ──────────────────────────────────────────────

export interface AdmissionDecision {
  allowed: boolean;
  reason?: string;
}
