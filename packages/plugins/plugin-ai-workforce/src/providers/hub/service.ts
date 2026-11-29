import type { PlatformConfig } from "../../config/schema.js";
import { PaidAuthorizer } from "../../paid-authorization/authorizer.js";
import { MemoryAuthorizationStore } from "../../paid-authorization/store.js";
import type { AuthorizationDecision } from "../../paid-authorization/types.js";
import { EnvCredentialResolver } from "../credentials.js";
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
import type { ProviderActivationStore } from "./state.js";

/**
 * The Provider Hub service (Phase 3 spec section 7's backend): assembles the
 * adapters, registry, health tracker, credential resolver, activation state
 * and paid authorizer into the snapshots and actions the Provider Hub UI
 * renders. Every action runs real backend logic over the provider layer.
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
  health: HealthSnapshot;
  models: { total: number; freeTierEligible: number; list: ModelInfo[] };
  quotaScope: { level: ProviderDefinition["quotaScope"]["level"]; description: string };
  dataUseTerms: { trainsOnContent: ProviderDefinition["dataUseTerms"]["trainsOnContent"]; summary: string };
  verification: { verifiedAt: string; docsUrl: string; sourceUrls: string[] };
  paidAuthorization: AuthorizationDecision | null;
  notes: string[];
}

export interface ProviderHubSnapshot {
  generatedAt: string;
  providers: ProviderSummary[];
}

export class ProviderHubService {
  private readonly adapters = new Map<string, AIProviderAdapter>();
  private readonly registry: ModelRegistry;
  private readonly health: ProviderHealthTracker;
  private readonly resolver: EnvCredentialResolver;
  private readonly config: PlatformConfig;
  private readonly activationStore: ProviderActivationStore;
  private readonly authorizer: PaidAuthorizer | null;
  private readonly authorizerForDecision: PaidAuthorizer;

  constructor(options: ProviderHubServiceOptions) {
    this.config = options.config;
    this.activationStore = options.activationStore;
    this.registry = new ModelRegistry(PROVIDER_DEFINITIONS);
    for (const [providerId, overrides] of Object.entries(options.config.models)) {
      this.registry.applyOverrides(providerId, overrides);
    }
    this.health = options.healthTracker ?? new ProviderHealthTracker();
    this.resolver = new EnvCredentialResolver({ env: options.env });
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

  /** Connection test: runs the adapter's real health check. */
  async testConnection(providerId: string): Promise<HealthReport> {
    const adapter = this.requireAdapter(providerId);
    const secret = this.resolveSecret(providerId);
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
    return report;
  }

  /** Enable/disable via an explicit, audited operator action (never an env flip). */
  async setProviderEnabled(providerId: string, enabled: boolean, updatedBy: string): Promise<ProviderSummary> {
    const definition = providerDefinitionById(providerId);
    if (!definition) throw new Error(`Unknown provider "${providerId}"`);
    await this.activationStore.set(providerId, enabled, updatedBy || "unknown-operator");
    return this.summarize(definition);
  }

  /** Refresh the model registry from the provider's live discovery endpoint. */
  async refreshModels(providerId: string): Promise<{ models: ModelInfo[] }> {
    const adapter = this.requireAdapter(providerId);
    const secret = this.resolveSecret(providerId);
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

  /**
   * Guarded generation entry (used by later phases and direct service
   * consumers): activation + credential + health + free-tier/paid-authorization
   * + model capability checks, then the adapter call.
   */
  async generate(input: {
    providerId: string;
    request: GenerationRequest;
    explicitProvider: boolean;
  }): Promise<GenerationResult> {
    const definition = providerDefinitionById(input.providerId);
    if (!definition) throw new Error(`Unknown provider "${input.providerId}"`);
    const adapter = this.requireAdapter(input.providerId);
    const secret = this.resolveSecret(input.providerId);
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
    try {
      const result = await adapter.generate(input.request, secret);
      this.health.recordSuccess(input.providerId);
      return result;
    } catch (error) {
      if (error instanceof ProviderError) {
        this.health.recordFailure(input.providerId, error);
      }
      throw error;
    }
  }

  private async summarize(definition: ProviderDefinition): Promise<ProviderSummary> {
    const secret = this.resolveSecret(definition.providerId);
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
      health: this.health.snapshot(definition.providerId),
      models: {
        total: models.length,
        freeTierEligible: models.filter((model) => model.freeTier === "free" || model.freeTier === "free-local").length,
        list: models,
      },
      quotaScope: { level: definition.quotaScope.level, description: definition.quotaScope.description },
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

  private async isEnabled(providerId: string): Promise<boolean> {
    const override = await this.activationStore.get(providerId);
    if (override) return override.enabled;
    return this.config.providers[providerId]?.enabled ?? false;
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

  private resolveSecret(providerId: string): AdapterSecret {
    return this.resolver.resolve(providerId);
  }

  private requireAdapter(providerId: string): AIProviderAdapter {
    const adapter = this.adapters.get(providerId);
    if (!adapter) throw new Error(`Unknown provider "${providerId}"`);
    return adapter;
  }
}

export { PaidExecutionBlockedError };
