/**
 * Paid-provider authorization (Phase 3, master rules Part 5 / phase spec
 * section 2).
 *
 * Phase 2 made paid routing unrepresentable in configuration. Phase 3 keeps
 * that invariant for AUTOMATIC routing and adds the missing concept: explicit,
 * human-authorized paid EXECUTION. The two are strictly separate:
 *
 *   - configuration/env can never enable a paid provider (unchanged from Phase 2)
 *   - automatic routing never selects a paid provider (enforced by the routing
 *     eligibility machine, see ../providers/eligibility.ts)
 *   - paid execution requires a valid authorization record: created only by an
 *     explicit operator CLI action, HMAC-signed with an instance secret,
 *     bounded in time and scope, revocable, and written to an append-only audit
 *     trail
 *
 * A record never contains key material, so the store is safe to display.
 */

export const AUTHORIZATION_FILE_VERSION = 1 as const;
export const AUTHORIZATION_RECORD_VERSION = 1 as const;

export interface PaidAuthorizationRecord {
  recordVersion: typeof AUTHORIZATION_RECORD_VERSION;
  /** Unique record id (UUID v4). */
  id: string;
  /** Provider this record authorizes for explicit paid use. */
  providerId: string;
  /** Human who granted the authorization (operator identity label). */
  principal: string;
  /** Why the authorization exists (required, auditable). */
  purpose: string;
  grantedAt: string;
  /** Hard expiry; authorization never outlives this timestamp. */
  expiresAt: string;
  /** Optional model scope; when set, only these models are authorized. */
  allowedModels?: string[];
  status: "active" | "revoked";
  revokedAt?: string;
  revokedBy?: string;
  /** HMAC-SHA256 over the canonical payload, computed with the instance signing secret. */
  signature: string;
}

export type AuthorizationDenyReason =
  | "signing-secret-missing"
  | "store-unavailable"
  | "no-record"
  | "revoked"
  | "expired"
  | "bad-signature"
  | "model-not-in-scope";

export type AuthorizationDecision =
  | { authorized: true; record: PaidAuthorizationRecord }
  | { authorized: false; reason: AuthorizationDenyReason; detail?: string };

/**
 * Audit actions. The first five are paid-authorization lifecycle events; the
 * last four are the Phase 8 approval-center events, which share the same
 * hash-chained audit type.
 */
export type AuditAction =
  | "grant"
  | "revoke"
  | "verify"
  | "verify-denied"
  | "grant-error"
  | "request"
  | "approve"
  | "deny"
  | "enforce";

export interface AuditEntry {
  at: string;
  actor: string;
  action: AuditAction;
  providerId?: string;
  recordId?: string;
  result: string;
  detail?: string;
  /**
   * HMAC-SHA256 over the canonical entry payload chained with the previous
   * entry's signature — a hash chain, so any silent modification, deletion,
   * or insertion of audit entries is detectable by verifyAuditChain().
   */
  signature: string;
}

export interface AuthorizationFileSeal {
  /** Number of records at seal time — mismatch means records were removed. */
  recordCount: number;
  /** Number of audit entries at seal time — mismatch means the trail was truncated. */
  auditCount: number;
  /** Chain head at seal time — mismatch means entries were added or removed. */
  lastAuditSignature: string | null;
  /** HMAC-SHA256 over the canonical seal payload. */
  signature: string;
}

export interface PaidAuthorizationFile {
  fileVersion: typeof AUTHORIZATION_FILE_VERSION;
  records: PaidAuthorizationRecord[];
  audit: AuditEntry[];
  /**
   * Tamper-evidence seal, rewritten on every write: the hash chain localizes
   * modification/insertion, the signed seal additionally detects tail
   * truncation (deleting the last events), which a chain alone cannot.
   * Absent only in legacy stores written before the seal existed.
   */
  seal?: AuthorizationFileSeal;
}

export interface GrantInput {
  providerId: string;
  principal: string;
  purpose: string;
  allowedModels?: string[];
  /** Lifetime in seconds; default 7 days, hard maximum 30 days. */
  ttlSeconds?: number;
}

/** Default authorization lifetime: 7 days. */
export const DEFAULT_AUTHORIZATION_TTL_SECONDS = 7 * 24 * 60 * 60;
/** Hard maximum authorization lifetime: 30 days — authorizations must never be permanent. */
export const MAX_AUTHORIZATION_TTL_SECONDS = 30 * 24 * 60 * 60;

export const PAID_AUTH_SIGNING_SECRET_ENV = "AWP_PAID_AUTH_SIGNING_SECRET";

export const AUTHORIZATION_DENY_REASON_EXPLANATIONS: Record<AuthorizationDenyReason, string> = {
  "signing-secret-missing":
    "the instance has no paid-authorization signing secret (AWP_PAID_AUTH_SIGNING_SECRET), so no authorization can be valid — paid execution stays unavailable",
  "store-unavailable": "the paid-authorization store could not be read — failing closed",
  "no-record": "no authorization record exists for this provider",
  revoked: "the authorization record has been revoked",
  expired: "the authorization record has expired",
  "bad-signature": "the authorization record's signature is invalid (tampered or created with a different secret)",
  "model-not-in-scope": "the requested model is outside the authorization's allowed-model scope",
};
