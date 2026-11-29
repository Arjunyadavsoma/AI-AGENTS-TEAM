import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { signAuditEntry, signFileSeal, verifyStoreIntegrity } from "../paid-authorization/signing.js";
import type { AuditEntry, AuthorizationFileSeal } from "../paid-authorization/types.js";
import { detectSecretShapedContent } from "../memory/gate.js";
import { APPROVAL_REQUIRED_ACTIONS, type ApprovalRequiredAction } from "../workforce/types.js";

/**
 * Phase 8 — approval policies and autonomy enforcement.
 *
 * The policy engine classifies actions: internal work runs autonomously;
 * the seven sensitive action classes require human approval. The approval
 * center persists requests with a hash-chained, sealed audit trail (the
 * same tamper-evidence the paid authorizations use), and the enforcement
 * hook wires the workforce admission gates: a gated action is blocked
 * without an approved, unexpired request — the Phase 7 fail-closed stub
 * becomes an approvable workflow.
 */

export type ActionClass = ApprovalRequiredAction | "internal-work";

export type PolicyDecision =
  | { action: "allow"; reason: string }
  | { action: "require-approval"; actionClass: ApprovalRequiredAction; reason: string };

/** The policy engine: internal autonomy, sensitive classes gated. */
export function classifyAction(actionClass: ActionClass): PolicyDecision {
  if (actionClass === "internal-work") {
    return { action: "allow", reason: "internal work runs autonomously by policy" };
  }
  if ((APPROVAL_REQUIRED_ACTIONS as readonly string[]).includes(actionClass)) {
    return {
      action: "require-approval",
      actionClass: actionClass as ApprovalRequiredAction,
      reason: `action class "${actionClass}" requires human approval by policy`,
    };
  }
  return { action: "allow", reason: "unrecognized action classes default to internal autonomy" };
}

export type ApprovalStatus = "pending" | "approved" | "denied" | "expired";

export interface ApprovalRequest {
  requestId: string;
  companyId: string;
  actionClass: ApprovalRequiredAction;
  /** What will be done (masked: secret-shaped descriptions are rejected). */
  description: string;
  requestedBy: string;
  requestedAt: string;
  status: ApprovalStatus;
  decidedBy?: string;
  decidedAt?: string;
  decidedReason?: string;
  /** Approvals expire (default 24h) — stale approvals never gate-pass. */
  expiresAt: string;
}

interface ApprovalFile {
  fileVersion: 1;
  requests: ApprovalRequest[];
  audit: AuditEntry[];
  seal?: AuthorizationFileSeal;
}

export class ApprovalRejectedError extends Error {
  constructor(message: string) {
    super(`Approval rejected: ${message}`);
    this.name = "ApprovalRejectedError";
  }
}

export interface ApprovalServiceOptions {
  /** State file. Default: ~/.paperclip/awp/approvals.json */
  storePath?: string | null;
  /** Decision secret (hash chain + seal). Falls back to process env at call sites. */
  signingSecret?: string;
  defaultTtlSeconds?: number;
  log?: (line: string) => void;
}

export function defaultApprovalStorePath(): string {
  return path.join(os.homedir(), ".paperclip", "awp", "approvals.json");
}

const DEFAULT_TTL_SECONDS = 24 * 60 * 60;

export class ApprovalService {
  private file: ApprovalFile = { fileVersion: 1, requests: [], audit: [] };
  private readonly storePath: string | null;
  private readonly signingSecret: string | undefined;
  private readonly defaultTtlSeconds: number;
  private readonly log: (line: string) => void;
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(options: ApprovalServiceOptions = {}) {
    this.storePath = options.storePath === undefined ? defaultApprovalStorePath() : options.storePath;
    this.signingSecret = options.signingSecret;
    this.defaultTtlSeconds = options.defaultTtlSeconds ?? DEFAULT_TTL_SECONDS;
    this.log = options.log ?? (() => undefined);
  }

  async load(): Promise<void> {
    if (!this.storePath) return;
    try {
      const raw = JSON.parse(await fs.readFile(this.storePath, "utf8")) as Partial<ApprovalFile>;
      if (Array.isArray(raw.requests) && Array.isArray(raw.audit)) {
        this.file = { fileVersion: 1, requests: raw.requests, audit: raw.audit, seal: raw.seal };
      }
    } catch {
      this.file = { fileVersion: 1, requests: [], audit: [] }; // fresh (fail-closed: nothing pre-approved)
    }
  }

  private async save(): Promise<void> {
    if (!this.storePath) return;
    const secret = this.requireSecret();
    const directory = path.dirname(this.storePath);
    const tmp = `${this.storePath}.tmp-${process.pid}-${Date.now()}`;
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(tmp, JSON.stringify(this.file, null, 2) + "\n", { mode: 0o600 });
    await fs.rename(tmp, this.storePath);
    void secret;
  }

  private requireSecret(): string {
    const secret = this.signingSecret ?? process.env["AWP_PAID_AUTH_SIGNING_SECRET"];
    if (!secret) throw new ApprovalRejectedError("no signing secret configured (AWP_PAID_AUTH_SIGNING_SECRET) — approval decisions fail closed");
    return secret;
  }

  private appendAudit(action: "request" | "approve" | "deny" | "enforce", fields: { requestId: string; result: string; detail?: string }, actor: string): void {
    const secret = this.requireSecret();
    const previous = this.file.audit.length > 0 ? (this.file.audit[this.file.audit.length - 1]!.signature ?? "") : "";
    const payload = { at: new Date().toISOString(), actor, action, ...fields };
    const entry: AuditEntry = { ...payload, signature: signAuditEntry(payload, previous, secret) };
    this.file.audit.push(entry);
    const sealPayload = {
      recordCount: this.file.requests.length,
      auditCount: this.file.audit.length,
      lastAuditSignature: this.file.audit.length > 0 ? this.file.audit[this.file.audit.length - 1]!.signature : null,
    };
    this.file.seal = { ...sealPayload, signature: signFileSeal(sealPayload, secret) };
  }

  // ─── Request lifecycle ───────────────────────────────────────────────────

  async createRequest(input: {
    companyId: string;
    actionClass: ApprovalRequiredAction;
    description: string;
    requestedBy: string;
    ttlSeconds?: number;
  }): Promise<ApprovalRequest> {
    // Fail closed BEFORE any mutation: a missing signing secret must never
    // leave an unaudited, unpersisted request behind.
    this.requireSecret();
    if ((APPROVAL_REQUIRED_ACTIONS as readonly string[]).includes(input.actionClass) === false) {
      throw new ApprovalRejectedError(`"${input.actionClass}" is not an approval-gated action class`);
    }
    const secretLabel = detectSecretShapedContent(input.description);
    if (secretLabel) {
      throw new ApprovalRejectedError(`description contains a ${secretLabel} — secret material is blocked from approval requests by policy`);
    }
    const ttl = Math.min(input.ttlSeconds ?? this.defaultTtlSeconds, 7 * 24 * 60 * 60);
    const request: ApprovalRequest = {
      requestId: randomUUID(),
      companyId: input.companyId,
      actionClass: input.actionClass,
      description: input.description.slice(0, 2000),
      requestedBy: input.requestedBy,
      requestedAt: new Date().toISOString(),
      status: "pending",
      expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
    };
    this.file.requests.push(request);
    this.appendAudit("request", { requestId: request.requestId, result: "pending", detail: `${input.actionClass}: ${input.description.slice(0, 120)}` }, input.requestedBy);
    await this.persist();
    this.log(`approvals: request ${request.requestId} (${input.actionClass}) created by ${input.requestedBy}`);
    return request;
  }

  async decide(requestId: string, decision: "approved" | "denied", decidedBy: string, reason?: string): Promise<ApprovalRequest> {
    // Fail closed BEFORE any mutation (same atomicity rule as createRequest).
    this.requireSecret();
    const request = this.file.requests.find((entry) => entry.requestId === requestId);
    if (!request) throw new ApprovalRejectedError(`unknown approval request "${requestId}"`);
    if (request.status !== "pending") throw new ApprovalRejectedError(`request "${requestId}" is already ${request.status}`);
    request.status = decision;
    request.decidedBy = decidedBy;
    request.decidedAt = new Date().toISOString();
    request.decidedReason = reason;
    this.appendAudit(decision === "approved" ? "approve" : "deny", { requestId, result: decision, detail: reason }, decidedBy);
    await this.persist();
    this.log(`approvals: request ${requestId} ${decision} by ${decidedBy}`);
    return request;
  }

  /** The enforcement hook: does an approved, unexpired request cover this action class for this company? */
  isApproved(companyId: string, actionClass: ApprovalRequiredAction): boolean {
    const now = Date.now();
    return this.file.requests.some(
      (request) =>
        request.companyId === companyId &&
        request.actionClass === actionClass &&
        request.status === "approved" &&
        new Date(request.expiresAt).getTime() > now,
    );
  }

  /**
   * Server-side enforcement, wiring the workforce run brakes: allow internal
   * work; gate sensitive classes on an approved, unexpired request. Called
   * by the workforce admission path before any external action.
   */
  enforce(companyId: string, actionClass: ActionClass): PolicyDecision | { action: "allow"; via: string } {
    const decision = classifyAction(actionClass);
    if (decision.action === "allow") return decision;
    if (this.isApproved(companyId, decision.actionClass)) {
      return { action: "allow", reason: `approved request covers action class "${decision.actionClass}"` };
    }
    return decision;
  }

  list(companyId?: string): ApprovalRequest[] {
    const now = Date.now();
    return this.file.requests
      .filter((request) => (companyId ? request.companyId === companyId : true))
      .map((request) => (request.status === "approved" && new Date(request.expiresAt).getTime() <= now ? { ...request, status: "expired" } : request));
  }

  /** Tamper-evidence verification (hash chain + seal — no raw decisions re-derivable). */
  integrity(): ReturnType<typeof verifyStoreIntegrity> {
    return verifyStoreIntegrity({ records: this.file.requests, audit: this.file.audit, seal: this.file.seal }, this.requireSecret());
  }

  private async persist(): Promise<void> {
    if (!this.storePath) return;
    const secret = this.requireSecret();
    // Serialize writes (the same discipline as the paid-authorization store).
    this.writeChain = this.writeChain.then(
      async () => {
        try {
          const directory = path.dirname(this.storePath!);
          await fs.mkdir(directory, { recursive: true });
          const tmp = `${this.storePath}.tmp-${process.pid}-${Date.now()}`;
          await fs.writeFile(tmp, JSON.stringify(this.file, null, 2) + "\n", { mode: 0o600 });
          await fs.rename(tmp, this.storePath!);
        } catch (error) {
          this.log(`approvals: persist failed: ${String(error)}`);
        }
      },
      async () => undefined,
    );
    await this.writeChain;
    void secret;
  }
}
