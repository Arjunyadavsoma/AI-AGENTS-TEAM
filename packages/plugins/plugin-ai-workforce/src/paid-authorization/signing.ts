import { createHmac, timingSafeEqual } from "node:crypto";

import { type PaidAuthorizationRecord } from "./types.js";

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
