import type { GenerationRequest, ModelInfo, ProviderDefinition } from "../providers/types.js";
import type { CredentialRegistry } from "./registry.js";
import type { QuotaLedger } from "./ledger.js";
import type { RoutingDecisionJournal } from "./analytics.js";
import { ROUTING_STRATEGIES, type RoutingCandidate, type RoutingDecision, type RoutingStrategyId } from "./types.js";

/**
 * Routing engine (Phase 4): WHICH provider/model/credential/pool serves a
 * request. Ten approved strategies order the candidate set; a fallback chain
 * walks it, never escalating to paid providers, honoring cancellation signals
 * and per-credential/per-pool concurrency caps.
 *
 * Automatic mode is free-tier-only BY CONSTRUCTION: paid providers never
 * enter the candidate set (the service's Phase 3 guards remain the second
 * belt). Quota admission is checked BEFORE any network call (published
 * limits) and runtime 429s mark pools exhausted for the window.
 */

export interface RoutingEngineOptions {
  strategy?: RoutingStrategyId;
  weights?: Record<string, number>;
  priorities?: Record<string, number>;
  /** How many candidates the fallback chain may try (default 3). */
  maxCandidates?: number;
}

export interface EngineAccessors {
  isEnabled(providerId: string): Promise<boolean>;
  isHealthy(providerId: string): { healthy: boolean; reason?: string };
  /** Free/free-local models of a provider (from the model registry). */
  freeTierModels(providerId: string): ModelInfo[];
  /** Recent average latency per provider (ms), null when unknown. */
  averageLatencyMs(providerId: string): number | null;
}

export class RoutingExhaustedError extends Error {
  constructor(
    public readonly onFreeExhaustion: "queue" | "fail",
    public readonly attempts: RoutingDecision[],
  ) {
    super(
      `All free-tier routing candidates are exhausted or unavailable (${attempts.length} attempts). ` +
        `Free-exhaustion policy is "${onFreeExhaustion}" — paid escalation does not exist.`,
    );
    this.name = "RoutingExhaustedError";
  }
}

export class RoutingCancelledError extends Error {
  constructor() {
    super("Routing was cancelled before a candidate completed.");
    this.name = "RoutingCancelledError";
  }
}

export interface RoutingRequest {
  messages: GenerationRequest["messages"];
  tools?: GenerationRequest["tools"];
  structuredOutput?: GenerationRequest["structuredOutput"];
  /** Explicit model id: candidates must serve exactly this model. */
  model?: string;
  maxOutputTokens?: number;
  timeoutMs?: number;
  temperature?: number;
}

/** Rough token estimate for pre-request TPM/TPD checks (chars/4 — conservative). */
export function estimateTokens(request: RoutingRequest): number {
  const chars =
    request.messages.reduce((sum, message) => sum + message.content.length, 0) +
    (request.tools ?? []).reduce((sum, tool) => sum + tool.name.length + tool.description.length + JSON.stringify(tool.parameters).length, 0);
  return Math.ceil(chars / 4) + (request.maxOutputTokens ?? 0);
}

// ─── Strategy ordering (pure; directly unit-tested) ─────────────────────────

export interface StrategyContext {
  weights: Record<string, number>;
  priorities: Record<string, number>;
  averageLatencyMs: (providerId: string) => number | null;
  remainingQuota: (poolId: string | null) => number;
  dayRequests: (poolId: string | null) => number;
  /** Internal rotation counter for round-robin. */
  rotation: number;
}

export interface OrderedCandidate extends RoutingCandidate {
  definition: ProviderDefinition;
  capabilities: { toolCalling: boolean; structuredOutput: boolean; streaming: boolean };
}

export function orderCandidates(
  strategy: RoutingStrategyId,
  candidates: OrderedCandidate[],
  context: StrategyContext,
): OrderedCandidate[] {
  // Decorate-sort-undecorate: stable tie-breaking against the original
  // (verified rollout) order — Array.sort alone is unstable across engines.
  const withIndex = candidates.map((candidate, index) => ({ candidate, index }));
  const byIndex = (a: { index: number }, b: { index: number }) => a.index - b.index;
  // Local (pool-less) candidates are unmeasured by the pool-based strategies:
  // least-used ranks them last (no usage accounting), most-quota last (no
  // quota accounting) — the pool-based strategies order measured pools first.
  const normalizedDayRequests = (poolId: string | null) => (poolId === null ? Number.POSITIVE_INFINITY : context.dayRequests(poolId));
  const normalizedRemainingQuota = (poolId: string | null) => (poolId === null ? -1 : context.remainingQuota(poolId));
  switch (strategy) {
    case "explicit":
      return candidates;
    case "round-robin": {
      if (candidates.length === 0) return candidates;
      const offset = context.rotation % candidates.length;
      return [...candidates.slice(offset), ...candidates.slice(0, offset)];
    }
    case "weighted":
      withIndex.sort(
        (a, b) =>
          (context.weights[b.candidate.providerId] ?? 1) - (context.weights[a.candidate.providerId] ?? 1) || byIndex(a, b),
      );
      return withIndex.map((entry) => entry.candidate);
    case "priority":
      withIndex.sort(
        (a, b) =>
          (context.priorities[a.candidate.providerId] ?? 100) - (context.priorities[b.candidate.providerId] ?? 100) ||
          byIndex(a, b),
      );
      return withIndex.map((entry) => entry.candidate);
    case "capability": {
      const score = (c: OrderedCandidate) =>
        (c.capabilities.toolCalling ? 4 : 0) + (c.capabilities.structuredOutput ? 2 : 0) + (c.capabilities.streaming ? 1 : 0);
      withIndex.sort((a, b) => score(b.candidate) - score(a.candidate) || byIndex(a, b));
      return withIndex.map((entry) => entry.candidate);
    }
    case "latency":
      withIndex.sort((a, b) => {
        const la = context.averageLatencyMs(a.candidate.providerId);
        const lb = context.averageLatencyMs(b.candidate.providerId);
        if (la === null && lb === null) return byIndex(a, b);
        if (la === null) return 1;
        if (lb === null) return -1;
        return la - lb || byIndex(a, b);
      });
      return withIndex.map((entry) => entry.candidate);
    case "least-used":
      withIndex.sort((a, b) => normalizedDayRequests(a.candidate.poolId) - normalizedDayRequests(b.candidate.poolId) || byIndex(a, b));
      return withIndex.map((entry) => entry.candidate);
    case "most-quota":
      withIndex.sort(
        (a, b) =>
          normalizedRemainingQuota(b.candidate.poolId) - normalizedRemainingQuota(a.candidate.poolId) || byIndex(a, b),
      );
      return withIndex.map((entry) => entry.candidate);
    case "free-first":
      withIndex.sort((a, b) => {
        const rank = (d: ProviderDefinition) => (d.credentialClass === "free" ? 0 : 1);
        return rank(a.candidate.definition) - rank(b.candidate.definition) || byIndex(a, b);
      });
      return withIndex.map((entry) => entry.candidate);
    case "local-first":
      withIndex.sort((a, b) => {
        const rank = (d: ProviderDefinition) => (d.credentialClass === "free-local" ? 0 : 1);
        return rank(a.candidate.definition) - rank(b.candidate.definition) || byIndex(a, b);
      });
      return withIndex.map((entry) => entry.candidate);
    default:
      return candidates;
  }
}

// ─── Engine ────────────────────────────────────────────────────────────────

export interface RouteInput {
  request: RoutingRequest;
  allowedProviders?: string[];
  strategy?: RoutingStrategyId;
  signal?: AbortSignal;
  /** Free-exhaustion policy surfaced on RoutingExhaustedError (no paid escalation exists). */
  onFreeExhaustion?: "queue" | "fail";
}

export interface RouteOutcome {
  candidate: RoutingCandidate;
  latencyMs: number;
  decisions: RoutingDecision[];
}

export class RoutingEngine {
  private readonly definitions: readonly ProviderDefinition[];
  private readonly registry: CredentialRegistry;
  private readonly ledger: QuotaLedger;
  private readonly journal: RoutingDecisionJournal;
  private readonly options: Required<Omit<RoutingEngineOptions, "strategy">> & { strategy: RoutingStrategyId };
  private rotation = 0;

  constructor(
    definitions: readonly ProviderDefinition[],
    registry: CredentialRegistry,
    ledger: QuotaLedger,
    journal: RoutingDecisionJournal,
    options: RoutingEngineOptions = {},
  ) {
    this.definitions = definitions;
    this.registry = registry;
    this.ledger = ledger;
    this.journal = journal;
    this.options = {
      strategy: options.strategy ?? "free-first",
      weights: options.weights ?? {},
      priorities: options.priorities ?? {},
      maxCandidates: options.maxCandidates ?? 3,
    };
  }

  /** Builds the free-tier candidate set (paid providers are never automatic). */
  buildCandidates(input: RouteInput, accessors: EngineAccessors): OrderedCandidate[] {
    const candidates: OrderedCandidate[] = [];
    for (const definition of this.definitions) {
      if (input.allowedProviders && !input.allowedProviders.includes(definition.providerId)) continue;
      // The anti-bypass invariant: paid providers NEVER enter automatic routing.
      if (definition.credentialClass === "paid") continue;
      if (!this.registry.hasCredential(definition.providerId)) continue;
      const models = accessors
        .freeTierModels(definition.providerId)
        .filter((model) => (input.request.model ? model.modelId === input.request.model : true))
        .filter((model) => (input.request.tools && input.request.tools.length > 0 ? model.capabilities.toolCalling : true))
        .filter((model) => (input.request.structuredOutput ? model.capabilities.structuredOutput : true));
      const credentials = this.registry.usableRecords(definition.providerId);
      for (const model of models) {
        const credentialList = credentials.length > 0 ? credentials : [null];
        for (const credential of credentialList) {
          candidates.push({
            providerId: definition.providerId,
            modelId: model.modelId,
            credentialId: credential?.id ?? null,
            poolId: credential?.poolId ?? null,
            definition,
            capabilities: model.capabilities,
          });
        }
      }
    }
    return candidates;
  }

  /**
   * Automatic routing with a fallback chain. `execute` performs the guarded
   * generation for one candidate (the service runs its full Phase 3 guard +
   * ledger recording around the adapter call).
   */
  async route(
    input: RouteInput,
    accessors: EngineAccessors,
    execute: (candidate: RoutingCandidate) => Promise<{ latencyMs: number }>,
  ): Promise<RouteOutcome> {
    const strategy = input.strategy ?? this.options.strategy;
    if (!ROUTING_STRATEGIES.includes(strategy)) {
      throw new Error(`Unknown routing strategy "${strategy}"`);
    }
    const decisions: RoutingDecision[] = [];
    const built = this.buildCandidates(input, accessors);
    // Health and activation filter the built set before ordering.
    const viable: OrderedCandidate[] = [];
    for (const candidate of built) {
      if (!(await accessors.isEnabled(candidate.providerId))) continue;
      const health = accessors.isHealthy(candidate.providerId);
      if (!health.healthy) {
        decisions.push(
          this.journal.recordDecision({
            strategy,
            providerId: candidate.providerId,
            modelId: candidate.modelId,
            credentialId: candidate.credentialId ?? undefined,
            poolId: candidate.poolId ?? undefined,
            outcome: "blocked",
            reason: `provider unhealthy: ${health.reason ?? "unavailable"}`,
          }),
        );
        continue;
      }
      viable.push(candidate);
    }
    const estimatedTokens = estimateTokens(input.request);
    const quotaViable: OrderedCandidate[] = [];
    for (const candidate of viable) {
      if (candidate.poolId) {
        const admission = this.ledger.canAdmit(candidate.poolId, estimatedTokens);
        if (!admission.allowed) {
          decisions.push(
            this.journal.recordDecision({
              strategy,
              providerId: candidate.providerId,
              modelId: candidate.modelId,
              credentialId: candidate.credentialId ?? undefined,
              poolId: candidate.poolId ?? undefined,
              outcome: "blocked",
              reason: `quota: ${admission.reason}`,
            }),
          );
          continue;
        }
      }
      quotaViable.push(candidate);
    }

    const ordered = orderCandidates(strategy, quotaViable, {
      weights: this.options.weights,
      priorities: this.options.priorities,
      averageLatencyMs: accessors.averageLatencyMs,
      remainingQuota: (poolId) => (poolId ? this.ledger.remainingRatio(poolId) : 1),
      dayRequests: (poolId) => (poolId ? this.ledger.dayRequests(poolId) : 0),
      rotation: this.rotation++,
    });

    let attempted = 0;
    for (const candidate of ordered) {
      if (attempted >= this.options.maxCandidates) break;
      if (input.signal?.aborted) {
        decisions.push(
          this.journal.recordDecision({
            strategy,
            providerId: candidate.providerId,
            modelId: candidate.modelId,
            credentialId: candidate.credentialId ?? undefined,
            poolId: candidate.poolId ?? undefined,
            outcome: "cancelled",
            reason: "aborted before dispatch",
          }),
        );
        throw new RoutingCancelledError();
      }
      // Per-credential/per-pool concurrency admission.
      if (!this.registry.begin(candidate.credentialId)) {
        decisions.push(
          this.journal.recordDecision({
            strategy,
            providerId: candidate.providerId,
            modelId: candidate.modelId,
            credentialId: candidate.credentialId ?? undefined,
            poolId: candidate.poolId ?? undefined,
            outcome: "blocked",
            reason: "concurrency cap reached for credential/pool",
          }),
        );
        continue;
      }
      attempted += 1;
      try {
        const { latencyMs } = await execute(candidate);
        decisions.push(
          this.journal.recordDecision({
            strategy,
            providerId: candidate.providerId,
            modelId: candidate.modelId,
            credentialId: candidate.credentialId ?? undefined,
            poolId: candidate.poolId ?? undefined,
            outcome: "selected",
            reason: "candidate served the request",
            latencyMs,
          }),
        );
        return { candidate, latencyMs, decisions };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        decisions.push(
          this.journal.recordDecision({
            strategy,
            providerId: candidate.providerId,
            modelId: candidate.modelId,
            credentialId: candidate.credentialId ?? undefined,
            poolId: candidate.poolId ?? undefined,
            outcome: "fell-back",
            reason,
          }),
        );
        continue;
      } finally {
        this.registry.end(candidate.credentialId);
      }
    }

    decisions.push(
      this.journal.recordDecision({
        strategy,
        providerId: input.allowedProviders?.[0] ?? "automatic",
        modelId: input.request.model ?? "automatic",
        outcome: "exhausted",
        reason: `no free-tier candidate succeeded (${attempted} attempted, ${ordered.length} ordered)`,
      }),
    );
    throw new RoutingExhaustedError(input.onFreeExhaustion ?? "queue", decisions);
  }
}
