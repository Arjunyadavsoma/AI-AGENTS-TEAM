import type { ModelOverride } from "../config/schema.js";
import { ModelNotFoundError, CapabilityNotSupportedError } from "./registry-errors.js";
import type { ModelInfo, ProviderDefinition } from "./types.js";

/**
 * Centralized model registry (spec section 5): verified snapshots from the
 * provider definitions, layered with runtime discovery and configured
 * overrides. Free-tier status is never hardcoded permanently — discovered
 * models carry the provider's current classification, and overrides can pin
 * or correct any field.
 */
export class ModelRegistry {
  private readonly snapshotModels = new Map<string, Map<string, ModelInfo>>();
  private readonly discoveredModels = new Map<string, Map<string, ModelInfo>>();
  private readonly overrideModels = new Map<string, Map<string, ModelOverride>>();

  constructor(definitions: readonly ProviderDefinition[]) {
    for (const definition of definitions) {
      const perProvider = new Map<string, ModelInfo>();
      for (const model of definition.defaultModels) {
        perProvider.set(model.modelId, model);
      }
      this.snapshotModels.set(definition.providerId, perProvider);
    }
  }

  /** Replaces the discovered models for a provider (snapshots/overrides kept). */
  registerDiscovered(providerId: string, models: ModelInfo[]): void {
    const perProvider = new Map<string, ModelInfo>();
    for (const model of models) perProvider.set(model.modelId, model);
    this.discoveredModels.set(providerId, perProvider);
  }

  /** Applies configured model overrides (per-provider map of modelId -> override). */
  applyOverrides(providerId: string, overrides: readonly ModelOverride[]): void {
    const perProvider = this.overrideModels.get(providerId) ?? new Map<string, ModelOverride>();
    for (const override of overrides) perProvider.set(override.modelId, override);
    this.overrideModels.set(providerId, perProvider);
  }

  list(providerId: string): ModelInfo[] {
    const merged = new Map<string, ModelInfo>();
    const discovered = this.discoveredModels.get(providerId);
    if (discovered) {
      for (const model of discovered.values()) merged.set(model.modelId, model);
    }
    const snapshots = this.snapshotModels.get(providerId);
    if (snapshots) {
      for (const model of snapshots.values()) merged.set(model.modelId, model);
    }
    const overrides = this.overrideModels.get(providerId);
    if (overrides) {
      for (const [modelId, override] of overrides) {
        const existing = merged.get(modelId);
        merged.set(modelId, applyOverride(existing, providerId, modelId, override));
      }
    }
    return [...merged.values()].sort((a, b) => a.modelId.localeCompare(b.modelId));
  }

  lookup(providerId: string, modelId: string): ModelInfo | null {
    return this.list(providerId).find((model) => model.modelId === modelId) ?? null;
  }

  /** Throws a clear error naming the model and the provider's available models. */
  requireModel(providerId: string, modelId: string): ModelInfo {
    const model = this.lookup(providerId, modelId);
    if (!model) {
      const available = this.list(providerId).map((entry) => entry.modelId);
      throw new ModelNotFoundError(providerId, modelId, available);
    }
    return model;
  }

  /** Throws when the model does not support a requested capability. */
  requireCapabilities(
    providerId: string,
    modelId: string,
    requirement: { toolCalling?: boolean; structuredOutput?: boolean; streaming?: boolean },
  ): void {
    const model = this.requireModel(providerId, modelId);
    const missing: string[] = [];
    if (requirement.toolCalling && !model.capabilities.toolCalling) missing.push("tool calling");
    if (requirement.structuredOutput && !model.capabilities.structuredOutput) missing.push("structured output");
    if (requirement.streaming && !model.capabilities.streaming) missing.push("streaming");
    if (missing.length > 0) {
      throw new CapabilityNotSupportedError(providerId, modelId, missing);
    }
  }

  /**
   * Free-tier eligibility of a specific model under the zero-cost policy.
   * Only verified 'free' or 'free-local' counts; 'unknown' models (e.g.
   * unverified free-tier status) are NOT eligible — the conservative
   * fail-closed direction.
   */
  isFreeTierEligible(providerId: string, modelId: string): boolean {
    const model = this.lookup(providerId, modelId);
    return model !== null && (model.freeTier === "free" || model.freeTier === "free-local");
  }
}

function applyOverride(existing: ModelInfo | undefined, providerId: string, modelId: string, override: ModelOverride): ModelInfo {
  if (existing) {
    return {
      ...existing,
      displayName: override.displayName ?? existing.displayName,
      contextWindow: override.contextWindow ?? existing.contextWindow,
      capabilities: {
        ...existing.capabilities,
        toolCalling: override.toolCalling ?? existing.capabilities.toolCalling,
        structuredOutput: override.structuredOutput ?? existing.capabilities.structuredOutput,
        streaming: override.streaming ?? existing.capabilities.streaming,
      },
      freeTier: override.freeTier ?? existing.freeTier,
      source: "override",
      note: override.note ?? existing.note,
    };
  }
  // Override for a model the snapshots/discovery do not know: create a
  // conservative entry (capabilities default to unsupported).
  return {
    providerId,
    modelId,
    displayName: override.displayName,
    contextWindow: override.contextWindow,
    capabilities: {
      toolCalling: override.toolCalling ?? false,
      structuredOutput: override.structuredOutput ?? false,
      streaming: override.streaming ?? false,
      inputModalities: ["text"],
      outputModalities: ["text"],
    },
    freeTier: override.freeTier ?? "unknown",
    source: "override",
    note: override.note,
  };
}
