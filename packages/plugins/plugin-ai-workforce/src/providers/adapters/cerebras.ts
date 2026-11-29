import { cerebrasDefinition } from "../definitions.js";
import { ProviderError } from "../errors.js";
import type { FetchLike } from "../http.js";
import { OpenAICompatibleAdapter } from "./openai-compatible.js";
import type { GenerationRequest } from "../types.js";

/**
 * Cerebras adapter (verified 2026-11-29: https://inference-docs.cerebras.ai).
 * OpenAI-compatible base with one verified model-level restriction enforced
 * BEFORE the request leaves: gpt-oss-120b rejects requests containing both
 * `tools` and `response_format` (documented incompatibility).
 *
 * PAID provider: excluded from automatic routing and unusable without an
 * explicit paid authorization — enforced by the eligibility machine and the
 * execution guard, not by this adapter; the adapter only translates wire
 * format (failures here can never bypass those layers).
 */
export class CerebrasAdapter extends OpenAICompatibleAdapter {
  constructor(options: { fetchImpl?: FetchLike } = {}) {
    super({ definition: cerebrasDefinition, fetchImpl: options.fetchImpl });
  }

  protected override buildBody(request: GenerationRequest, stream: boolean): Record<string, unknown> {
    if (
      request.model === "gpt-oss-120b" &&
      request.tools !== undefined &&
      request.tools.length > 0 &&
      request.structuredOutput !== undefined
    ) {
      throw new ProviderError(
        "cerebras: model gpt-oss-120b rejects requests combining tools and response_format (verified 2026-11-29)",
        { providerId: "cerebras", category: "invalid_request", retryable: false },
      );
    }
    return super.buildBody(request, stream);
  }
}

export function createCerebrasAdapter(fetchImpl?: FetchLike): CerebrasAdapter {
  return new CerebrasAdapter({ fetchImpl });
}
