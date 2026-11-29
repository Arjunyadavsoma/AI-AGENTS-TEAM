import { describe, expect, it } from "vitest";

import { QuotaLedger } from "./ledger.js";
import type { QuotaPoolInfo } from "./types.js";

function pool(poolId: string, limits: QuotaPoolInfo["limits"]): QuotaPoolInfo {
  return { poolId, providerId: "groq", scopeLevel: "organization", credentialIds: [], limits };
}

function ledger(pools: QuotaPoolInfo[], now: () => Date): QuotaLedger {
  const instance = new QuotaLedger({ pools, now });
  instance.bindPoolInfo(pools);
  return instance;
}

const T0 = new Date("2026-11-29T10:00:00Z");

describe("QuotaLedger", () => {
  it("never pre-blocks UNKNOWN limits (runtime-enforced only) but tracks usage", () => {
    const instance = ledger([pool("groq:env", null)], () => T0);
    for (let index = 0; index < 100; index += 1) {
      expect(instance.canAdmit("groq:env", 1_000).allowed).toBe(true);
    }
    for (let index = 0; index < 50; index += 1) instance.record("groq:env", { inputTokens: 10, outputTokens: 5 });
    const snapshot = instance.snapshot("groq:env")[0]!;
    expect(snapshot.limitsKnown).toBe(false);
    expect(snapshot.day.requests).toBe(50);
    expect(snapshot.day.tokens).toBe(750);
  });

  it("enforces published RPM pre-request", () => {
    const instance = ledger(
      [pool("openrouter:default", { requestsPerMinute: 20, requestsPerDay: 50, appliesTo: "free-tier-models", note: "", sourceUrl: "" })],
      () => T0,
    );
    for (let index = 0; index < 20; index += 1) {
      expect(instance.canAdmit("openrouter:default", 0).allowed).toBe(true);
      instance.record("openrouter:default", { inputTokens: 1, outputTokens: 1 });
    }
    const blocked = instance.canAdmit("openrouter:default", 0);
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toContain("RPM limit reached (20/min)");
  });

  it("enforces published daily request limits pre-request", () => {
    const instance = ledger(
      [pool("openrouter:daily", { requestsPerDay: 2, appliesTo: "free-tier-models", note: "", sourceUrl: "" })],
      () => T0,
    );
    instance.record("openrouter:daily", { inputTokens: 1, outputTokens: 1 });
    instance.record("openrouter:daily", { inputTokens: 1, outputTokens: 1 });
    const blocked = instance.canAdmit("openrouter:daily", 0);
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toContain("daily request limit reached (2/day)");
  });

  it("enforces token limits pre-request (estimated tokens counted before dispatch)", () => {
    const instance = ledger(
      [pool("samba:tokens", { tokensPerMinute: 100, appliesTo: "free-tier-models", note: "", sourceUrl: "" })],
      () => T0,
    );
    expect(instance.canAdmit("samba:tokens", 60).allowed).toBe(true);
    instance.record("samba:tokens", { inputTokens: 50, outputTokens: 10 }); // 60 spent
    expect(instance.canAdmit("samba:tokens", 41).allowed).toBe(false); // 60 + 41 > 100
    expect(instance.canAdmit("samba:tokens", 40).allowed).toBe(true);
  });

  it("rotates minute and day windows, clearing counters and exhaustion marks", () => {
    let now = T0;
    const instance = ledger(
      [pool("openrouter:rot", { requestsPerMinute: 1, requestsPerDay: 50, appliesTo: "free-tier-models", note: "", sourceUrl: "" })],
      () => now,
    );
    instance.record("openrouter:rot", { inputTokens: 1, outputTokens: 1 });
    expect(instance.canAdmit("openrouter:rot", 0).allowed).toBe(false);
    now = new Date("2026-11-29T10:01:00Z"); // next minute, same day
    expect(instance.canAdmit("openrouter:rot", 0).allowed).toBe(true);
    expect(instance.dayRequests("openrouter:rot")).toBe(1); // day counter persists
  });

  it("marks the minute exhausted on runtime 429 and recovers on rotation", () => {
    let now = T0;
    const instance = ledger([pool("groq:env", null)], () => now);
    instance.onRateLimited("groq:env");
    const blocked = instance.canAdmit("groq:env", 0);
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toContain("exhausted for the current minute");
    now = new Date("2026-11-29T10:01:00Z");
    expect(instance.canAdmit("groq:env", 0).allowed).toBe(true);
  });

  it("conservatively marks the whole day for RPD-only pools on runtime 429", () => {
    let now = T0;
    const instance = ledger(
      [pool("rpd-only", { requestsPerDay: 50, appliesTo: "free-tier-models", note: "", sourceUrl: "" })],
      () => now,
    );
    instance.onRateLimited("rpd-only"); // 429 with no known RPM → day is spent
    expect(instance.canAdmit("rpd-only", 0).allowed).toBe(false);
    // Into the next MINUTE the block still holds — the day mark is what persists.
    now = new Date("2026-11-29T11:00:00Z");
    const blocked = instance.canAdmit("rpd-only", 0);
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toContain("exhausted for the current day");
    // Only the next DAY recovers.
    now = new Date("2026-11-30T10:00:00Z");
    expect(instance.canAdmit("rpd-only", 0).allowed).toBe(true);
  });

  it("exposes remaining-quota ratios for the most-quota strategy", () => {
    const instance = ledger(
      [pool("openrouter:ratio", { requestsPerDay: 10, appliesTo: "free-tier-models", note: "", sourceUrl: "" })],
      () => T0,
    );
    expect(instance.remainingRatio("openrouter:ratio")).toBe(1);
    instance.record("openrouter:ratio", { inputTokens: 1, outputTokens: 1 });
    expect(instance.remainingRatio("openrouter:ratio")).toBeCloseTo(0.9, 5);
    instance.onRateLimited("openrouter:ratio");
    expect(instance.remainingRatio("openrouter:ratio")).toBe(0);
  });

  it("snapshots pools with metadata and no credential material", () => {
    const info: QuotaPoolInfo = {
      poolId: "openrouter:meta",
      providerId: "openrouter",
      scopeLevel: "account",
      credentialIds: ["openrouter:a", "openrouter:b"],
      limits: { requestsPerMinute: 20, appliesTo: "free-tier-models", note: "n", sourceUrl: "u" },
    };
    const instance = ledger([info], () => T0);
    const snapshot = instance.snapshot("openrouter:meta")[0]!;
    expect(snapshot.providerId).toBe("openrouter");
    expect(snapshot.scopeLevel).toBe("account");
    expect(snapshot.credentialIds).toEqual(["openrouter:a", "openrouter:b"]);
    expect(snapshot.limitsKnown).toBe(true);
    expect(JSON.stringify(snapshot)).not.toContain("secret");
  });
});
