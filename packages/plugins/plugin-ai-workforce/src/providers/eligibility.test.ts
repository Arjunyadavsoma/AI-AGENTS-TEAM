import { describe, expect, it } from "vitest";

import {
  cerebrasDefinition,
  geminiDefinition,
  groqDefinition,
  mistralDefinition,
  openrouterDefinition,
} from "./definitions.js";
import {
  PaidExecutionBlockedError,
  assertPaidExecutionAllowed,
  computeRoutingEligibility,
} from "./eligibility.js";
import type { HealthSnapshot } from "./health.js";
import type { ProviderDefinition } from "./types.js";

const healthy: Pick<HealthSnapshot, "state" | "circuitState" | "cooldownUntil"> = {
  state: "healthy",
  circuitState: "closed",
  cooldownUntil: null,
};

const circuitOpen = { state: "circuit-open", circuitState: "open", cooldownUntil: null } as const;
const cooldown = { state: "cooldown", circuitState: "closed", cooldownUntil: Date.now() + 5000 } as const;

const authorized = { authorized: true, record: {} as never } as const;
const revoked = { authorized: false, reason: "revoked", detail: "the authorization record has been revoked" } as const;
const expired = { authorized: false, reason: "expired", detail: "the authorization record has expired" } as const;

function eligibility(
  definition: ProviderDefinition,
  overrides: Partial<Parameters<typeof computeRoutingEligibility>[0]> = {},
) {
  return computeRoutingEligibility({
    definition,
    activationEnabled: true,
    credentialConfigured: true,
    health: healthy,
    paidAuthorization: null,
    modelFreeTierEligible: true,
    request: { explicitProvider: true, explicitModel: true },
    ...overrides,
  });
}

describe("computeRoutingEligibility: free providers", () => {
  it("makes an enabled, credentialed, healthy free provider automatically eligible", () => {
    const decision = eligibility(groqDefinition, { request: { explicitProvider: false } });
    expect(decision.automaticEligibility).toBe(true);
    expect(decision.directEligibility).toBe(true);
    expect(decision.reasons).toEqual([]);
  });

  it("excludes providers without credentials", () => {
    const decision = eligibility(groqDefinition, { credentialConfigured: false });
    expect(decision.automaticEligibility).toBe(false);
    expect(decision.reasons).toContain("no credential configured");
  });

  it("excludes providers with an open circuit or an active cooldown", () => {
    expect(eligibility(groqDefinition, { health: circuitOpen }).automaticEligibility).toBe(false);
    expect(eligibility(groqDefinition, { health: cooldown }).automaticEligibility).toBe(false);
  });

  it("excludes non-free models on free providers (OpenRouter model-level rule)", () => {
    const decision = eligibility(openrouterDefinition, {
      modelFreeTierEligible: false,
      request: { explicitProvider: false, modelId: "some/paid-model" },
    });
    expect(decision.automaticEligibility).toBe(false);
    expect(decision.reasons.join(" ")).toContain("not free-tier eligible");
  });

  it("keeps local providers credentialed without any key (Ollama)", () => {
    const decision = eligibility(groqDefinition, {
      definition: { ...groqDefinition, auth: { type: "none" }, credentialClass: "free-local" },
      credentialConfigured: false,
    });
    expect(decision.credentialed).toBe(true);
    expect(decision.automaticEligibility).toBe(true);
  });
});

describe("computeRoutingEligibility: paid providers (zero-cost enforcement)", () => {
  it("keeps paid providers disabled by default", () => {
    const decision = eligibility(cerebrasDefinition, { activationEnabled: false });
    expect(decision.automaticEligibility).toBe(false);
    expect(decision.directEligibility).toBe(false);
    expect(decision.reasons).toContain("provider is not enabled");
  });

  it("never allows automatic routing to a paid provider — even enabled, credentialed, healthy AND authorized", () => {
    for (const paidAuthorization of [null, authorized]) {
      const decision = eligibility(cerebrasDefinition, { paidAuthorization });
      expect(decision.paid).toBe(true);
      expect(decision.automaticEligibility).toBe(false);
      expect(decision.reasons).toContain(
        "paid provider: excluded from automatic routing by policy (explicit selection + authorization required)",
      );
    }
  });

  it("requires explicit selection even with a valid authorization", () => {
    const decision = eligibility(cerebrasDefinition, {
      paidAuthorization: authorized,
      request: { explicitProvider: false, explicitModel: false },
    });
    expect(decision.paidAuthorized).toBe(true);
    expect(decision.directEligibility).toBe(false);
    expect(decision.reasons).toContain(
      "paid provider requires an explicit provider/model selection — no automatic paid fallback exists",
    );
  });

  it("requires explicit authorization for direct paid selection", () => {
    const decision = eligibility(mistralDefinition, { paidAuthorization: null });
    expect(decision.directEligibility).toBe(false);
  });

  it("blocks immediately after revocation", () => {
    const decision = eligibility(cerebrasDefinition, { paidAuthorization: revoked });
    expect(decision.paidAuthorized).toBe(false);
    expect(decision.directEligibility).toBe(false);
    expect(decision.reasons.join(" ")).toContain("revoked");
  });

  it("blocks on expired authorizations", () => {
    const decision = eligibility(cerebrasDefinition, { paidAuthorization: expired });
    expect(decision.directEligibility).toBe(false);
    expect(decision.reasons.join(" ")).toContain("expired");
  });
});

describe("assertPaidExecutionAllowed (spending guard, fail closed)", () => {
  it("rejects automatic (fallback) selection of a paid provider", () => {
    expect(() =>
      assertPaidExecutionAllowed({ definition: cerebrasDefinition, paidAuthorization: authorized, explicitSelection: false }),
    ).toThrow(PaidExecutionBlockedError);
  });

  it("rejects explicit selection without authorization", () => {
    expect(() =>
      assertPaidExecutionAllowed({ definition: cerebrasDefinition, paidAuthorization: null, explicitSelection: true }),
    ).toThrow(/no authorization record/);
  });

  it("rejects with the deny reason when the authorization is revoked or expired", () => {
    expect(() =>
      assertPaidExecutionAllowed({ definition: cerebrasDefinition, paidAuthorization: revoked, explicitSelection: true }),
    ).toThrow(/revoked/);
    expect(() =>
      assertPaidExecutionAllowed({ definition: cerebrasDefinition, paidAuthorization: expired, explicitSelection: true }),
    ).toThrow(/expired/);
  });

  it("allows explicit selection with a valid authorization, and never constrains free providers", () => {
    expect(() =>
      assertPaidExecutionAllowed({ definition: cerebrasDefinition, paidAuthorization: authorized, explicitSelection: true }),
    ).not.toThrow();
    expect(() =>
      assertPaidExecutionAllowed({ definition: groqDefinition, paidAuthorization: null, explicitSelection: false }),
    ).not.toThrow();
    expect(() =>
      assertPaidExecutionAllowed({ definition: geminiDefinition, paidAuthorization: null, explicitSelection: false }),
    ).not.toThrow();
  });
});
