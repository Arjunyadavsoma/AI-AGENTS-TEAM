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
import { DevWorkflowService } from "../workflow/dev-workflow.js";
import { PersistentTaskQueue } from "../reliability/queue.js";

/**
 * Phase 12 security audit regressions (Part 8): company isolation on the NEW
 * native surfaces (dev workflow records, workforce-delegated tasks), tool
 * input validation behavior, and queue double-claim safety under concurrent
 * drains (single-flight claim per task; no duplicate execution).
 */
const ENV = { GROQ_API_KEY: "gsk_sec12_probe_1111" };

async function makeHub(): Promise<ProviderHubService> {
  const mock = mockFetch(async () =>
    jsonResponse(200, { choices: [{ message: { content: "ok:groq" } }], usage: { prompt_tokens: 2, completion_tokens: 2 } }),
  );
  const config = loadPlatformConfig({ env: { ...ENV, AWP_PROVIDER_GROQ_ENABLED: "true" }, file: {} });
  return new ProviderHubService({
    config,
    fetchImpl: mock.fetchImpl,
    activationStore: new MemoryActivationStore(),
    authorizer: new PaidAuthorizer(new MemoryAuthorizationStore(), { signingSecret: "sec12-secret" }),
    env: ENV,
    routingLogPath: null,
  });
}

describe("Phase 12 security regressions", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "awp-sec12-"));
  });
  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("dev workflow records are company-isolated (list/get scoped by companyId)", async () => {
    const hub = await makeHub();
    const workforce = new WorkforceService({ statePath: path.join(dir, `wf-${Math.random().toString(36).slice(2)}.json`), log: () => undefined });
    await workforce.load();
    await workforce.instantiate("co-a");
    const dev = new DevWorkflowService({ hubService: hub, workforceService: workforce, statePath: null });
    await dev.load();
    const record = await dev.createDevTask("co-a", "agent:host-1", "Isolated task", "company A only");
    // Company B (never instantiated, never authorized) sees nothing.
    expect(dev.list("co-b")).toEqual([]);
    expect(dev.get("co-b", record.workflowId)).toBeUndefined();
    expect(dev.list("co-a").length).toBe(1);
    // Workforce task state for company A is not reachable through company B's calls.
    expect(workforce.tasks("co-b")).toEqual([]);
  });

  it("tool-path input validation fails closed on malformed delegation inputs", async () => {
    const hub = await makeHub();
    const workforce = new WorkforceService({ statePath: path.join(dir, `wf-${Math.random().toString(36).slice(2)}.json`), log: () => undefined });
    await workforce.load();
    await workforce.instantiate("co-a");
    // The tool path delegates with a profile id derived from routing — a
    // malformed agent id (never a real profile) is refused by the workforce.
    await expect(workforce.createTask("co-a", "co-a:nonexistent:profile", "x", "y")).rejects.toThrow(/unknown agent/);
    // Company mismatch is refused even with a REAL profile id.
    const realAgentId = workforce.profiles("co-a")[0]!.agentId;
    await expect(workforce.createTask("co-b", realAgentId, "x", "y")).rejects.toThrow(/unknown agent/);
    void hub;
  });

  it("queue double-claim safety: concurrent drains never execute one task twice", async () => {
    const queue = new PersistentTaskQueue({ logPath: path.join(dir, "sec-queue.jsonl"), backoffMs: 1 });
    await queue.load();
    for (let index = 0; index < 5; index += 1) {
      await queue.enqueue("dup-check", { index });
    }
    const executed: string[] = [];
    // Two overlapping drains over the same queue.
    await Promise.all([
      queue.drain(async (task) => {
        executed.push(task.taskId);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }, { maxTasks: 5 }),
      queue.drain(async (task) => {
        executed.push(task.taskId);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }, { maxTasks: 5 }),
    ]);
    expect(new Set(executed).size).toBe(executed.length); // no duplicates
    expect(executed.length).toBe(5);
    expect(queue.stats().completed).toBe(5);
    expect(queue.stats().deadLettered).toBe(0);
  });
});
