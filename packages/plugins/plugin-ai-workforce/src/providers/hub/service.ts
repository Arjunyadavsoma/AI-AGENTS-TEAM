import type { PlatformConfig } from "../../config/schema.js";
import { PaidAuthorizer } from "../../paid-authorization/authorizer.js";
import { MemoryAuthorizationStore } from "../../paid-authorization/store.js";
import type { AuthorizationDecision } from "../../paid-authorization/types.js";
import {
  PROVIDER_DEFINITIONS,
  providerDefinitionById,
} from "../definitions.js";
import { ProviderError } from "../errors.js";
import { computeRoutingEligibility, assertPaidExecutionAllowed, PaidExecutionBlockedError } from "../eligibility.js";
import { ProviderHealthTracker, type HealthSnapshot } from "../health.js";
import type { FetchLike } from "../http.js";
import { ModelRegistry } from "../registry.js";
import type {
  AdapterSecret,
  AIProviderAdapter,
  GenerationRequest,
  GenerationResult,
  HealthReport,
  ModelInfo,
  ProviderDefinition,
} from "../types.js";
import {
  CerebrasAdapter,
  GeminiAdapter,
  GroqAdapter,
  MistralAdapter,
  OllamaAdapter,
  OpenRouterAdapter,
  SambaNovaAdapter,
} from "../adapters/index.js";
import type { CredentialBinding } from "../../config/schema.js";
import { RoutingDecisionJournal, defaultRoutingLogPath } from "../../routing/analytics.js";
import { CredentialRegistry, type ConfigCredentialInput } from "../../routing/registry.js";
import { QuotaLedger, type PoolQuotaSnapshot } from "../../routing/ledger.js";
import { RoutingEngine, estimateTokens, type EngineAccessors, type RouteInput, type RouteOutcome, type RoutingRequest } from "../../routing/selection.js";
import type { CredentialRecord, RoutingCandidate, RoutingDecision, RoutingStrategyId, SecretsClient, UsageEvent } from "../../routing/types.js";
import type { ProviderActivationStore } from "./state.js";

/**
 * The Provider Hub service (Phase 3 backend, extended in Phase 4): assembles
 * the adapters, model registry, health tracker, credential REGISTRY (host
 * vault secret references + the env bridge), quota LEDGER (per-pool
 * counters against published limits + runtime exhaustion), routing ENGINE
 * (ten strategies, free-tier-only automatic routing, fallback chains),
 * decision JOURNAL (masked, JSONL-persisted) and paid authorizer.
 *
 * Snapshots never contain secrets: credentials appear as masked previews and
 * references only.
 */

export interface ProviderHubServiceOptions {
  config: PlatformConfig;
  fetchImpl?: FetchLike;
  activationStore: ProviderActivationStore;
  authorizer?: PaidAuthorizer;
  healthTracker?: ProviderHealthTracker;
  env?: Record<string, string | undefined>;
  /** Credential bindings from the operator's host plugin configuration. */
  credentials?: Array<CredentialBinding & { configIndex?: number }>;
  /** The host's ctx.secrets (vault resolution for host-config credentials). */
  secretsClient?: SecretsClient;
  companyId?: string;
  /** Routing-decision journal (injectable); default is in-memory only unless routingLogPath is set. */
  journal?: RoutingDecisionJournal;
  /** Persist routing decisions to this path (the worker passes the configured/default path). */
  routingLogPath?: string | null;
}

export interface MaskedCredentialSummary {
  id: string;
  label: string;
  source: CredentialRecord["source"];
  poolId: string;
  enabled: boolean;
  status: CredentialRecord["status"];
  maskedPreview: string | null;
  lastValidatedAt?: string;
  lastError?: string;
  createdAt?: string;
  updatedAt?: string;
  /** Vault reference id for host-config credentials (a reference, never a secret value). */
  secretId?: string;
  /** The host binding's config path (needed for ctx.secrets resolution). */
  configPath?: string;
}

export interface ProviderSummary {
  providerId: string;
  displayName: string;
  credentialClass: ProviderDefinition["credentialClass"];
  freeTierStatus: ProviderDefinition["freeTierStatus"];
  paymentRequired: boolean;
  enabled: boolean;
  enabledBy: "config-default" | "runtime-override";
  credential: { configured: boolean; maskedPreview: string | null; reference: string };
  /** Phase 4: masked per-credential view (multiple authorized credentials per provider). */
  credentials: MaskedCredentialSummary[];
  health: HealthSnapshot;
  models: { total: number; freeTierEligible: number; list: ModelInfo[] };
  quotaScope: { level: ProviderDefinition["quotaScope"]["level"]; description: string };
  quotaLimits: ProviderDefinition["quotaLimits"];
  dataUseTerms: { trainsOnContent: ProviderDefinition["dataUseTerms"]["trainsOnContent"]; summary: string };
  verification: { verifiedAt: string; docsUrl: string; sourceUrls: string[] };
  paidAuthorization: AuthorizationDecision | null;
  notes: string[];
}

export interface ProviderHubSnapshot {
  generatedAt: string;
  providers: ProviderSummary[];
}

export interface RoutingSnapshot {
  decisions: RoutingDecision[];
  usage: Array<{ providerId: string; modelId: string; requests: number; inputTokens: number; outputTokens: number }>;
  pools: PoolQuotaSnapshot[];
  inFlight: Array<{ credentialId: string; inFlight: number; poolId: string; poolInFlight: number }>;
  strategy: RoutingStrategyId;
}

/** Phase 9: the API Key Vault view — masked credential records with lifecycle metadata. */
export interface VaultCredentialView extends MaskedCredentialSummary {
  providerId: string;
  providerDisplayName: string;
  quotaScopeLevel: ProviderDefinition["quotaScope"]["level"];
}

export interface VaultSnapshot {
  generatedAt: string;
  credentials: VaultCredentialView[];
  /** What the vault stores: host-vault bindings only (env-bridge records are CLI/test convenience). */
  storageNote: string;
}

export class ProviderHubService {
  private readonly adapters = new Map<string, AIProviderAdapter>();
  private readonly registry: ModelRegistry;
  private readonly health: ProviderHealthTracker;
  private readonly credentials: CredentialRegistry;
  private readonly ledger: QuotaLedger;
  private readonly journal: RoutingDecisionJournal;
  private readonly engine: RoutingEngine;
  private readonly config: PlatformConfig;
  private readonly activationStore: ProviderActivationStore;
  private readonly authorizer: PaidAuthorizer | null;
  private readonly authorizerForDecision: PaidAuthorizer;
  private readonly latencySamples = new Map<string, number[]>();

  constructor(options: ProviderHubServiceOptions) {
    this.config = options.config;
    this.activationStore = options.activationStore;
    this.registry = new ModelRegistry(PROVIDER_DEFINITIONS);
    for (const [providerId, overrides] of Object.entries(options.config.models)) {
      this.registry.applyOverrides(providerId, overrides);
    }
    this.health = options.healthTracker ?? new ProviderHealthTracker();
    this.credentials = new CredentialRegistry({
      env: options.env,
      configCredentials: (options.credentials ?? options.config.credentials) as ConfigCredentialInput[] | undefined,
      secretsClient: options.secretsClient,
      companyId: options.companyId,
      maxConcurrentPerCredential: options.config.routing.maxConcurrentPerCredential,
      maxConcurrentPerPool: options.config.routing.maxConcurrentPerPool,
    });
    this.ledger = new QuotaLedger({ pools: this.credentials.poolInfos() });
    this.ledger.bindPoolInfo(this.credentials.poolInfos());
    this.journal =
      options.journal ??
      new RoutingDecisionJournal({
        logPath: options.routingLogPath ?? options.config.runtime.routingLogPath ?? null,
      });
    this.engine = new RoutingEngine(PROVIDER_DEFINITIONS, this.credentials, this.ledger, this.journal, {
      strategy: options.config.routing.strategy,
      weights: options.config.routing.weights,
      priorities: options.config.routing.priorities,
      maxCandidates: options.config.routing.maxCandidates,
    });
    // The authorizer used for decisions; a null authorizer (no signing secret
    // configured) still yields fail-closed decisions via a secretless one.
    this.authorizerForDecision = options.authorizer ?? new PaidAuthorizer(new MemoryAuthorizationStore(), {});
    this.authorizer = options.authorizer ?? null;

    const factories: Record<string, (fetchImpl?: FetchLike) => AIProviderAdapter> = {
      groq: (fetchImpl) => new GroqAdapter({ fetchImpl }),
      gemini: (fetchImpl) => new GeminiAdapter({ fetchImpl }),
      openrouter: (fetchImpl) => new OpenRouterAdapter({ fetchImpl }),
      cerebras: (fetchImpl) => new CerebrasAdapter({ fetchImpl }),
      sambanova: (fetchImpl) => new SambaNovaAdapter({ fetchImpl }),
      mistral: (fetchImpl) => new MistralAdapter({ fetchImpl }),
      ollama: (fetchImpl) => new OllamaAdapter({ fetchImpl }),
    };
    for (const definition of PROVIDER_DEFINITIONS) {
      const factory = factories[definition.providerId];
      if (!factory) continue;
      this.adapters.set(definition.providerId, factory(options.fetchImpl));
    }
  }

  // ─── Snapshots (masked, secret-free) ──────────────────────────────────────

  /** Snapshot of every provider for the Provider Hub UI. Contains no secrets. */
  async snapshot(): Promise<ProviderHubSnapshot> {
    const providers: ProviderSummary[] = [];
    for (const definition of PROVIDER_DEFINITIONS) {
      providers.push(await this.summarize(definition));
    }
    return { generatedAt: new Date().toISOString(), providers };
  }

  async providerSummary(providerId: string): Promise<ProviderSummary> {
    const definition = providerDefinitionById(providerId);
    if (!definition) throw new Error(`Unknown provider "${providerId}"`);
    return this.summarize(definition);
  }

  /** Phase 4 routing analytics: decisions, usage rollups, pool quota, in-flight. */
  routingSnapshot(): RoutingSnapshot {
    return {
      decisions: this.journal.snapshot().decisions,
      usage: this.journal.snapshot().usage,
      pools: this.ledger.snapshot(),
      inFlight: this.credentials.inFlightSnapshot(),
      strategy: this.config.routing.strategy,
    };
  }

  /**
   * Phase 9 — API Key Vault view: every credential with masked previews only,
   * provider association, quota scope and lifecycle metadata. The vault page
   * consumes this; raw values and ciphertext never appear.
   */
  vaultSnapshot(): VaultSnapshot {
    const credentials: VaultCredentialView[] = this.credentials
      .list()
      .filter((record) => record.source !== "auth-none")
      .map((record) => {
        const definition = providerDefinitionById(record.providerId);
        return {
          ...this.maskedCredential(record),
          providerId: record.providerId,
          providerDisplayName: definition?.displayName ?? record.providerId,
          quotaScopeLevel: definition?.quotaScope.level ?? "account",
        };
      });
    return {
      generatedAt: new Date().toISOString(),
      credentials,
      storageNote:
        "Credential values live ONLY in the Paperclip host vault (AES-256-GCM encrypted at rest); this plugin stores references and masked previews, and resolves values in memory per call.",
    };
  }

  // ─── Actions ──────────────────────────────────────────────────────────────

  /** Connection test: runs the adapter's real health check (optionally with one credential). */
  async testConnection(providerId: string, credentialId?: string): Promise<HealthReport> {
    const adapter = this.requireAdapter(providerId);
    const secret = await this.resolveSecret(providerId, credentialId);
    const gate = this.health.canAttempt(providerId);
    if (!gate.allowed) {
      const snapshot = this.health.snapshot(providerId);
      return {
        ok: false,
        latencyMs: 0,
        checkedAt: new Date().toISOString(),
        credentialValid: "unknown",
        detail: `blocked by ${gate.reason} (state: ${snapshot.state})`,
      };
    }
    const report = await adapter.checkHealth(secret);
    if (report.ok) this.health.recordSuccess(providerId);
    if (secret.credentialId) {
      this.credentials.recordValidation(secret.credentialId, report.ok && report.credentialValid !== false, report.detail);
    }
    return report;
  }

  /** Validates one credential (real health check through that exact credential). */
  async validateCredential(credentialId: string): Promise<{ credential: MaskedCredentialSummary; report: HealthReport }> {
    const record = this.credentials.get(credentialId);
    if (!record) throw new Error(`Unknown credential "${credentialId}"`);
    const report = await this.testConnection(record.providerId, credentialId);
    const updated = this.credentials.get(credentialId);
    if (!updated) throw new Error(`Credential "${credentialId}" disappeared`);
    return { credential: this.maskedCredential(updated), report };
  }

  /** Enable/disable a credential (does NOT touch provider activation). */
  async setCredentialEnabled(credentialId: string, enabled: boolean): Promise<MaskedCredentialSummary> {
    const updated = this.credentials.setEnabled(credentialId, enabled);
    if (!updated) throw new Error(`Unknown credential "${credentialId}"`);
    return this.maskedCredential(updated);
  }

  /** Enable/disable a provider via an explicit, audited operator action (never an env flip). */
  async setProviderEnabled(providerId: string, enabled: boolean, updatedBy: string): Promise<ProviderSummary> {
    const definition = providerDefinitionById(providerId);
    if (!definition) throw new Error(`Unknown provider "${providerId}"`);
    await this.activationStore.set(providerId, enabled, updatedBy || "unknown-operator");
    return this.summarize(definition);
  }

  /** Refresh the model registry from the provider's live discovery endpoint. */
  async refreshModels(providerId: string, credentialId?: string): Promise<{ models: ModelInfo[] }> {
    const adapter = this.requireAdapter(providerId);
    const secret = await this.resolveSecret(providerId, credentialId);
    const gate = this.health.canAttempt(providerId);
    if (!gate.allowed) {
      throw new ProviderError(`${providerId}: discovery blocked by ${gate.reason}`, {
        providerId,
        category: "rate_limit",
        retryable: false,
      });
    }
    const models = await adapter.listModels(secret);
    this.registry.registerDiscovered(providerId, models);
    return { models: this.registry.list(providerId) };
  }

  // ─── Generation ──────────────────────────────────────────────────────────

  /**
   * Guarded generation entry (explicit provider selection): activation +
   * credential + health + free-tier/paid-authorization + model capability
   * checks, Phase 4 pre-request QUOTA admission, per-credential/pool
   * concurrency, usage recording and decision journaling, then the adapter
   * call.
   */
  async generate(input: {
    providerId: string;
    request: GenerationRequest;
    explicitProvider: boolean;
    credentialId?: string;
    signal?: AbortSignal;
  }): Promise<GenerationResult> {
    if (input.signal?.aborted) throw new Error("Generation aborted before dispatch");
    const definition = providerDefinitionById(input.providerId);
    if (!definition) throw new Error(`Unknown provider "${input.providerId}"`);
    const adapter = this.requireAdapter(input.providerId);
    const secret = await this.resolveSecret(input.providerId, input.credentialId);
    // Model existence first: a clear ModelNotFoundError beats a generic
    // eligibility denial when the model simply is not registered.
    this.registry.requireModel(input.providerId, input.request.model);
    // The authorization check is MODEL-SCOPED: a grant limited to specific
    // models cannot be escaped by selecting a different model on the same
    // paid provider (verified by the zero-cost test suite).
    const paidAuthorization =
      definition.credentialClass === "paid"
        ? await this.authorization(input.providerId, input.request.model)
        : null;

    const eligibility = computeRoutingEligibility({
      definition,
      activationEnabled: await this.isEnabled(input.providerId),
      credentialConfigured: secret.secret !== undefined || definition.auth.type === "none",
      health: this.health.snapshot(input.providerId),
      paidAuthorization,
      modelFreeTierEligible: this.registry.isFreeTierEligible(input.providerId, input.request.model),
      request: {
        explicitProvider: input.explicitProvider,
        explicitModel: input.explicitProvider,
        modelId: input.request.model,
      },
    });
    if (!eligibility.directEligibility) {
      if (definition.credentialClass === "paid") {
        assertPaidExecutionAllowed({
          definition,
          paidAuthorization,
          explicitSelection: input.explicitProvider,
        });
      }
      throw new ProviderError(
        `${input.providerId}: request not eligible — ${eligibility.reasons.join("; ")}`,
        { providerId: input.providerId, category: "invalid_request", retryable: false },
      );
    }
    assertPaidExecutionAllowed({
      definition,
      paidAuthorization,
      explicitSelection: input.explicitProvider,
    });
    this.registry.requireCapabilities(input.providerId, input.request.model, {
      toolCalling: (input.request.tools?.length ?? 0) > 0,
      structuredOutput: input.request.structuredOutput !== undefined,
      streaming: false,
    });
    const gate = this.health.canAttempt(input.providerId);
    if (!gate.allowed) {
      throw new ProviderError(`${input.providerId}: provider unavailable (${gate.reason})`, {
        providerId: input.providerId,
        category: "rate_limit",
        retryable: false,
      });
    }
    // Phase 4 pre-request enforcement: quota admission at the credential's
    // POOL level (published limits — unknown limits stay runtime-enforced).
    const poolId = this.poolOf(input.providerId, secret.credentialId);
    if (poolId) {
      const estimatedTokens = estimateTokens(input.request);
      const admission = this.ledger.canAdmit(poolId, estimatedTokens);
      if (!admission.allowed) {
        throw new ProviderError(`${input.providerId}: ${admission.reason}`, {
          providerId: input.providerId,
          category: "rate_limit",
          retryable: false,
        });
      }
    }
    if (!this.credentials.begin(secret.credentialId)) {
      throw new ProviderError(`${input.providerId}: concurrency cap reached for credential/pool`, {
        providerId: input.providerId,
        category: "rate_limit",
        retryable: false,
      });
    }
    const started = Date.now();
    try {
      if (input.signal?.aborted) throw new Error("Generation aborted before dispatch");
      const result = await adapter.generate(input.request, secret);
      this.health.recordSuccess(input.providerId);
      this.recordLatency(input.providerId, Date.now() - started);
      this.recordUsage(input.providerId, input.request.model, secret.credentialId, poolId, result.usage);
      return result;
    } catch (error) {
      if (error instanceof ProviderError) {
        this.health.recordFailure(input.providerId, error);
        if (error.category === "rate_limit" && poolId) {
          // Runtime 429: the pool's window is spent even when limits were unknown.
          this.ledger.onRateLimited(poolId);
        }
      }
      throw error;
    } finally {
      this.credentials.end(secret.credentialId);
    }
  }

  /**
   * Automatic routing (Phase 4): free-tier-only candidate set (paid providers
   * never enter), strategy-ordered, quota- and concurrency-admitted, with a
   * fallback chain. Exhaustion surfaces the configured policy (queue/fail) —
   * paid escalation does not exist.
   */
  async routeAndGenerate(input: {
    request: RoutingRequest;
    allowedProviders?: string[];
    strategy?: RoutingStrategyId;
    signal?: AbortSignal;
  }): Promise<RouteOutcome> {
    return this.engine.route(
      {
        request: input.request,
        allowedProviders: input.allowedProviders,
        strategy: input.strategy,
        signal: input.signal,
        onFreeExhaustion: this.config.budget.onFreeExhaustion,
      },
      this.engineAccessors(),
      async (candidate) => {
        const started = Date.now();
        await this.generate({
          providerId: candidate.providerId,
          explicitProvider: true, // the engine made the explicit selection
          credentialId: candidate.credentialId ?? undefined,
          request: { ...input.request, model: candidate.modelId } as GenerationRequest,
          signal: input.signal,
        });
        return { latencyMs: Date.now() - started };
      },
    );
  }

  /**
   * Phase 12: the routing engine selects and executes, and the generated
   * CONTENT is returned — the native agent tools and the dev workflow need
   * the actual model output, not just the routing metadata. Same free-tier
   * rules, same admission path, same fail-closed behavior as
   * routeAndGenerate; failures surface as ok:false with the exact reason.
   */
  async routeAndGenerateText(input: {
    request: RoutingRequest;
    allowedProviders?: string[];
    strategy?: RoutingStrategyId;
    signal?: AbortSignal;
  }): Promise<{ ok: boolean; content: string | null; providerId: string | null; modelId: string | null; detail?: string; latencyMs: number }> {
    // route()'s contract returns RouteOutcome; the generated content rides
    // through this closure (route is single-flight per call).
    let captured: { ok: boolean; content: string | null; providerId: string; modelId: string; latencyMs: number } | null = null;
    try {
      const outcome = await this.engine.route(
        {
          request: input.request,
          allowedProviders: input.allowedProviders,
          strategy: input.strategy,
          signal: input.signal,
          onFreeExhaustion: this.config.budget.onFreeExhaustion,
        },
        this.engineAccessors(),
        async (candidate) => {
          const started = Date.now();
          const result = await this.generate({
            providerId: candidate.providerId,
            explicitProvider: true, // the engine made the explicit selection
            credentialId: candidate.credentialId ?? undefined,
            request: { ...input.request, model: candidate.modelId } as GenerationRequest,
            signal: input.signal,
          });
          captured = {
            ok: true,
            content: result.content,
            providerId: candidate.providerId,
            modelId: candidate.modelId,
            latencyMs: Date.now() - started,
          };
          return { latencyMs: captured.latencyMs };
        },
      );
      if (captured) return captured;
      return {
        ok: false,
        content: null,
        providerId: outcome.candidate?.providerId ?? null,
        modelId: outcome.candidate?.modelId ?? null,
        detail: "no generation executed (no viable candidate)",
        latencyMs: outcome.latencyMs,
      };
    } catch (error) {
      return {
        ok: false,
        content: null,
        providerId: null,
        modelId: null,
        detail: error instanceof Error ? error.message : String(error),
        latencyMs: 0,
      };
    }
  }

  /** Dry-run: the ordered candidate list a route() would try, without executing. */
  async previewRouting(input: {
    request: RoutingRequest;
    allowedProviders?: string[];
    strategy?: RoutingStrategyId;
  }): Promise<{ ordered: RoutingCandidate[] }> {
    const strategy = input.strategy ?? this.config.routing.strategy;
    const built = this.engine.buildCandidates(
      { request: input.request, allowedProviders: input.allowedProviders, strategy },
      this.engineAccessors(),
    );
    const viable: typeof built = [];
    for (const candidate of built) {
      if (!(await this.isEnabled(candidate.providerId))) continue;
      if (!this.engineAccessors().isHealthy(candidate.providerId).healthy) continue;
      viable.push(candidate);
    }
    return { ordered: viable.map(({ definition: _definition, capabilities: _capabilities, ...candidate }) => candidate) };
  }

  // ─── Internals ────────────────────────────────────────────────────────────

  private async summarize(definition: ProviderDefinition): Promise<ProviderSummary> {
    const secret = await this.resolveSecret(definition.providerId);
    const models = this.registry.list(definition.providerId);
    const override = await this.activationStore.get(definition.providerId);
    const enabled = override ? override.enabled : (this.config.providers[definition.providerId]?.enabled ?? false);
    const paidAuthorization =
      definition.credentialClass === "paid" ? await this.authorization(definition.providerId) : null;
    const eligibility = computeRoutingEligibility({
      definition,
      activationEnabled: enabled,
      credentialConfigured: secret.secret !== undefined || definition.auth.type === "none",
      health: this.health.snapshot(definition.providerId),
      paidAuthorization,
      modelFreeTierEligible: models.some((model) => model.freeTier === "free" || model.freeTier === "free-local"),
      request: { explicitProvider: false },
    });
    void eligibility; // eligibility computed for parity with generate(); the UI renders reasons from it when needed
    return {
      providerId: definition.providerId,
      displayName: definition.displayName,
      credentialClass: definition.credentialClass,
      freeTierStatus: definition.freeTierStatus,
      paymentRequired: definition.paymentRequired,
      enabled,
      enabledBy: override ? "runtime-override" : "config-default",
      // Secret is deliberately stripped here — masked preview only.
      credential: {
        configured: secret.secret !== undefined || definition.auth.type === "none",
        maskedPreview: definition.auth.type === "none" ? null : secret.maskedPreview,
        reference: secret.reference,
      },
      credentials: this.credentials.list(definition.providerId).map((record) => this.maskedCredential(record)),
      health: this.health.snapshot(definition.providerId),
      models: {
        total: models.length,
        freeTierEligible: models.filter((model) => model.freeTier === "free" || model.freeTier === "free-local").length,
        list: models,
      },
      quotaScope: { level: definition.quotaScope.level, description: definition.quotaScope.description },
      quotaLimits: definition.quotaLimits,
      dataUseTerms: {
        trainsOnContent: definition.dataUseTerms.trainsOnContent,
        summary: definition.dataUseTerms.summary,
      },
      verification: {
        verifiedAt: definition.verification.verifiedAt,
        docsUrl: definition.endpoints.docsUrl,
        sourceUrls: definition.verification.sourceUrls,
      },
      paidAuthorization,
      notes: definition.notes ?? [],
    };
  }

  private maskedCredential(record: CredentialRecord): MaskedCredentialSummary {
    return {
      id: record.id,
      label: record.label,
      source: record.source,
      poolId: record.poolId,
      enabled: record.enabled,
      status: record.status,
      maskedPreview: record.maskedPreview ?? null,
      lastValidatedAt: record.lastValidatedAt,
      lastError: record.lastError,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      secretId: record.secretRef?.secretId,
      configPath: record.configPath,
    };
  }

  private async isEnabled(providerId: string): Promise<boolean> {
    const override = await this.activationStore.get(providerId);
    if (override) return override.enabled;
    return this.config.providers[providerId]?.enabled ?? false;
  }

  private engineAccessors(): EngineAccessors {
    return {
      isEnabled: (providerId) => this.isEnabled(providerId),
      isHealthy: (providerId) => {
        const snapshot = this.health.snapshot(providerId);
        const healthy = snapshot.circuitState !== "open" && snapshot.state !== "cooldown";
        return { healthy, reason: healthy ? undefined : `${snapshot.state}/${snapshot.circuitState}` };
      },
      freeTierModels: (providerId) =>
        this.registry.list(providerId).filter((model) => model.freeTier === "free" || model.freeTier === "free-local"),
      averageLatencyMs: (providerId) => {
        const samples = this.latencySamples.get(providerId);
        if (!samples || samples.length === 0) return null;
        return Math.round(samples.reduce((sum, value) => sum + value, 0) / samples.length);
      },
    };
  }

  private recordLatency(providerId: string, latencyMs: number): void {
    const samples = this.latencySamples.get(providerId) ?? [];
    samples.push(latencyMs);
    if (samples.length > 10) samples.shift();
    this.latencySamples.set(providerId, samples);
  }

  private recordUsage(
    providerId: string,
    modelId: string,
    credentialId: string | null,
    poolId: string | null,
    usage: GenerationResult["usage"],
  ): void {
    if (poolId && usage) {
      this.ledger.record(poolId, { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens });
    }
    this.journal.recordUsage({
      providerId,
      modelId,
      credentialId,
      poolId,
      inputTokens: usage?.inputTokens ?? 0,
      outputTokens: usage?.outputTokens ?? 0,
    } satisfies Omit<UsageEvent, "at">);
  }

  private poolOf(providerId: string, credentialId: string | null): string | null {
    if (!credentialId) return null;
    return this.credentials.get(credentialId)?.poolId ?? null;
  }

  /**
   * Authorization decision for a provider, optionally scoped to the model
   * being requested (the guarded generate() always passes the model).
   */
  private async authorization(providerId: string, modelId?: string): Promise<AuthorizationDecision> {
    if (!this.authorizer) {
      return { authorized: false, reason: "signing-secret-missing", detail: "no paid authorizer is configured" };
    }
    return this.authorizer.isAuthorized(providerId, { modelId });
  }

  private async resolveSecret(providerId: string, credentialId?: string): Promise<AdapterSecret & { credentialId: string | null }> {
    return this.credentials.resolveAdapterSecret(providerId, credentialId);
  }

  private requireAdapter(providerId: string): AIProviderAdapter {
    const adapter = this.adapters.get(providerId);
    if (!adapter) throw new Error(`Unknown provider "${providerId}"`);
    return adapter;
  }
}

export { PaidExecutionBlockedError, defaultRoutingLogPath };
