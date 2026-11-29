import { ProviderError, type ProviderErrorCategory } from "./errors.js";

/**
 * Provider health tracking (spec section 6): per-provider circuit breakers,
 * rate-limit cooldowns, and the health snapshot the Provider Hub displays.
 * In-memory by design — health is runtime state, not configuration.
 */

export type CircuitState = "closed" | "open" | "half-open";

export interface HealthSnapshot {
  providerId: string;
  /** High-level state: unknown (never attempted) | healthy | degraded (recent failures) | cooldown | circuit-open */
  state: "unknown" | "healthy" | "degraded" | "cooldown" | "circuit-open";
  circuitState: CircuitState;
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastErrorCategory: ProviderErrorCategory | null;
  /** Epoch ms until which attempts are blocked by a rate-limit cooldown. */
  cooldownUntil: number | null;
}

export interface ProviderHealthTrackerOptions {
  /** Consecutive failures before the circuit opens. Default 5. */
  failureThreshold?: number;
  /** How long an open circuit stays open before a half-open probe. Default 60s. */
  circuitOpenMs?: number;
  /** Cooldown applied on rate-limit errors when no Retry-After is known. Default 30s. */
  rateLimitCooldownMs?: number;
  /** Injected clock (epoch ms) for tests. */
  now?: () => number;
}

interface ProviderHealthState {
  circuitState: CircuitState;
  halfOpenProbeInFlight: boolean;
  consecutiveFailures: number;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastErrorCategory: ProviderErrorCategory | null;
  cooldownUntil: number | null;
  circuitOpenedAt: number | null;
}

export class ProviderHealthTracker {
  private readonly failureThreshold: number;
  private readonly circuitOpenMs: number;
  private readonly rateLimitCooldownMs: number;
  private readonly providers = new Map<string, ProviderHealthState>();

  constructor(options: ProviderHealthTrackerOptions = {}) {
    this.failureThreshold = options.failureThreshold ?? 5;
    this.circuitOpenMs = options.circuitOpenMs ?? 60_000;
    this.rateLimitCooldownMs = options.rateLimitCooldownMs ?? 30_000;
    this.now = options.now ?? Date.now;
  }

  private readonly now: () => number;

  /**
   * Whether an attempt may proceed. Blocked while the circuit is open (except
   * a single half-open probe) and during rate-limit cooldowns.
   */
  canAttempt(providerId: string): { allowed: boolean; reason?: "circuit-open" | "cooldown" } {
    const state = this.providers.get(providerId);
    if (!state) return { allowed: true };
    const now = this.now();
    if (state.cooldownUntil !== null && state.cooldownUntil > now) {
      return { allowed: false, reason: "cooldown" };
    }
    if (state.circuitState === "open") {
      if (state.circuitOpenedAt !== null && now >= state.circuitOpenedAt + this.circuitOpenMs) {
        state.circuitState = "half-open";
        state.halfOpenProbeInFlight = true;
        return { allowed: true };
      }
      return { allowed: false, reason: "circuit-open" };
    }
    if (state.circuitState === "half-open" && state.halfOpenProbeInFlight) {
      return { allowed: false, reason: "circuit-open" }; // a probe is already in flight
    }
    return { allowed: true };
  }

  recordSuccess(providerId: string): void {
    const state = this.stateFor(providerId);
    state.circuitState = "closed";
    state.halfOpenProbeInFlight = false;
    state.consecutiveFailures = 0;
    state.cooldownUntil = null;
    state.circuitOpenedAt = null;
    state.lastSuccessAt = this.now();
  }

  recordFailure(providerId: string, error: ProviderError): void {
    const state = this.stateFor(providerId);
    state.consecutiveFailures += 1;
    state.lastFailureAt = this.now();
    state.lastErrorCategory = error.category;
    state.halfOpenProbeInFlight = false;

    if (error.category === "rate_limit") {
      const cooldown = error.retryAfterMs ?? this.rateLimitCooldownMs;
      state.cooldownUntil = this.now() + Math.min(cooldown, 60_000);
    }
    if (state.consecutiveFailures >= this.failureThreshold || state.circuitState === "half-open") {
      state.circuitState = "open";
      state.circuitOpenedAt = this.now();
    }
  }

  snapshot(providerId: string): HealthSnapshot {
    const state = this.stateFor(providerId);
    const now = this.now();
    const cooldownActive = state.cooldownUntil !== null && state.cooldownUntil > now;
    let stateLabel: HealthSnapshot["state"];
    if (state.circuitState === "open") stateLabel = "circuit-open";
    else if (cooldownActive) stateLabel = "cooldown";
    else if (state.consecutiveFailures > 0) stateLabel = "degraded";
    else if (state.lastSuccessAt !== null) stateLabel = "healthy";
    else stateLabel = "unknown";
    return {
      providerId,
      state: stateLabel,
      circuitState: state.circuitState,
      consecutiveFailures: state.consecutiveFailures,
      lastSuccessAt: state.lastSuccessAt === null ? null : new Date(state.lastSuccessAt).toISOString(),
      lastFailureAt: state.lastFailureAt === null ? null : new Date(state.lastFailureAt).toISOString(),
      lastErrorCategory: state.lastErrorCategory,
      cooldownUntil: state.cooldownUntil,
    };
  }

  private stateFor(providerId: string): ProviderHealthState {
    let state = this.providers.get(providerId);
    if (!state) {
      state = {
        circuitState: "closed",
        halfOpenProbeInFlight: false,
        consecutiveFailures: 0,
        lastSuccessAt: null,
        lastFailureAt: null,
        lastErrorCategory: null,
        cooldownUntil: null,
        circuitOpenedAt: null,
      };
      this.providers.set(providerId, state);
    }
    return state;
  }
}
