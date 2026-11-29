import { describe, expect, it } from "vitest";

import { ProviderError } from "./errors.js";
import { ProviderHealthTracker } from "./health.js";

const T0 = 1_700_000_000_000;

function makeTracker(overrides: { failureThreshold?: number } = {}) {
  let now = T0;
  const tracker = new ProviderHealthTracker({
    failureThreshold: overrides.failureThreshold ?? 3,
    circuitOpenMs: 60_000,
    rateLimitCooldownMs: 30_000,
    now: () => now,
  });
  return {
    tracker,
    advance: (ms: number) => {
      now += ms;
    },
    now: () => now,
  };
}

function failure(category: ProviderError["category"], retryAfterMs?: number): ProviderError {
  return new ProviderError("test failure", {
    providerId: "groq",
    category,
    retryable: category === "rate_limit" || category === "server" || category === "network",
    retryAfterMs,
  });
}

describe("ProviderHealthTracker circuit breaker", () => {
  it("allows attempts for an unknown provider and reports the unknown state", () => {
    const { tracker } = makeTracker();
    expect(tracker.canAttempt("groq")).toEqual({ allowed: true });
    expect(tracker.snapshot("groq").state).toBe("unknown");
  });

  it("reports healthy after success and degraded while below the failure threshold", () => {
    const { tracker } = makeTracker();
    tracker.recordSuccess("groq");
    expect(tracker.snapshot("groq").state).toBe("healthy");
    tracker.recordFailure("groq", failure("server"));
    tracker.recordFailure("groq", failure("server"));
    expect(tracker.snapshot("groq")).toMatchObject({ state: "degraded", consecutiveFailures: 2 });
    expect(tracker.canAttempt("groq").allowed).toBe(true);
  });

  it("opens the circuit after the failure threshold and blocks attempts", () => {
    const { tracker } = makeTracker({ failureThreshold: 3 });
    tracker.recordFailure("groq", failure("server"));
    tracker.recordFailure("groq", failure("server"));
    tracker.recordFailure("groq", failure("network"));
    const snapshot = tracker.snapshot("groq");
    expect(snapshot.circuitState).toBe("open");
    expect(snapshot.state).toBe("circuit-open");
    expect(tracker.canAttempt("groq")).toEqual({ allowed: false, reason: "circuit-open" });
  });

  it("allows a single half-open probe after the open window, then closes on success", () => {
    const { tracker, advance } = makeTracker({ failureThreshold: 3 });
    for (let i = 0; i < 3; i++) tracker.recordFailure("groq", failure("server"));
    expect(tracker.canAttempt("groq").allowed).toBe(false);

    advance(60_001);
    expect(tracker.canAttempt("groq")).toEqual({ allowed: true }); // half-open probe allowed
    expect(tracker.canAttempt("groq")).toEqual({ allowed: false, reason: "circuit-open" }); // only one probe

    tracker.recordSuccess("groq");
    expect(tracker.snapshot("groq").circuitState).toBe("closed");
    expect(tracker.canAttempt("groq").allowed).toBe(true);
  });

  it("re-opens when a half-open probe fails", () => {
    const { tracker, advance } = makeTracker({ failureThreshold: 3 });
    for (let i = 0; i < 3; i++) tracker.recordFailure("groq", failure("server"));
    advance(60_001);
    expect(tracker.canAttempt("groq").allowed).toBe(true); // probe
    tracker.recordFailure("groq", failure("server"));
    expect(tracker.snapshot("groq").circuitState).toBe("open");
    expect(tracker.canAttempt("groq").allowed).toBe(false);
  });

  it("resets consecutive failures after a success", () => {
    const { tracker } = makeTracker({ failureThreshold: 3 });
    tracker.recordFailure("groq", failure("server"));
    tracker.recordFailure("groq", failure("server"));
    tracker.recordSuccess("groq");
    tracker.recordFailure("groq", failure("server"));
    expect(tracker.snapshot("groq").consecutiveFailures).toBe(1);
    expect(tracker.snapshot("groq").circuitState).toBe("closed");
  });
});

describe("ProviderHealthTracker rate-limit cooldown", () => {
  it("blocks during a Retry-After cooldown, then allows again", () => {
    const { tracker, advance, now } = makeTracker();
    tracker.recordFailure("groq", failure("rate_limit", 5_000));
    const snapshot = tracker.snapshot("groq");
    expect(snapshot.state).toBe("cooldown");
    expect(snapshot.cooldownUntil).toBe(now() + 5_000);
    expect(tracker.canAttempt("groq")).toEqual({ allowed: false, reason: "cooldown" });

    advance(5_001);
    expect(tracker.canAttempt("groq")).toEqual({ allowed: true });
  });

  it("uses the default cooldown when no Retry-After is known", () => {
    const { tracker, now } = makeTracker();
    tracker.recordFailure("groq", failure("rate_limit"));
    expect(tracker.snapshot("groq").cooldownUntil).toBe(now() + 30_000);
  });
});

describe("ProviderHealthTracker isolation", () => {
  it("keeps provider states independent (one provider's failures never touch another)", () => {
    const { tracker } = makeTracker({ failureThreshold: 3 });
    for (let i = 0; i < 3; i++) tracker.recordFailure("groq", failure("server"));
    expect(tracker.canAttempt("groq").allowed).toBe(false);
    expect(tracker.canAttempt("gemini")).toEqual({ allowed: true });
    tracker.recordSuccess("gemini");
    expect(tracker.snapshot("gemini").state).toBe("healthy");
    expect(tracker.snapshot("groq").state).toBe("circuit-open");
  });

  it("records last success/failure timestamps and error categories", () => {
    const { tracker } = makeTracker();
    tracker.recordSuccess("groq");
    tracker.recordFailure("groq", failure("auth"));
    const snapshot = tracker.snapshot("groq");
    expect(snapshot.lastSuccessAt).toBeTypeOf("string");
    expect(snapshot.lastFailureAt).toBeTypeOf("string");
    expect(snapshot.lastErrorCategory).toBe("auth");
  });
});
