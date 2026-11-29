import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createBackup, restoreBackup } from "./backup.js";
import { PersistentTaskQueue } from "./queue.js";

/**
 * Phase 10 acceptance: persistent task queue (durability, retry with
 * backoff, dead-letter handling, crashed-worker lease expiry, restart
 * recovery) and backup/restore round-trips of the durable state files.
 */
describe("persistent task queue", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "awp-queue-"));
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("processes tasks durably: enqueue → claim → complete", async () => {
    const queue = new PersistentTaskQueue({ logPath: path.join(dir, "q1.jsonl") });
    await queue.load();
    const task = await queue.enqueue("log", { message: "hello" });
    expect(queue.stats().depth).toBe(1);
    const claimed = await queue.claim();
    expect(claimed).toMatchObject({ taskId: task.taskId, status: "in-flight", attempts: 1 });
    expect(await queue.complete(task.taskId)).toBe(true);
    const stats = queue.stats();
    expect(stats.depth).toBe(0);
    expect(stats.completed).toBe(1);
    // The log persisted the transition.
    const log = await fs.readFile(path.join(dir, "q1.jsonl"), "utf8");
    expect(log).toContain('"type":"enqueue"');
    expect(log).toContain('"type":"claim"');
    expect(log).toContain('"type":"complete"');
  });

  it("gates retries behind backoff and dead-letters after max attempts", async () => {
    // Long backoff for the gate check (deterministic, not racy).
    const queue = new PersistentTaskQueue({ logPath: path.join(dir, "q2.jsonl"), backoffMs: 30_000, maxAttempts: 2 });
    await queue.load();
    const task = await queue.enqueue("flaky", {});
    let outcome = await queue.drain(async () => {
      throw new Error("transient failure");
    }, { maxTasks: 1 });
    expect(outcome).toEqual({ processed: 0, failed: 1 });
    let stats = queue.stats();
    expect(stats.depth).toBe(1); // retried, not lost
    // Backoff gate: claiming before the retry deadline returns nothing.
    expect(await queue.claim()).toBeNull();
    // Exhaust the attempts deterministically: a second claimed failure with
    // attempts already at the cap dead-letters (simulated elapsed backoff).
    const shortQueue = new PersistentTaskQueue({ logPath: path.join(dir, "q2-short.jsonl"), backoffMs: 1, maxAttempts: 2 });
    await shortQueue.load();
    const shortTask = await shortQueue.enqueue("flaky", {});
    await shortQueue.claim();
    await shortQueue.fail(shortTask.taskId, "failure one");
    await new Promise((resolve) => setTimeout(resolve, 20));
    outcome = await shortQueue.drain(async () => {
      throw new Error("permanent failure");
    }, { maxTasks: 1 });
    expect(outcome.failed).toBe(1);
    stats = shortQueue.stats();
    expect(stats.depth).toBe(0);
    expect(stats.deadLettered).toBe(1);
    const dead = shortQueue.deadLettered();
    expect(dead[0]!.taskId).toBe(shortTask.taskId);
    expect(dead[0]!.lastError).toContain("permanent failure");
    expect(dead[0]!.attempts).toBe(2);
    void task;
  });

  it("recovers after restart: pending tasks reload; crashed claims expire by lease", async () => {
    const logPath = path.join(dir, "q3.jsonl");
    const first = new PersistentTaskQueue({ logPath, backoffMs: 1 });
    await first.load();
    const pending = await first.enqueue("recover-me", {});
    await first.enqueue("claimed-then-crash", {});
    const crashed = await first.claim(); // claimed but never completed (crashed worker)
    expect(crashed).not.toBeNull();

    // "Restart": a new queue instance over the same log.
    const second = new PersistentTaskQueue({ logPath, backoffMs: 1, claimLeaseMs: 0 });
    const { recovered } = await second.load();
    expect(recovered).toBe(2); // one pending + one orphaned in-flight claim
    const statsBefore = second.stats();
    expect(statsBefore.inFlight).toBe(1); // the crashed claim, lease-expired → claimable again

    const drained: string[] = [];
    const outcome = await second.drain(async (task) => {
      drained.push(task.kind);
    }, { maxTasks: 5 });
    expect(outcome.processed).toBe(2);
    expect(drained.sort()).toEqual(["claimed-then-crash", "recover-me"].sort());
    expect(second.stats().completed).toBe(2);
    expect(pending.status).toBeDefined();
  });

  it("graceful shutdown waits for in-flight processing", async () => {
    const queue = new PersistentTaskQueue({ logPath: path.join(dir, "q4.jsonl") });
    await queue.load();
    await queue.enqueue("slow", {});
    let done = false;
    const run = queue.drain(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      done = true;
    }, { maxTasks: 1 });
    const settled = await queue.settle(5_000);
    expect(settled.inFlightProcessing).toBe(0);
    await run;
    expect(done).toBe(true);
  });
});

describe("backup and restore", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "awp-backup-"));
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("round-trips durable state files with a pre-restore safety copy", async () => {
    const runtime = {
      providerStatePath: path.join(dir, "provider-state.json"),
      paidAuthorizationStorePath: path.join(dir, "paid-authorizations.json"),
      approvalStorePath: path.join(dir, "approvals.json"),
    };
    await fs.writeFile(runtime.providerStatePath!, JSON.stringify({ providers: { groq: { enabled: true } } }));
    await fs.writeFile(runtime.approvalStorePath!, JSON.stringify({ requests: [{ requestId: "r1" }] }));

    // Backup.
    const backup = await createBackup(runtime, { backupDir: path.join(dir, "backups") });
    expect(backup.files).toContain("provider-state.json");
    expect(backup.files).toContain("approvals.json");

    // Mutate state (the disaster).
    await fs.writeFile(runtime.providerStatePath!, JSON.stringify({ providers: {} }));

    // Restore: current (broken) state preserved as a safety copy first.
    const restore = await restoreBackup(backup.backupPath, runtime);
    expect(restore.restored).toContain("provider-state.json");
    expect(restore.safetyCopyDir).not.toBeNull();
    const restored = JSON.parse(await fs.readFile(runtime.providerStatePath!, "utf8"));
    expect(restored.providers.groq.enabled).toBe(true); // round-tripped
    const safety = JSON.parse(await fs.readFile(path.join(restore.safetyCopyDir!, "provider-state.json"), "utf8"));
    expect(safety.providers).toEqual({}); // the broken pre-restore state was preserved
  });

  it("rejects archives from a different plugin or malformed archives", async () => {
    const runtime = {};
    const badPath = path.join(dir, "bad-backup.json");
    await fs.writeFile(badPath, JSON.stringify({ fileVersion: 1, pluginId: "other.plugin", files: {} }));
    await expect(restoreBackup(badPath, runtime)).rejects.toThrow(/different plugin/);
    const badPath2 = path.join(dir, "bad-backup2.json");
    await fs.writeFile(badPath2, JSON.stringify({ nonsense: true }));
    await expect(restoreBackup(badPath2, runtime)).rejects.toThrow(/Invalid backup archive/);
  });
});
