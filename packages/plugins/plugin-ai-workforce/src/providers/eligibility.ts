import type { AuthorizationDecision } from "../paid-authorization/types.js";
import type { HealthSnapshot } from "./health.js";
import type { ProviderDefinition } from "./types.js";

/**
 * Routing eligibility (spec section 2): six deliberately separate concepts —
 *
 *   provider availability  (adapter implemented + activation enabled)
 *   credential validity    (a credential is configured)
 *   free-tier eligibility  (verified free / free-local, model-level)
 *   paid capability        (credentialClass === "paid")
 *   human authorization    (a valid paid-authorization record)
 *   automatic routing eligibility (composed: free-tier only, never paid)
 *
 * The single-boolean problem Phase 2 could not express is resolved here: a
 * paid provider can be available, credentialed, healthy AND explicitly
 * authorized, and STILL be excluded from automatic routing — paid execution
 * requires an explicit user/agent selection plus the authorization guard.
 */

export interface RoutingEligibilityInput {
  definition: ProviderDefinition;
  /** Activation: config providers.<id>.enabled OR the runtime activation state store. */
  activationEnabled: boolean;
  /** A credential is configured for the provider. */
  credentialConfigured: boolean;
  /** Current health snapshot (from ProviderHealthTracker). */
  health: Pick<HealthSnapshot, "state" | "circuitState" | "cooldownUntil">;
  /** Paid authorization decision (null = never checked / not applicable). */
  paidAuthorization: AuthorizationDecision | null;
  /** Model-level free-tier eligibility for the request's model (from the registry). */
  modelFreeTierEligible: boolean;
  request: {
    /** The request explicitly names this provider. */
    explicitProvider?: boolean;
    /** The request explicitly names the model (as opposed to automatic model choice). */
    explicitModel?: boolean;
    modelId?: string;
  };
}

export interface RoutingEligibility {
  /** Provider availability: adapter exists and activation is enabled. */
  available: boolean;
  /** A credential is configured. */
  credentialed: boolean;
  /** The provider's models are verified free/free-local for this request's model. */
  freeTierEligible: boolean;
  /** The provider is a paid-class provider. */
  paid: boolean;
  /** A valid human authorization exists for paid use. */
  paidAuthorized: boolean;
  /** May this provider be selected AUTOMATICALLY (fallback, routing)? Free-tier only, never paid. */
  automaticEligibility: boolean;
  /** May this provider serve an EXPLICIT request? Free-tier, or paid + authorized + explicit. */
  directEligibility: boolean;
  /** Every failed condition, human-readable (the Provider Hub shows these). */
  reasons: string[];
}

export function computeRoutingEligibility(input: RoutingEligibilityInput): RoutingEligibility {
  const { definition, request } = input;
  const reasons: string[] = [];

  const available = input.activationEnabled;
  if (!available) reasons.push("provider is not enabled");

  const credentialed = input.credentialConfigured || definition.auth.type === "none";
  if (!credentialed) reasons.push("no credential configured");

  const healthy = input.health.circuitState !== "open" && input.health.state !== "cooldown";
  if (!healthy) reasons.push(`provider is unhealthy (${input.health.state})`);

  const paid = definition.credentialClass === "paid";
  const paidAuthorized = paid && input.paidAuthorization?.authorized === true;
  const deniedAuthorization = input.paidAuthorization && input.paidAuthorization.authorized === false
    ? input.paidAuthorization
    : null;
  if (paid && deniedAuthorization) {
    reasons.push(`paid authorization missing or invalid (${deniedAuthorization.reason})`);
  }

  const freeTierEligible = !paid && input.modelFreeTierEligible;
  if (!paid && !input.modelFreeTierEligible) {
    reasons.push(
      request.modelId
        ? `model "${request.modelId}" is not free-tier eligible (verified free / free-local only)`
        : "no verified free-tier model available",
    );
  }

  // Automatic eligibility: free-tier, enabled, credentialed, healthy. A paid
  // provider is NEVER automatically eligible — not even when authorized.
  const automaticEligibility = available && credentialed && healthy && freeTierEligible;
  if (paid && available && credentialed && healthy) {
    reasons.push("paid provider: excluded from automatic routing by policy (explicit selection + authorization required)");
  }

  // Direct eligibility: free-tier, OR paid with explicit selection and a
  // valid authorization. No fallback path can ever reach the second arm.
  const explicitSelection = request.explicitProvider === true || request.explicitModel === true;
  const directEligibility =
    available && credentialed && healthy && (freeTierEligible || (paid && paidAuthorized && explicitSelection));
  if (paid && !freeTierEligible && paidAuthorized && !explicitSelection) {
    reasons.push("paid provider requires an explicit provider/model selection — no automatic paid fallback exists");
  }

  return {
    available,
    credentialed,
    freeTierEligible,
    paid,
    paidAuthorized,
    automaticEligibility,
    directEligibility,
    reasons,
  };
}

export class PaidExecutionBlockedError extends Error {
  constructor(
    public readonly providerId: string,
    public readonly reason: string,
    public readonly detail?: string,
  ) {
    super(
      `Paid execution on "${providerId}" is blocked: ${reason}. ` +
        (detail ?? "") +
        " Grant an explicit paid authorization (see the paid-authorization CLI) and select the provider explicitly.",
    );
    this.name = "PaidExecutionBlockedError";
  }
}

/**
 * Execution guard for paid providers: call immediately before dispatching a
 * paid request. Fail closed on every path — never executed "to try it".
 */
export function assertPaidExecutionAllowed(input: {
  definition: ProviderDefinition;
  paidAuthorization: AuthorizationDecision | null;
  explicitSelection: boolean;
}): void {
  const { definition } = input;
  if (definition.credentialClass !== "paid") return;

  if (!input.explicitSelection) {
    throw new PaidExecutionBlockedError(
      definition.providerId,
      "automatic selection",
      "A paid provider was chosen without an explicit provider/model selection (fallback attempted).",
    );
  }
  const decision = input.paidAuthorization;
  if (!decision || !decision.authorized) {
    const reason = decision && !decision.authorized ? decision.reason : "no authorization record";
    const detail = decision && !decision.authorized ? decision.detail : undefined;
    throw new PaidExecutionBlockedError(definition.providerId, reason, detail);
  }
}
