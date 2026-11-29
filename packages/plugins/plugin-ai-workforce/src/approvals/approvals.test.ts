import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { WorkforceService } from "../workforce/service.js";
import { ApprovalRequiredError } from "../workforce/types.js";
import { ApprovalRejectedError, ApprovalService, classifyAction } from "./service.js";

/**
 * Phase 8 acceptance (roadmap Table 19): the policy engine classifies
 * actions (internal work autonomous, sensitive classes gated), gated
 * actions are blocked without approval (server-side, through the workforce
 * admission gates), the audit trail is complete and tamper-evident, and
 * approvals expire.
 */
const SIGNING_SECRET = "phase8-approval-test-secret";
const AGENT = "co-1:coordination:task-coordinator";

describe("policy engine", () => {
  it("internal work runs autonomously; sensitive classes require approval", () => {
    expect(classifyAction("internal-work")).toMatchObject({ action: "allow" });
    const sensitiveClasses = [
      "external-communication",
      "public-publishing",
      "production-deployment",
      "destructive-operation",
      "financial-commitment",
      "paid-api-usage",
      "production-data-change",
    ] as const;
    for (const actionClass of sensitiveClasses) {
      expect(classifyAction(actionClass)).toMatchObject({ action: "require-approval" });
    }
  });
});

describe("approval center", () => {
  let dir: string;
  let storePath: string;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "awp-approvals-"));
    storePath = path.join(dir, "approvals.json");
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function fresh(tag: string): Promise<ApprovalService> {
    const service = new ApprovalService({ storePath: path.join(dir, `${tag}.json`), signingSecret: SIGNING_SECRET, log: () => undefined });
    await service.load();
    return service;
  }

  it("gated actions are blocked without approval and allowed after an approved request (server-side enforcement)", async () => {
    const approvals = await fresh("enforce-1");
    const workforce = new WorkforceService({
      statePath: path.join(dir, "wf-enforce-1.json"),
      log: () => undefined,
      approvalEnforcement: (companyId, actionClass) => (approvals.enforce(companyId, actionClass).action === "allow" ? "allow" : "deny"),
    });
    await workforce.load();
    await workforce.instantiate("co-1");
    const task = await workforce.createTask("co-1", AGENT, "publishing task", "publish a report externally");

    // Without approval: the gated action class is blocked fail-closed.
    await expect(
      workforce.admit("co-1", AGENT, task.taskId, "publish-step", "generation", { actionClass: "public-publishing" }),
    ).rejects.toBeInstanceOf(ApprovalRequiredError);

    // Request + approve → the same admission passes.
    const request = await approvals.createRequest({
      companyId: "co-1",
      actionClass: "public-publishing",
      description: "Publish the quarterly research digest to the public blog",
      requestedBy: "reporting-agent",
    });
    await approvals.decide(request.requestId, "approved", "owner@company", "verified content");
    const admission = await workforce.admit("co-1", AGENT, task.taskId, "publish-step", "generation", { actionClass: "public-publishing" });
    expect(admission.alreadyAdmitted).toBe(false);
  });

  it("approvals expire — stale approvals never gate-pass", async () => {
    const approvals = await fresh("expiry");
    const request = await approvals.createRequest({
      companyId: "co-1",
      actionClass: "paid-api-usage",
      description: "Use a paid provider for one batch",
      requestedBy: "agent",
      ttlSeconds: 1,
    });
    await approvals.decide(request.requestId, "approved", "owner");
    expect(approvals.isApproved("co-1", "paid-api-usage")).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(approvals.isApproved("co-1", "paid-api-usage")).toBe(false);
    expect(approvals.enforce("co-1", "paid-api-usage")).toMatchObject({ action: "require-approval" });
    expect(approvals.list("co-1")[0]!.status).toBe("expired");
  });

  it("audit trail is complete and tamper-evident (hash chain + seal)", async () => {
    const approvals = await fresh("audit");
    const first = await approvals.createRequest({ companyId: "co-1", actionClass: "external-communication", description: "send the weekly summary", requestedBy: "agent" });
    await approvals.decide(first.requestId, "approved", "owner");
    const second = await approvals.createRequest({ companyId: "co-1", actionClass: "destructive-operation", description: "rebuild the index", requestedBy: "agent" });
    await approvals.decide(second.requestId, "denied", "owner", "too risky");
    const integrity = approvals.integrity();
    expect(integrity.auditChain.valid).toBe(true);
    expect(integrity.auditChain.entries).toBe(4); // request, approve, request, deny
    expect(integrity.fileSeal).toBe(true);
    // Tamper with the on-disk audit → verification fails.
    const statePath = path.join(dir, "audit.json");
    const raw = JSON.parse(await fs.readFile(statePath, "utf8"));
    raw.audit[1].result = "denied"; // flip the approval decision
    await fs.writeFile(statePath, JSON.stringify(raw, null, 2));
    const reloaded = await fresh("audit"); // same file: tag reuses it
    expect(reloaded.integrity().auditChain.valid).toBe(false);
  });

  it("secret-shaped descriptions are rejected from approval requests", async () => {
    const approvals = await fresh("secrets");
    await expect(
      approvals.createRequest({ companyId: "co-1", actionClass: "external-communication", description: "send this key gsk-abcdefghijklmnop1234", requestedBy: "agent" }),
    ).rejects.toBeInstanceOf(ApprovalRejectedError);
  });

  it("decision lifecycle: only pending requests can be decided; state persists", async () => {
    const approvals = await fresh("lifecycle");
    const request = await approvals.createRequest({ companyId: "co-1", actionClass: "production-deployment", description: "deploy the worker", requestedBy: "agent" });
    await approvals.decide(request.requestId, "approved", "owner");
    await expect(approvals.decide(request.requestId, "denied", "owner")).rejects.toBeInstanceOf(ApprovalRejectedError);
    const reloaded = await fresh("lifecycle");
    expect(reloaded.list("co-1")[0]!.status).toBe("approved");
    expect(reloaded.isApproved("co-1", "production-deployment")).toBe(true);
  });

  it("without the enforcement hook, gated classes stay blocked (Phase 7 fail-closed default)", async () => {
    const workforce = new WorkforceService({ statePath: path.join(dir, "wf-nocallback.json"), log: () => undefined });
    await workforce.load();
    await workforce.instantiate("co-1");
    const task = await workforce.createTask("co-1", AGENT, "task", "d");
    await expect(
      workforce.admit("co-1", AGENT, task.taskId, "s1", "generation", { actionClass: "production-data-change" }),
    ).rejects.toBeInstanceOf(ApprovalRequiredError);
  });
});
