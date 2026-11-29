import type { QuotaLimits, QuotaPoolInfo, UsageEvent } from "./types.js";

/**
 * Quota ledger (Phase 4): pre-request enforcement against PUBLISHED limits
 * plus runtime-exhaustion marks from real 429s.
 *
 * Counters live at POOL level — that is the anti-bypass rule: every
 * credential in a pool spends from the same counters. Unknown limits (most
 * providers do not publish free-tier-specific numbers) are never guessed:
 * the ledger tracks them but does not pre-block; the runtime 429 path marks
 * the window exhausted instead.
 */

export interface QuotaLedgerOptions {
  pools: QuotaPoolInfo[];
  now?: () => Date;
}

interface PoolState {
  poolId: string;
  limits: QuotaLimits | null;
  minuteKey: string;
  minuteRequests: number;
  minuteTokens: number;
  dayKey: string;
  dayRequests: number;
  dayTokens: number;
  /** Window keys marked exhausted by runtime 429s (cleared on rotation). */
  exhaustedMinuteKeys: Set<string>;
  exhaustedDayKeys: Set<string>;
}

export interface PoolQuotaSnapshot {
  poolId: string;
  providerId: string;
  scopeLevel: QuotaPoolInfo["scopeLevel"];
  limitsKnown: boolean;
  limits: QuotaLimits | null;
  minute: { windowKey: string; requests: number; tokens: number; exhausted: boolean };
  day: { windowKey: string; requests: number; tokens: number; exhausted: boolean };
  credentialIds: string[];
}

function minuteKeyOf(date: Date): string {
  return `${date.toISOString().slice(0, 16)}`; // 2026-11-29T05:48
}

function dayKeyOf(date: Date): string {
  return `${date.toISOString().slice(0, 10)}`; // 2026-11-29
}

export class QuotaLedger {
  private readonly states = new Map<string, PoolState>();
  private readonly nowFn: () => Date;

  constructor(options: QuotaLedgerOptions) {
    this.nowFn = options.now ?? (() => new Date());
    for (const pool of options.pools) {
      this.states.set(pool.poolId, {
        poolId: pool.poolId,
        limits: pool.limits,
        minuteKey: minuteKeyOf(this.nowFn()),
        minuteRequests: 0,
        minuteTokens: 0,
        dayKey: dayKeyOf(this.nowFn()),
        dayRequests: 0,
        dayTokens: 0,
        exhaustedMinuteKeys: new Set(),
        exhaustedDayKeys: new Set(),
      });
    }
  }

  private state(poolId: string): PoolState {
    const state = this.states.get(poolId);
    if (!state) throw new Error(`Unknown quota pool "${poolId}"`);
    return state;
  }

  /** Rotate windows lazily on access; rotation clears counters AND exhaustion marks. */
  private rotate(state: PoolState, now: Date): void {
    const minute = minuteKeyOf(now);
    const day = dayKeyOf(now);
    if (state.minuteKey !== minute) {
      state.minuteKey = minute;
      state.minuteRequests = 0;
      state.minuteTokens = 0;
    }
    if (state.dayKey !== day) {
      state.dayKey = day;
      state.dayRequests = 0;
      state.dayTokens = 0;
    }
  }

  /**
   * Pre-request admission check. UNKNOWN limits (limits === null) never block
   * here — they are runtime-enforced (429 → onRateLimited → exhaustion mark).
   */
  canAdmit(poolId: string, estimatedTokens: number): { allowed: boolean; reason?: string } {
    const state = this.state(poolId);
    const now = this.nowFn();
    this.rotate(state, now);
    if (state.exhaustedMinuteKeys.has(state.minuteKey)) {
      return { allowed: false, reason: "quota pool exhausted for the current minute (runtime 429)" };
    }
    if (state.exhaustedDayKeys.has(state.dayKey)) {
      return { allowed: false, reason: "quota pool exhausted for the current day (runtime 429)" };
    }
    const limits = state.limits;
    if (!limits) return { allowed: true };
    if (limits.requestsPerMinute !== undefined && state.minuteRequests >= limits.requestsPerMinute) {
      return { allowed: false, reason: `pool RPM limit reached (${limits.requestsPerMinute}/min)` };
    }
    if (limits.requestsPerDay !== undefined && state.dayRequests >= limits.requestsPerDay) {
      return { allowed: false, reason: `pool daily request limit reached (${limits.requestsPerDay}/day)` };
    }
    if (limits.tokensPerMinute !== undefined && state.minuteTokens + estimatedTokens > limits.tokensPerMinute) {
      return { allowed: false, reason: `pool tokens-per-minute limit would be exceeded (${limits.tokensPerMinute}/min)` };
    }
    if (limits.tokensPerDay !== undefined && state.dayTokens + estimatedTokens > limits.tokensPerDay) {
      return { allowed: false, reason: `pool tokens-per-day limit would be exceeded (${limits.tokensPerDay}/day)` };
    }
    return { allowed: true };
  }

  /** Records one completed request's usage into the pool counters. */
  record(poolId: string, usage: { inputTokens: number; outputTokens: number }): void {
    const state = this.state(poolId);
    this.rotate(state, this.nowFn());
    state.minuteRequests += 1;
    state.dayRequests += 1;
    state.minuteTokens += usage.inputTokens + usage.outputTokens;
    state.dayTokens += usage.inputTokens + usage.outputTokens;
  }

  /**
   * Runtime rate-limit signal: the pool hit an unpublished or published limit.
   * Marks the current minute exhausted; if the pool's published limits are
   * day-scoped only (RPM unknown), the day is marked too — conservative,
   * because a 429 on an RPD-only pool means the day is spent.
   */
  onRateLimited(poolId: string): void {
    const state = this.state(poolId);
    const now = this.nowFn();
    this.rotate(state, now);
    state.exhaustedMinuteKeys.add(state.minuteKey);
    if (state.limits && state.limits.requestsPerMinute === undefined) {
      state.exhaustedDayKeys.add(state.dayKey);
    }
    // Bound the exhaustion sets so long-running processes do not grow them.
    if (state.exhaustedMinuteKeys.size > 8) {
      const keys = [...state.exhaustedMinuteKeys].sort();
      state.exhaustedMinuteKeys = new Set(keys.slice(-4));
    }
    if (state.exhaustedDayKeys.size > 8) {
      const keys = [...state.exhaustedDayKeys].sort();
      state.exhaustedDayKeys = new Set(keys.slice(-4));
    }
  }

  /** Remaining-quota ratio in [0,1]; 1 when unknown (runtime-enforced) — used by the "most-quota" strategy. */
  remainingRatio(poolId: string): number {
    const state = this.state(poolId);
    this.rotate(state, this.nowFn());
    if (state.exhaustedMinuteKeys.has(state.minuteKey) || state.exhaustedDayKeys.has(state.dayKey)) return 0;
    const limits = state.limits;
    if (!limits) return 1;
    let ratio = 1;
    if (limits.requestsPerMinute !== undefined) {
      ratio = Math.min(ratio, Math.max(0, 1 - state.minuteRequests / limits.requestsPerMinute));
    }
    if (limits.requestsPerDay !== undefined) {
      ratio = Math.min(ratio, Math.max(0, 1 - state.dayRequests / limits.requestsPerDay));
    }
    if (limits.tokensPerDay !== undefined && state.dayTokens > 0) {
      ratio = Math.min(ratio, Math.max(0, 1 - state.dayTokens / limits.tokensPerDay));
    }
    return ratio;
  }

  /** Requests recorded today for a pool (the "least-used" strategy's key). */
  dayRequests(poolId: string): number {
    const state = this.state(poolId);
    this.rotate(state, this.nowFn());
    return state.dayRequests;
  }

  /** Masked-by-construction snapshot for the Provider Hub (no secret material). */
  snapshot(poolId?: string): PoolQuotaSnapshot[] {
    const pools = poolId ? [this.state(poolId)] : [...this.states.values()];
    return pools.map((state) => {
      this.rotate(state, this.nowFn());
      return {
        poolId: state.poolId,
        providerId: this.providerIdOf(state),
        scopeLevel: this.scopeLevelOf(state),
        limitsKnown: state.limits !== null,
        limits: state.limits,
        minute: {
          windowKey: state.minuteKey,
          requests: state.minuteRequests,
          tokens: state.minuteTokens,
          exhausted: state.exhaustedMinuteKeys.has(state.minuteKey),
        },
        day: {
          windowKey: state.dayKey,
          requests: state.dayRequests,
          tokens: state.dayTokens,
          exhausted: state.exhaustedDayKeys.has(state.dayKey),
        },
        credentialIds: this.credentialIdsOf(state),
      };
    });
  }

  // The ledger is constructed from QuotaPoolInfo records; keep their
  // provider/scope/credential metadata for snapshots.
  private readonly poolInfo = new Map<string, QuotaPoolInfo>();

  /** Re-binds pool metadata (called by the owning service when pools rebuild). */
  bindPoolInfo(pools: QuotaPoolInfo[]): void {
    for (const pool of pools) this.poolInfo.set(pool.poolId, pool);
  }

  private providerIdOf(state: PoolState): string {
    return this.poolInfo.get(state.poolId)?.providerId ?? "unknown";
  }

  private scopeLevelOf(state: PoolState): QuotaPoolInfo["scopeLevel"] {
    return this.poolInfo.get(state.poolId)?.scopeLevel ?? "account";
  }

  private credentialIdsOf(state: PoolState): string[] {
    return this.poolInfo.get(state.poolId)?.credentialIds ?? [];
  }
}

export type { UsageEvent };
