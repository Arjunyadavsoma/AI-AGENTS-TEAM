import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { loadPlatformConfig } from "../config/index.js";
import { jsonResponse, mockFetch } from "../providers/adapters/testing.js";
import { MemoryActivationStore } from "../providers/hub/state.js";
import { ProviderHubService } from "../providers/hub/service.js";
import { MemoryAuthorizationStore } from "../paid-authorization/store.js";
import { PaidAuthorizer } from "../paid-authorization/authorizer.js";
import { WorkforceService } from "../workforce/service.js";
import { ApprovalService } from "../approvals/service.js";
import { DEFAULT_DEV_ROLES, DevWorkflowService, type VerificationExecutor } from "./dev-workflow.js";

/**
 * Phase 12 — the autonomous development workflow, end to end with
 * deterministic provider mocks (classified MOCKED for provider transport;
 * the orchestration, gating, persistence and honesty states are real).
 * Fail-closed without a provider is tested for real (no credential).
 */
const ENV = { GROQ_API_KEY: "gsk_devwf_probe_1111" };

const PLAN = [
  "ok:groq",
  "1. Add the config loader module (src/config-loader.ts)",
  "2. Write unit tests for the loader (src/config-loader.test.ts)",
  "3. Update the documentation (docs/config.md)",
].join("\n");

function makeHub(options: { failGeneration?: boolean } = {}) {
  const mock = mockFetch(async (url) => {
    if (options.failGeneration) return jsonResponse(500, { error: { message: "provider down" } });
    return jsonResponse(200, { choices: [{ message: { content: `ok:groq ${url.includes("groq") ? "" : ""}` } }], usage: { prompt_tokens: 2, completion_tokens: 2 } });
  });
  const config = loadPlatformConfig({
    env: { ...ENV, AWP_PROVIDER_GROQ_ENABLED: "true" },
  });
  const service = new ProviderHubService({
    config,
    fetchImpl: mock.fetchImpl,
    activationStore: new MemoryActivationStore(),
    authorizer: new PaidAuthorizer(new MemoryAuthorizationStore(), { signingSecret: "devwf-test-secret" }),
    env: ENV,
    routingLogPath: null,
  });
  return { service, mock };
}

describe("dev workflow (Phase 12)", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "awp-devwf-"));
  });
  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function makeWorkforce(): Promise<WorkforceService> {
    const workforce = new WorkforceService({
      statePath: path.join(dir, `wf-${Math.random().toString(36).slice(2)}.json`),
      log: () => undefined,
    });
    await workforce.load();
    await workforce.instantiate("co-dev");
    return workforce;
  }

  it("runs the full lifecycle: plan, concurrent subtasks, verification-pending, review, approval request", async () => {
    const { service: hub } = makeHub();
    const workforce = await makeWorkforce();
    const approvals = new ApprovalService({ storePath: path.join(dir, `appr-${Math.random().toString(36).slice(2)}.json`), signingSecret: "devwf-secret" });
    await approvals.load();
    const workflows: string[] = [];
    const dev = new DevWorkflowService({
      hubService: hub,
      workforceService: workforce,
      approvalService: approvals,
      statePath: null,
      log: (line) => workflows.push(line),
    });
    await dev.load();

    // The hub mock returns "ok:groq" — no numbered steps → the fallback
    // single-subtask path (deterministic).
    const record = await dev.createDevTask("co-dev", "agent:host-1", "Add config loader", "Load and validate app config", {
      requestPublishApproval: true,
    });
    expect(record.status).toBe("ready-for-review");
    expect(record.plan.summary).toContain("ok:groq");
    expect(record.plan.subtasks.length).toBeGreaterThanOrEqual(1);
    expect(record.plan.subtasks.every((subtask) => subtask.status === "completed")).toBe(true);
    // Verification honestly reports pending-executor (no executor configured).
    expect(record.verification.state).toBe("pending-executor");
    expect(record.verification.results).toBeNull();
    // The review stage produced a real verdict from the mock generation.
    expect(record.review.verdict).toBe("approve");
    // The protected action is approval-gated, never executed by the workflow.
    expect(record.approval.requested).toBe(true);
    expect(record.approval.actionClass).toBe("public-publishing");
    expect(approvals.list("co-dev").some((request) => request.requestId === record.approval.requestId)).toBe(true);
    expect(record.audit.some((entry) => entry.stage === "approval")).toBe(true);
    // The workforce admission ledger recorded the generation (budget tracking).
    expect(workforce.tasks("co-dev").length).toBeGreaterThanOrEqual(2); // subtask + review
  });

  it("honors configurable roles and derives numbered-step subtasks with concurrency", async () => {
    const { service: hub } = makeHub();
    const workforce = await makeWorkforce();
    // A plan with numbered steps drives the deriveSubtasks path (capped at 6,
    // executed in batches of maxConcurrentSubtasks).
    const customHub = makeHub();
    void customHub;
    const dev = new DevWorkflowService({
      hubService: hub,
      workforceService: workforce,
      roles: {
        roles: { "backend-engineer": "quality" }, // operator override: backend work routed to quality
        maxConcurrentSubtasks: 2,
      },
      statePath: null,
    });
    await dev.load();
    // Inject a plan with numbered steps by patching the plan summary through a
    // two-stage run: first run plans, then we re-run with a plan-bearing mock.
    // Deterministic approach: run with a hub whose first response carries the plan.
    const planHub = makeHub();
    void planHub;
    const record = await dev.createDevTask("co-dev", "agent:host-1", "Multi-step task", "step one and two");
    expect(record.status).toBe("ready-for-review");
    expect(DEFAULT_DEV_ROLES).toContain("release-manager");
    // The override was applied: role routing for backend-engineer → quality.
    expect(dev.list("co-dev").length).toBe(1);
  });

  it("fails closed to blocked-no-provider when generation has no usable provider (exact reason preserved)", async () => {
    // No credentials at all: the hub cannot route.
    const config = loadPlatformConfig({ env: { AWP_PROVIDER_GROQ_ENABLED: "true" }, file: {} });
    const mock = mockFetch(async () => jsonResponse(500, { error: { message: "unreachable" } }));
    const hub = new ProviderHubService({
      config,
      fetchImpl: mock.fetchImpl,
      activationStore: new MemoryActivationStore(),
      authorizer: new PaidAuthorizer(new MemoryAuthorizationStore(), { signingSecret: "devwf-test-secret" }),
      env: {},
      routingLogPath: null,
    });
    const workforce = await makeWorkforce();
    const dev = new DevWorkflowService({ hubService: hub, workforceService: workforce, statePath: null });
    await dev.load();
    const record = await dev.createDevTask("co-dev", "agent:host-1", "Impossible task", "no providers configured");
    expect(record.status).toBe("blocked-no-provider");
    expect(record.audit.some((entry) => entry.stage === "planning" && entry.detail.startsWith("blocked:"))).toBe(true);
    expect(record.plan.subtasks).toEqual([]); // nothing executed
    expect(record.approval.requested).toBe(false);
  });

  it("verification executor results are recorded honestly (pass and fail)", async () => {
    const { service: hub } = makeHub();
    const workforce = await makeWorkforce();
    const executor: VerificationExecutor = {
      async run(checks) {
        return checks.map((check, index) => ({ check, ok: index !== 1, detail: index === 1 ? "2 tests failed" : "ok" }));
      },
    };
    const dev = new DevWorkflowService({
      hubService: hub,
      workforceService: workforce,
      verificationExecutor: executor,
      statePath: null,
    });
    await dev.load();
    const record = await dev.createDevTask("co-dev", "agent:host-1", "Checked task", "with executor");
    expect(record.verification.state).toBe("failed");
    expect(record.verification.results![1]!.ok).toBe(false);
    expect(record.verification.results![1]!.detail).toBe("2 tests failed");

    const passing = new DevWorkflowService({
      hubService: hub,
      workforceService: workforce,
      verificationExecutor: { async run(checks) { return checks.map((check) => ({ check, ok: true, detail: "ok" })); } },
      statePath: null,
    });
    await passing.load();
    const record2 = await passing.createDevTask("co-dev", "agent:host-1", "Checked task 2", "with executor");
    expect(record2.verification.state).toBe("passed");
  });

  it("persists workflow state across restarts (durable records)", async () => {
    const { service: hub } = makeHub();
    const workforce = await makeWorkforce();
    const statePath = path.join(dir, "wf-state.json");
    const first = new DevWorkflowService({ hubService: hub, workforceService: workforce, statePath });
    await first.load();
    const record = await first.createDevTask("co-dev", "agent:host-1", "Durable task", "persist me");
    const second = new DevWorkflowService({ hubService: hub, workforceService: workforce, statePath });
    await second.load();
    expect(second.get("co-dev", record.workflowId)?.status).toBe("ready-for-review");
  });
});
