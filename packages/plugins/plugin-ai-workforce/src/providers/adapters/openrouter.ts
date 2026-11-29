import { openrouterDefinition } from "../definitions.js";
import type { FetchLike } from "../http.js";
import { OpenAICompatibleAdapter } from "./openai-compatible.js";

/**
 * OpenRouter adapter (verified 2026-11-29: https://openrouter.ai/docs).
 * Free-tier eligibility is MODEL-LEVEL: only `:free`-suffixed catalog entries
 * are free (20 RPM / 50 RPD without purchased credits, 1000 RPD with ≥10
 * credits; account-level). Discovered models carry that rule so the registry
 * can gate routing — a model that is free today is never assumed free forever.
 */
export class OpenRouterAdapter extends OpenAICompatibleAdapter {
  constructor(options: { fetchImpl?: FetchLike } = {}) {
    super({
      definition: openrouterDefinition,
      fetchImpl: options.fetchImpl,
      extraHeaders: () => ({ "x-title": "Paperclip AI Workforce Platform" }),
      discoveredModelFreeTier: (modelId) => (modelId.endsWith(":free") ? "free" : "paid"),
    });
  }
}

export function createOpenRouterAdapter(fetchImpl?: FetchLike): OpenRouterAdapter {
  return new OpenRouterAdapter({ fetchImpl });
}
