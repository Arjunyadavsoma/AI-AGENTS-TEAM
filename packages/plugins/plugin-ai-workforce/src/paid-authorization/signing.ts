import { createHmac, timingSafeEqual } from "node:crypto";

import { type AuditEntry, type AuthorizationFileSeal, type PaidAuthorizationFile, type PaidAuthorizationRecord } from "./types.js";

/**
 * Deterministic serialization of a record's payload (everything except the
 * signature). Key order is fixed and absent optional fields become null so the
 * signed bytes depend on every security-relevant field, including status and
 * revocation data — flipping `revoked` back to `active` without the secret
 * invalidates the signature.
 */
export function canonicalAuthorizationPayload(record: Omit<PaidAuthorizationRecord, "signature">): string {
  return JSON.stringify({
    recordVersion: record.recordVersion,
    id: record.id,
    providerId: record.providerId,
    principal: record.principal,
    purpose: record.purpose,
    grantedAt: record.grantedAt,
    expiresAt: record.expiresAt,
    allowedModels: record.allowedModels ?? null,
    status: record.status,
    revokedAt: record.revokedAt ?? null,
    revokedBy: record.revokedBy ?? null,
  });
}

export function signAuthorizationRecord(
  record: Omit<PaidAuthorizationRecord, "signature">,
  signingSecret: string,
): string {
  return createHmac("sha256", signingSecret).update(canonicalAuthorizationPayload(record)).digest("hex");
}

/** Timing-safe signature verification; never throws, never logs the secret. */
export function verifyAuthorizationSignature(record: PaidAuthorizationRecord, signingSecret: string): boolean {
  const expected = signAuthorizationRecord(record, signingSecret);
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(record.signature ?? "", "utf8");
  if (a.length !== b.length || b.length === 0) return false;
  return timingSafeEqual(a, b);
}

// ─── Audit hash chain ────────────────────────────────────────────────────────

/** Deterministic serialization of an audit entry (everything except the signature). */
export function canonicalAuditPayload(entry: Omit<AuditEntry, "signature">): string {
  return JSON.stringify({
    at: entry.at,
    actor: entry.actor,
    action: entry.action,
    providerId: entry.providerId ?? null,
    recordId: entry.recordId ?? null,
    result: entry.result,
    detail: entry.detail ?? null,
  });
}

/** Signs an audit entry chained onto the previous entry's signature ("" for the first entry). */
export function signAuditEntry(
  entry: Omit<AuditEntry, "signature">,
  previousSignature: string,
  signingSecret: string,
): string {
  return createHmac("sha256", signingSecret)
    .update(`${previousSignature}\n${canonicalAuditPayload(entry)}`)
    .digest("hex");
}

export interface AuditChainVerification {
  valid: boolean;
  entries: number;
  /** Index of the first entry whose signature does not match the chain. */
  firstInvalidIndex?: number;
}

/**
 * Verifies the audit hash chain end to end: modification, deletion, or
 * insertion of any entry (or a different signing secret) breaks it at the
 * first affected index.
 */
export function verifyAuditChain(audit: readonly AuditEntry[], signingSecret: string): AuditChainVerification {
  let previous = "";
  for (let index = 0; index < audit.length; index++) {
    const entry = audit[index]!;
    const { signature, ...payload } = entry;
    const expected = signAuditEntry(payload, previous, signingSecret);
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(typeof signature === "string" ? signature : "", "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return { valid: false, entries: audit.length, firstInvalidIndex: index };
    }
    previous = signature;
  }
  return { valid: true, entries: audit.length };
}

// ─── Store seal (truncation detection) ────────────────────────────────────────

function hmacEqual(expected: string, actual: string | undefined): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(typeof actual === "string" ? actual : "", "utf8");
  return a.length === b.length && b.length > 0 && timingSafeEqual(a, b);
}

export function canonicalFileSealPayload(seal: Omit<AuthorizationFileSeal, "signature">): string {
  return JSON.stringify({
    recordCount: seal.recordCount,
    auditCount: seal.auditCount,
    lastAuditSignature: seal.lastAuditSignature ?? null,
  });
}

export function signFileSeal(seal: Omit<AuthorizationFileSeal, "signature">, signingSecret: string): string {
  return createHmac("sha256", signingSecret).update(canonicalFileSealPayload(seal)).digest("hex");
}

export interface StoreIntegrityVerification {
  auditChain: AuditChainVerification;
  /** null = unsealed legacy store; false = truncation or tampering detected. */
  fileSeal: boolean | null;
}

/**
 * Full store integrity check: the audit hash chain (modification/insertion)
 * plus the signed seal (record/audit counts + chain head), which also detects
 * tail truncation — deleting the last events — that a hash chain alone cannot.
 */
export function verifyStoreIntegrity(
  file: { records: readonly unknown[]; audit: readonly AuditEntry[]; seal?: AuthorizationFileSeal },
  signingSecret: string,
): StoreIntegrityVerification {
  const auditChain = verifyAuditChain(file.audit, signingSecret);
  let fileSeal: boolean | null = null;
  if (file.seal) {
    const { signature, ...payload } = file.seal;
    const matches = hmacEqual(signFileSeal(payload, signingSecret), signature);
    const lastSignature = file.audit.length > 0 ? (file.audit[file.audit.length - 1]!.signature ?? null) : null;
    const countsMatch =
      file.seal.recordCount === file.records.length &&
      file.seal.auditCount === file.audit.length &&
      file.seal.lastAuditSignature === lastSignature;
    fileSeal = matches && countsMatch;
  }
  return { auditChain, fileSeal };
}
