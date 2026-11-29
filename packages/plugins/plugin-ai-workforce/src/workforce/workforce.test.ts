import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ORG_TEMPLATE, blueprintFor, templateSummary } from "./template.js";
import { WorkforceService } from "./service.js";
import { AdmissionDeniedError, ApprovalRequiredError } from "./types.js";

/**
 * Phase 7 acceptance (roadmap Table 19): org-template instantiation on
 * demand, explicit agent profiles, admission gates (per-agent concurrency,
 * per-task budget caps, approval-gated action classes), fan-out within
 * provider/agent caps, and NO duplicate external actions after restart
 * (durable admission ledger — restart-chaos tested with a reconstructed
 * service over the same state file).
 */
const SUPPORT_AGENT = "co-1:coordination:task-coordinator"; // concurrency 2, ceiling 3

describe("org template", () => {
  it("defines six departments and twenty-four roles", () => {
    expect(ORG_TEMPLATE).toHaveLength(6);
    expect(templateSummary()).toEqual({ departments: 6, roles: 24 });
    expect(ORG_TEMPLATE.map((department) => department.roles.length)).toEqual([4, 4, 4, 4, 4, 4]);
  });

  it("blueprints carry explicit tools, concurrency and budget defaults", () => {
    const research = blueprintFor("research", "Primary Researcher");
    expect(research.defaultTools).toContain("research");
    expect(research.defaultConcurrency).toBeGreaterThan(0);
    expect(research.defaultRequestsPerTask).toBeGreaterThan(0);
    const coordination = blueprintFor("coordination", "Task Coordinator");
    expect(coordination.defaultTools).not.toContain("research");
  });
});

describe("workforce service", () => {
  let dir: string;
  let statePath: string;
  let service: WorkforceService;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "awp-workforce-"));
    statePath = path.join(dir, "workforce-state.json");
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  let stateCounter = 0;

  /** Fresh service on its own state file (independent tests), or a shared tag for restart scenarios. */
  async function freshService(sharedTag?: string): Promise<WorkforceService> {
    const tag = sharedTag ?? `fresh-${(stateCounter += 1)}`;
    const instance = new WorkforceService({ statePath: path.join(dir, `${tag}.json`), log: () => undefined });
    await instance.load();
    return instance;
  }

  async function instantiated(): Promise<WorkforceService> {
    const instance = await freshService();
    await instance.instantiate("co-1");
    return instance;
  }

  it("instantiates the org template on demand, per company, with explicit profiles", async () => {
    const instance = await instantiated();
    const profiles = instance.profiles("co-1");
    expect(profiles).toHaveLength(24);
    for (const profile of profiles) {
      expect(profile.responsibilities.length).toBeGreaterThan(0);
      expect(profile.tools.length).toBeGreaterThan(0);
      expect(profile.budget.requestsPerTaskCeiling).toBeGreaterThan(0);
      expect(profile.maxConcurrency).toBeGreaterThan(0);
      expect(profile.memoryAccess.maxTier).toBe("public");
      expect(profile.taskBoundaries.length).toBeGreaterThan(0);
    }
    // Second instantiation is rejected (on demand = once).
    await expect(instance.instantiate("co-1")).rejects.toBeInstanceOf(AdmissionDeniedError);
    // Another company instantiates independently (isolation).
    const second = await freshService();
    await second.instantiate("co-2");
    expect(second.profiles("co-2")).toHaveLength(24);
    expect(second.profiles("co-1")).toHaveLength(0);
  });

  it("admission gates: unknown agent, disallowed tool, approval-gated actions", async () => {
    const instance = await instantiated();
    const task = await instance.createTask("co-1", SUPPORT_AGENT, "coordination task", "plan the sprint");
    await expect(instance.admit("co-1", "unknown-agent", task.taskId, "s1", "generation")).rejects.toBeInstanceOf(AdmissionDeniedError);
    const researchAgent = instance.profiles("co-1").find((profile) => profile.departmentId === "research")!;
    const researchTask = await instance.createTask("co-1", researchAgent.agentId, "research task", "find sources");
    // coordination agents cannot use the research tool.
    await expect(instance.admit("co-1", SUPPORT_AGENT, task.taskId, "s1", "research")).rejects.toThrow(/may not use tool/);
    // Approval-gated action classes are blocked fail-closed until Phase 8.
    await expect(
      instance.admit("co-1", researchAgent.agentId, researchTask.taskId, "s1", "generation", { actionClass: "public-publishing" }),
    ).rejects.toBeInstanceOf(ApprovalRequiredError);
    await expect(
      instance.admit("co-1", researchAgent.agentId, researchTask.taskId, "s1", "generation", { actionClass: "paid-api-usage" }),
    ).rejects.toBeInstanceOf(ApprovalRequiredError);
  });

  it("budget cap enforcement: the ceiling blocks further external actions", async () => {
    const instance = await instantiated();
    const task = await instance.createTask("co-1", SUPPORT_AGENT, "budgeted task", "three requests only");
    const ceiling = instance.profile("co-1", SUPPORT_AGENT)!.budget.requestsPerTaskCeiling;
    for (let index = 0; index < ceiling; index += 1) {
      const admission = await instance.admit("co-1", SUPPORT_AGENT, task.taskId, `step-${index}`, "generation");
      expect(admission.alreadyAdmitted).toBe(false);
    }
    await expect(instance.admit("co-1", SUPPORT_AGENT, task.taskId, "step-over", "generation")).rejects.toThrow(/budget cap enforcement/);
    const updated = instance.tasks("co-1").find((entry) => entry.taskId === task.taskId)!;
    expect(updated.status).toBe("budget-exceeded");
  });

  it("per-agent concurrency cap gates fan-out", async () => {
    const instance = await instantiated();
    const task = await instance.createTask("co-1", SUPPORT_AGENT, "parallel task", "fan out");
    const cap = instance.profile("co-1", SUPPORT_AGENT)!.maxConcurrency;
    // Real flow: admit → begin (execution in flight) → … → end.
    for (let index = 0; index < cap; index += 1) {
      await instance.admit("co-1", SUPPORT_AGENT, task.taskId, `fan-${index}`, "generation");
      instance.begin(SUPPORT_AGENT); // this execution is now in flight
    }
    await expect(instance.admit("co-1", SUPPORT_AGENT, task.taskId, "fan-over", "generation")).rejects.toThrow(/concurrency cap/);
    instance.end(SUPPORT_AGENT); // one execution completes — capacity frees
    const after = await instance.admit("co-1", SUPPORT_AGENT, task.taskId, "fan-after", "generation");
    expect(after.alreadyAdmitted).toBe(false); // fan-out continues within caps
  });

  it("restart-chaos: NO duplicate external actions after restart (durable admission ledger)", async () => {
    const restartTag = `restart-shared-${(stateCounter += 1)}`;
    const first = await freshService(restartTag);
    await first.instantiate("co-1");
    const task = await first.createTask("co-1", SUPPORT_AGENT, "restart task", "survives restarts");
    const admission = await first.admit("co-1", SUPPORT_AGENT, task.taskId, "critical-step", "generation");
    expect(admission.alreadyAdmitted).toBe(false);

    // "Restart": a brand-new service instance over the SAME state file.
    const restarted = await freshService(restartTag);
    expect(restarted.profiles("co-1")).toHaveLength(24); // state recovered
    const replay = await restarted.admit("co-1", SUPPORT_AGENT, task.taskId, "critical-step", "generation");
    expect(replay.alreadyAdmitted).toBe(true); // the duplicate external action is REFUSED
    // A new step still admits normally.
    const next = await restarted.admit("co-1", SUPPORT_AGENT, task.taskId, "next-step", "generation");
    expect(next.alreadyAdmitted).toBe(false);
  });

  it("task lifecycle persists and completes", async () => {
    const tag = `lifecycle-shared-${(stateCounter += 1)}`;
    const instance = await freshService(tag);
    await instance.instantiate("co-1");
    const task = await instance.createTask("co-1", SUPPORT_AGENT, "lifecycle task", "complete me");
    const completed = await instance.completeTask("co-1", task.taskId, "done");
    expect(completed).toMatchObject({ status: "completed", result: "done" });
    const reloaded = await freshService(tag);
    expect(reloaded.tasks("co-1").find((entry) => entry.taskId === task.taskId)?.status).toBe("completed");
  });
});
