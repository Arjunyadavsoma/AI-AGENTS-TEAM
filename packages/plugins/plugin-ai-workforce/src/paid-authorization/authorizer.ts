import { randomUUID } from "node:crypto";
import * as os from "node:os";

import { signAuditEntry, signAuthorizationRecord, signFileSeal, verifyAuthorizationSignature } from "./signing.js";
import {
  AuthorizationStoreUnavailableError,
  type AuthorizationStore,
} from "./store.js";
import {
  AUTHORIZATION_DENY_REASON_EXPLANATIONS,
  AUTHORIZATION_RECORD_VERSION,
  DEFAULT_AUTHORIZATION_TTL_SECONDS,
  MAX_AUTHORIZATION_TTL_SECONDS,
  PAID_AUTH_SIGNING_SECRET_ENV,
  type AuditAction,
  type AuditEntry,
  type AuthorizationDecision,
  type GrantInput,
  type PaidAuthorizationFile,
  type PaidAuthorizationRecord,
} from "./types.js";

export class MissingSigningSecretError extends Error {
  constructor() {
    super(
      `Paid-provider authorization requires the instance signing secret (${PAID_AUTH_SIGNING_SECRET_ENV} in the instance environment, or --secret-stdin for the CLI). ` +
        "Without it, paid execution stays unavailable — this fails closed by design.",
    );
    this.name = "MissingSigningSecretError";
  }
}

export class AuthorizationRecordNotFoundError extends Error {
  constructor(public readonly recordId: string) {
    super(`No paid-authorization record with id "${recordId}"`);
    this.name = "AuthorizationRecordNotFoundError";
  }
}

export class InvalidGrantInputError extends Error {
  constructor(reason: string) {
    super(`Invalid paid-authorization grant: ${reason}`);
    this.name = "InvalidGrantInputError";
  }
}

export interface PaidAuthorizerOptions {
  /** Instance signing secret; defaults to process.env[AWP_PAID_AUTH_SIGNING_SECRET]. */
  signingSecret?: string;
  /** Clock injection for tests. */
  now?: () => Date;
  /** Audit actor label; defaults to the OS user. */
  actor?: string;
}

export interface RevokeInput {
  recordId: string;
  by: string;
}

/**
 * Paid-provider authorization: grant, revoke, and fail-closed verification.
 *
 * Invariants enforced here and covered by tests:
 * - grants require the signing secret (env-only or stdin; never configuration)
 * - authorizations are bounded (default 7 days, hard max 30 days)
 * - revocation and expiry take effect immediately
 * - tampered records fail signature verification and deny authorization
 * - a missing secret, or an unreadable store, denies authorization (fail closed)
 */
export class PaidAuthorizer {
  constructor(
    private readonly store: AuthorizationStore,
    private readonly options: PaidAuthorizerOptions = {},
  ) {}

  private get signingSecret(): string | undefined {
    return this.options.signingSecret ?? process.env[PAID_AUTH_SIGNING_SECRET_ENV];
  }

  private get now(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  private get actor(): string {
    return this.options.actor ?? `${os.userInfo().username}@local`;
  }

  private static readonly DENY_PRECEDENCE = ["revoked", "expired", "bad-signature", "model-not-in-scope"] as const;

  async grant(input: GrantInput): Promise<PaidAuthorizationRecord> {
    const secret = this.signingSecret;
    if (!secret) throw new MissingSigningSecretError();
    this.validateGrantInput(input);

    const now = this.now;
    const expiresAt = new Date(now.getTime() + (input.ttlSeconds ?? DEFAULT_AUTHORIZATION_TTL_SECONDS) * 1000);
    const record: PaidAuthorizationRecord = {
      recordVersion: AUTHORIZATION_RECORD_VERSION,
      id: randomUUID(),
      providerId: input.providerId,
      principal: input.principal,
      purpose: input.purpose,
      grantedAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
      allowedModels: input.allowedModels && input.allowedModels.length > 0 ? [...input.allowedModels] : undefined,
      status: "active",
      signature: "",
    };
    record.signature = signAuthorizationRecord(record, secret);

    // update() serializes the read-modify-write (in-process chain + file
    // lock), so concurrent grants — including from another process — can
    // never lose an update. Mutations that throw leave the store untouched.
    await this.store.update((file) => {
      file.records.push(record);
      this.appendChainedAudit(file, "grant", secret, {
        providerId: record.providerId,
        recordId: record.id,
        result: "granted",
      });
      this.sealFile(file, secret);
    });
    return record;
  }

  async revoke(input: RevokeInput): Promise<PaidAuthorizationRecord> {
    const secret = this.signingSecret;
    if (!secret) throw new MissingSigningSecretError();

    return this.store.update((file) => {
      const record = file.records.find((entry) => entry.id === input.recordId);
      if (!record) throw new AuthorizationRecordNotFoundError(input.recordId);

      if (record.status === "revoked") {
        this.appendChainedAudit(file, "revoke", secret, {
          providerId: record.providerId,
          recordId: record.id,
          result: "already-revoked",
        });
        this.sealFile(file, secret);
        return record;
      }

      // The signature covers status and revocation data, so revocation re-signs:
      // flipping a record back to "active" without the secret invalidates it.
      const revoked: Omit<PaidAuthorizationRecord, "signature"> = {
        ...record,
        status: "revoked",
        revokedAt: this.now.toISOString(),
        revokedBy: input.by,
      };
      const updated: PaidAuthorizationRecord = { ...revoked, signature: signAuthorizationRecord(revoked, secret) };
      file.records = file.records.map((entry) => (entry.id === updated.id ? updated : entry));
      this.appendChainedAudit(file, "revoke", secret, {
        providerId: updated.providerId,
        recordId: updated.id,
        result: "revoked",
        detail: `by ${input.by}`,
      });
      this.sealFile(file, secret);
      return updated;
    });
  }

  async list(): Promise<Pick<PaidAuthorizationFile, "records" | "audit" | "seal">> {
    const file = await this.store.load();
    return { records: [...file.records], audit: [...file.audit], seal: file.seal };
  }

  /**
   * Fail-closed authorization check. Runs before every paid request; programmatic
   * checks are intentionally NOT audited per call (only grant/revoke/explicit
   * CLI verify are), to keep the audit trail readable and avoid log flooding.
   */
  async isAuthorized(providerId: string, options: { modelId?: string } = {}): Promise<AuthorizationDecision> {
    const secret = this.signingSecret;
    if (!secret) {
      return { authorized: false, reason: "signing-secret-missing", detail: AUTHORIZATION_DENY_REASON_EXPLANATIONS["signing-secret-missing"] };
    }

    let file;
    try {
      file = await this.store.load();
    } catch (error) {
      if (error instanceof AuthorizationStoreUnavailableError) {
        return { authorized: false, reason: "store-unavailable", detail: error.message };
      }
      return { authorized: false, reason: "store-unavailable", detail: String(error) };
    }

    const candidates = file.records
      .filter((record) => record.providerId === providerId)
      .sort((a, b) => b.grantedAt.localeCompare(a.grantedAt));
    if (candidates.length === 0) {
      return { authorized: false, reason: "no-record", detail: AUTHORIZATION_DENY_REASON_EXPLANATIONS["no-record"] };
    }

    const reasons = new Set<string>();
    for (const record of candidates) {
      if (!verifyAuthorizationSignature(record, secret)) {
        reasons.add("bad-signature");
        continue;
      }
      if (record.status === "revoked") {
        reasons.add("revoked");
        continue;
      }
      if (new Date(record.expiresAt).getTime() <= this.now.getTime()) {
        reasons.add("expired");
        continue;
      }
      if (options.modelId && record.allowedModels && !record.allowedModels.includes(options.modelId)) {
        reasons.add("model-not-in-scope");
        continue;
      }
      return { authorized: true, record };
    }

    for (const reason of PaidAuthorizer.DENY_PRECEDENCE) {
      if (reasons.has(reason)) {
        return { authorized: false, reason, detail: AUTHORIZATION_DENY_REASON_EXPLANATIONS[reason] };
      }
    }
    return { authorized: false, reason: "no-record", detail: AUTHORIZATION_DENY_REASON_EXPLANATIONS["no-record"] };
  }

  /** Explicit verify used by the CLI (audited, unlike programmatic checks). */
  async verifyWithAudit(providerId: string, options: { modelId?: string; actor?: string } = {}): Promise<AuthorizationDecision> {
    const secret = this.signingSecret;
    if (!secret) throw new MissingSigningSecretError();
    const decision = await this.isAuthorized(providerId, options);
    await this.store.update((file) => {
      this.appendChainedAudit(file, decision.authorized ? "verify" : "verify-denied", secret, {
        providerId,
        recordId: decision.authorized ? decision.record.id : undefined,
        result: decision.authorized ? "authorized" : `denied: ${decision.reason}`,
        detail: options.modelId ? `model=${options.modelId}` : undefined,
      });
      this.sealFile(file, secret);
    });
    return decision;
  }

  private validateGrantInput(input: GrantInput): void {
    if (!input.providerId || input.providerId.trim() === "") throw new InvalidGrantInputError("providerId is required");
    if (!input.principal || input.principal.trim() === "") throw new InvalidGrantInputError("principal is required (who authorized this)");
    if (!input.purpose || input.purpose.trim() === "") throw new InvalidGrantInputError("purpose is required (why)");
    const ttl = input.ttlSeconds ?? DEFAULT_AUTHORIZATION_TTL_SECONDS;
    if (!Number.isInteger(ttl) || ttl <= 0 || ttl > MAX_AUTHORIZATION_TTL_SECONDS) {
      throw new InvalidGrantInputError(
        `ttlSeconds must be an integer between 1 and ${MAX_AUTHORIZATION_TTL_SECONDS} (30 days); got ${input.ttlSeconds}`,
      );
    }
  }

  private auditEntry(action: AuditAction, fields: { providerId?: string; recordId?: string; result: string; detail?: string }) {
    return {
      at: this.now.toISOString(),
      actor: this.actor,
      action,
      ...fields,
    };
  }

  /**
   * Appends a hash-chained audit entry: the signature covers the entry plus
   * the previous entry's signature, so silent modification, deletion, or
   * insertion anywhere in the trail breaks verification at that point.
   */
  private appendChainedAudit(
    file: PaidAuthorizationFile,
    action: AuditAction,
    secret: string,
    fields: { providerId?: string; recordId?: string; result: string; detail?: string },
  ): void {
    const previous = file.audit.length > 0 ? (file.audit[file.audit.length - 1]!.signature ?? "") : "";
    const payload = this.auditEntry(action, fields);
    const entry: AuditEntry = { ...payload, signature: signAuditEntry(payload, previous, secret) };
    file.audit.push(entry);
  }

  /**
   * Rewrites the signed seal (record/audit counts + chain head). The seal is
   * what detects tail truncation — deleting the last events — which the hash
   * chain alone cannot see.
   */
  private sealFile(file: PaidAuthorizationFile, secret: string): void {
    const payload = {
      recordCount: file.records.length,
      auditCount: file.audit.length,
      lastAuditSignature: file.audit.length > 0 ? (file.audit[file.audit.length - 1]!.signature ?? null) : null,
    };
    file.seal = { ...payload, signature: signFileSeal(payload, secret) };
  }
}
