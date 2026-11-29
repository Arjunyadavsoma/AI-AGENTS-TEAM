import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import type { RoutingDecision, UsageEvent } from "./types.js";

/**
 * Routing-decision journal + usage rollups. Decisions and usage events are
 * metadata only — credential values never appear (registry snapshots are
 * masked before they can reach here by construction).
 *
 * In-memory ring buffer for the UI + append-only JSONL persistence
 * (owner-only permissions) for restart-safe analytics. DB-backed rollups are
 * the Phase 9 analytics surface; Phase 4 keeps the journal file-based.
 */

const RING_LIMIT = 200;

export function defaultRoutingLogPath(): string {
  return path.join(os.homedir(), ".paperclip", "awp", "routing-decisions.jsonl");
}

interface PersistedLine {
  kind: "decision" | "usage";
  at: string;
  payload: RoutingDecision | UsageEvent;
}

export class RoutingDecisionJournal {
  private readonly decisions: RoutingDecision[] = [];
  private readonly usage: UsageEvent[] = [];
  private readonly rollups = new Map<string, { requests: number; inputTokens: number; outputTokens: number }>();
  private readonly logPath: string | null;
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(options: { logPath?: string | null } = {}) {
    this.logPath = options.logPath === undefined ? defaultRoutingLogPath() : options.logPath;
  }

  recordDecision(decision: Omit<RoutingDecision, "id" | "at"> & { id?: string; at?: string }): RoutingDecision {
    const entry: RoutingDecision = {
      id: decision.id ?? randomUUID(),
      at: decision.at ?? new Date().toISOString(),
      strategy: decision.strategy,
      providerId: decision.providerId,
      modelId: decision.modelId,
      credentialId: decision.credentialId,
      poolId: decision.poolId,
      outcome: decision.outcome,
      reason: decision.reason,
      latencyMs: decision.latencyMs,
    };
    this.decisions.push(entry);
    if (this.decisions.length > RING_LIMIT) this.decisions.splice(0, this.decisions.length - RING_LIMIT);
    this.persist({ kind: "decision", at: entry.at, payload: entry });
    return entry;
  }

  recordUsage(event: Omit<UsageEvent, "at"> & { at?: string }): UsageEvent {
    const entry: UsageEvent = { at: event.at ?? new Date().toISOString(), ...event } as UsageEvent;
    this.usage.push(entry);
    if (this.usage.length > RING_LIMIT) this.usage.splice(0, this.usage.length - RING_LIMIT);
    const key = `${entry.providerId}/${entry.modelId}`;
    const rollup = this.rollups.get(key) ?? { requests: 0, inputTokens: 0, outputTokens: 0 };
    rollup.requests += 1;
    rollup.inputTokens += entry.inputTokens;
    rollup.outputTokens += entry.outputTokens;
    this.rollups.set(key, rollup);
    this.persist({ kind: "usage", at: entry.at, payload: entry });
    return entry;
  }

  recentDecisions(limit = 50): RoutingDecision[] {
    return this.decisions.slice(-limit).reverse();
  }

  usageRollups(): Array<{ providerId: string; modelId: string; requests: number; inputTokens: number; outputTokens: number }> {
    return [...this.rollups.entries()].map(([key, value]) => {
      const [providerId, modelId] = key.split("/");
      return { providerId, modelId, ...value };
    });
  }

  /** Masked-by-construction snapshot for the Provider Hub. Contains no credential material. */
  snapshot(): {
    decisions: RoutingDecision[];
    usage: Array<{ providerId: string; modelId: string; requests: number; inputTokens: number; outputTokens: number }>;
  } {
    return { decisions: this.recentDecisions(50), usage: this.usageRollups() };
  }

  private persist(line: PersistedLine): void {
    const logPath = this.logPath;
    if (!logPath) return;
    const record = JSON.stringify(line) + "\n";
    // Serialize appends within the process; append-only, no rewrites.
    this.writeChain = this.writeChain.then(
      async () => {
        try {
          await fs.mkdir(path.dirname(logPath), { recursive: true });
          await fs.appendFile(logPath, record, { mode: 0o600 });
        } catch {
          // Journal persistence must never break routing; the ring buffer keeps serving.
        }
      },
      async () => {
        try {
          await fs.appendFile(logPath, record, { mode: 0o600 });
        } catch {
          /* ignored — see above */
        }
      },
    );
  }
}
