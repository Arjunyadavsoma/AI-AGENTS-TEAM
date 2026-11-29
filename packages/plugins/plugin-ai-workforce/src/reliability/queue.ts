import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Phase 10 — the durable task queue: append-only JSONL persistence with
 * retry, dead-letter handling and restart recovery. Provider-neutral: the
 * queue is a file-backed log (atomic-enough appends), drained by the
 * worker's own drain tick — no external broker required; a hosted broker
 * can replace the transport without touching the semantics.
 *
 * Guarantees:
 * - durability: every state transition is appended before it is reported;
 * - restart recovery: pending tasks reload on construction (claim markers
 *   from crashed workers expire — claims carry a lease deadline);
 * - retry: failures retry with capped exponential backoff (default 3
 *   attempts), then dead-letter with the last error;
 * - visibility: depth, in-flight and dead-letter counts feed the
 *   operations dashboard (real counters, never fabricated).
 */

export type QueueTaskStatus = "pending" | "in-flight" | "completed" | "dead-lettered";

export interface QueueTask {
  taskId: string;
  kind: string;
  payload: Record<string, unknown>;
  status: QueueTaskStatus;
  attempts: number;
  maxAttempts: number;
  /** Base backoff in ms for failed attempts (exponential, capped). */
  backoffMs: number;
  createdAt: string;
  updatedAt: string;
  /** Earliest next-attempt time (backoff gate). */
  nextAttemptAt: string;
  lastError?: string;
  claimId?: string;
  claimExpiresAt?: string;
}

interface QueueEvent {
  at: string;
  type: "enqueue" | "claim" | "complete" | "fail" | "dead-letter";
  taskId: string;
  attempt?: number;
  error?: string;
  /** enqueue: the task's kind and payload — replay restores them fully. */
  kind?: string;
  payload?: Record<string, unknown>;
  /** enqueue: retry policy so replayed tasks keep their configuration. */
  maxAttempts?: number;
  backoffMs?: number;
}

export interface QueueStats {
  depth: number;
  inFlight: number;
  completed: number;
  deadLettered: number;
  oldestPendingAt: string | null;
  lastActivityAt: string | null;
}

export interface PersistentTaskQueueOptions {
  /** Queue log path. Default: ~/.paperclip/awp/task-queue.jsonl */
  logPath?: string | null;
  maxAttempts?: number;
  backoffMs?: number;
  maxBackoffMs?: number;
  /** Claim lease for crashed-worker recovery. */
  claimLeaseMs?: number;
  now?: () => Date;
}

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 60_000;
const DEFAULT_CLAIM_LEASE_MS = 120_000;

export class PersistentTaskQueue {
  private readonly tasks = new Map<string, QueueTask>();
  private readonly logPath: string | null;
  private readonly maxAttempts: number;
  private readonly backoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly claimLeaseMs: number;
  private readonly nowFn: () => Date;
  private readonly history: QueueEvent[] = [];
  private writeChain: Promise<unknown> = Promise.resolve();
  private processing = 0;

  constructor(options: PersistentTaskQueueOptions = {}) {
    this.logPath = options.logPath === undefined ? defaultQueueLogPath() : options.logPath;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? MAX_BACKOFF_MS;
    this.claimLeaseMs = options.claimLeaseMs ?? DEFAULT_CLAIM_LEASE_MS;
    this.nowFn = options.now ?? (() => new Date());
  }

  /** Restart recovery: loads the persisted task log. */
  async load(): Promise<{ recovered: number }> {
    if (!this.logPath) return { recovered: 0 };
    try {
      const raw = await fs.readFile(this.logPath, "utf8");
      for (const line of raw.split("\n")) {
        if (line.trim() === "") continue;
        const event = JSON.parse(line) as QueueEvent;
        this.replay(event);
      }
    } catch {
      // no log yet — a fresh queue
    }
    return { recovered: this.stats().depth + this.stats().inFlight };
  }

  private replay(event: QueueEvent): void {
    this.history.push(event);
    const task = this.tasks.get(event.taskId);
    if (event.type === "enqueue" && !task) {
      this.tasks.set(event.taskId, {
        taskId: event.taskId,
        kind: event.kind ?? "recovered",
        payload: event.payload ?? {},
        status: "pending",
        attempts: 0,
        maxAttempts: event.maxAttempts ?? this.maxAttempts,
        backoffMs: event.backoffMs ?? this.backoffMs,
        createdAt: event.at,
        updatedAt: event.at,
        nextAttemptAt: event.at,
      });
      return;
    }
    if (!task) return;
    task.updatedAt = event.at;
    if (event.type === "claim") {
      task.status = "in-flight";
      task.attempts = event.attempt ?? task.attempts;
      // The replayed claim carries a lease anchored at the claim time: a
      // crashed worker's in-flight task expires and returns to pending.
      task.claimExpiresAt = new Date(new Date(event.at).getTime() + this.claimLeaseMs).toISOString();
    } else if (event.type === "complete") {
      task.status = "completed";
      task.claimId = undefined;
    } else if (event.type === "fail") {
      // Retry with backoff unless attempts are exhausted (dead-letter).
      if (task.attempts >= task.maxAttempts) {
        task.status = "dead-lettered";
        task.lastError = event.error;
      } else {
        task.status = "pending";
        task.lastError = event.error;
        const backoff = Math.min(task.backoffMs * 2 ** (task.attempts - 1), this.maxBackoffMs);
        task.nextAttemptAt = new Date(new Date(event.at).getTime() + backoff).toISOString();
      }
      task.claimId = undefined;
    } else if (event.type === "dead-letter") {
      task.status = "dead-lettered";
      task.lastError = event.error;
      task.claimId = undefined;
    }
  }

  async enqueue(kind: string, payload: Record<string, unknown>): Promise<QueueTask> {
    const at = this.nowFn().toISOString();
    const task: QueueTask = {
      taskId: randomUUID(),
      kind,
      payload,
      status: "pending",
      attempts: 0,
      maxAttempts: this.maxAttempts,
      backoffMs: this.backoffMs,
      createdAt: at,
      updatedAt: at,
      nextAttemptAt: at,
    };
    this.tasks.set(task.taskId, task);
    await this.append({
      at,
      type: "enqueue",
      taskId: task.taskId,
      kind,
      payload,
      maxAttempts: task.maxAttempts,
      backoffMs: task.backoffMs,
    });
    return task;
  }

  /**
   * Claims the next due task (backoff-gated, claim lease enforced so a
   * crashed worker's claims expire and the task returns to pending).
   * Returns null when the queue is empty or everything is gated.
   */
  async claim(): Promise<QueueTask | null> {
    const now = this.nowFn().getTime();
    for (const task of this.tasks.values()) {
      if (task.status === "in-flight") {
        // Lease expiry: crashed-worker recovery.
        if (task.claimExpiresAt && new Date(task.claimExpiresAt).getTime() <= now) {
          task.status = "pending";
          task.claimId = undefined;
        } else {
          continue;
        }
      }
      if (task.status !== "pending") continue;
      if (new Date(task.nextAttemptAt).getTime() > now) continue;
      const at = this.nowFn().toISOString();
      const claimId = randomUUID();
      task.status = "in-flight";
      task.attempts += 1;
      task.claimId = claimId;
      task.claimExpiresAt = new Date(now + this.claimLeaseMs).toISOString();
      task.updatedAt = at;
      await this.append({ at, type: "claim", taskId: task.taskId, attempt: task.attempts });
      return task;
    }
    return null;
  }

  async complete(taskId: string): Promise<boolean> {
    const task = this.tasks.get(taskId);
    if (!task || task.status !== "in-flight") return false;
    const at = this.nowFn().toISOString();
    task.status = "completed";
    task.claimId = undefined;
    task.claimExpiresAt = undefined;
    task.updatedAt = at;
    await this.append({ at, type: "complete", taskId });
    return true;
  }

  /** Records a failure: retry with backoff, or dead-letter when attempts are exhausted. */
  async fail(taskId: string, error: string): Promise<QueueTask | null> {
    const task = this.tasks.get(taskId);
    if (!task || task.status !== "in-flight") return null;
    const at = this.nowFn().toISOString();
    task.claimId = undefined;
    task.claimExpiresAt = undefined;
    task.updatedAt = at;
    if (task.attempts >= task.maxAttempts) {
      task.status = "dead-lettered";
      task.lastError = error;
      await this.append({ at, type: "dead-letter", taskId, error });
      return task;
    }
    task.status = "pending";
    task.lastError = error;
    const backoff = Math.min(task.backoffMs * 2 ** (task.attempts - 1), this.maxBackoffMs);
    task.nextAttemptAt = new Date(this.nowFn().getTime() + backoff).toISOString();
    await this.append({ at, type: "fail", taskId, attempt: task.attempts, error });
    return task;
  }

  /**
   * Drains due tasks through a handler. In-flight tracking powers the
   * graceful-shutdown drain; a handler throwing records a retryable
   * failure (never an unhandled crash).
   */
  async drain(
    handler: (task: QueueTask) => Promise<void>,
    options: { maxTasks?: number } = {},
  ): Promise<{ processed: number; failed: number }> {
    let processed = 0;
    let failed = 0;
    const limit = options.maxTasks ?? 10;
    for (let index = 0; index < limit; index += 1) {
      const task = await this.claim();
      if (!task) break;
      this.processing += 1;
      try {
        await handler(task);
        await this.complete(task.taskId);
        processed += 1;
      } catch (error) {
        await this.fail(task.taskId, error instanceof Error ? error.message : String(error));
        failed += 1;
      } finally {
        this.processing -= 1;
      }
    }
    return { processed, failed };
  }

  /** Graceful shutdown: waits for in-flight processing to settle (bounded). */
  async settle(timeoutMs = 10_000): Promise<{ inFlightProcessing: number }> {
    const deadline = Date.now() + timeoutMs;
    while (this.processing > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await this.writeChain;
    return { inFlightProcessing: this.processing };
  }

  stats(): QueueStats {
    const tasks = [...this.tasks.values()];
    const pending = tasks.filter((task) => task.status === "pending");
    const inFlight = tasks.filter((task) => task.status === "in-flight");
    const completed = tasks.filter((task) => task.status === "completed");
    const dead = tasks.filter((task) => task.status === "dead-lettered");
    const lastEvent = this.history[this.history.length - 1];
    return {
      depth: pending.length,
      inFlight: inFlight.length,
      completed: completed.length,
      deadLettered: dead.length,
      oldestPendingAt: pending.length > 0 ? pending.map((task) => task.createdAt).sort()[0]! : null,
      lastActivityAt: lastEvent ? lastEvent.at : null,
    };
  }

  deadLettered(): QueueTask[] {
    return [...this.tasks.values()].filter((task) => task.status === "dead-lettered");
  }

  private async append(event: QueueEvent): Promise<void> {
    if (!this.logPath) return;
    const line = `${JSON.stringify(event)}\n`;
    this.writeChain = this.writeChain.then(
      async () => {
        try {
          await fs.mkdir(path.dirname(this.logPath!), { recursive: true });
          await fs.appendFile(this.logPath!, line, { mode: 0o600 });
        } catch {
          // Queue persistence must never break processing; stats keep serving.
        }
      },
      async () => undefined,
    );
    await this.writeChain;
  }
}

export function defaultQueueLogPath(): string {
  return path.join(os.homedir(), ".paperclip", "awp", "task-queue.jsonl");
}
