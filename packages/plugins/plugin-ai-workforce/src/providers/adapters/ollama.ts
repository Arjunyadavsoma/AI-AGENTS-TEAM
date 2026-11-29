import { ollamaDefinition } from "../definitions.js";
import type { FetchLike } from "../http.js";
import { OpenAICompatibleAdapter } from "./openai-compatible.js";
import type { ModelInfo } from "../types.js";

/**
 * Ollama adapter — local/self-hosted (verified 2026-11-29:
 * https://docs.ollama.com/api/openai-compatibility.md). Chat runs on the
 * OpenAI-compatible /v1 endpoint; model discovery uses the native /api/tags
 * (the locally installed models) and health uses /api/version. No credential,
 * no cloud dependency, and never any assumption that a local endpoint is
 * reachable: the health gate decides.
 *
 * Documented OpenAI-compat restrictions applied: `tool_choice`, `logit_bias`,
 * `user` and `n` are unsupported on /v1/chat/completions — the unsupported
 * ones this request shape would send are dropped.
 */
export class OllamaAdapter extends OpenAICompatibleAdapter {
  constructor(options: { fetchImpl?: FetchLike } = {}) {
    super({
      definition: ollamaDefinition,
      fetchImpl: options.fetchImpl,
      requestMutator: (body) => {
        const { tool_choice: _unsupported, ...rest } = body;
        return rest;
      },
    });
  }

  /** Native /api/tags shape: { models: [{ name, ... }] }. */
  protected override parseModelsResponse(json: unknown): ModelInfo[] {
    const payload = (json ?? {}) as { models?: Array<{ name?: string }> };
    const entries = Array.isArray(payload.models) ? payload.models : [];
    return entries
      .filter((entry) => typeof entry.name === "string" && entry.name !== "")
      .map((entry) =>
        this.discoveredModel(entry.name!), // local usage is always free (free-local)
      );
  }
}

export function createOllamaAdapter(fetchImpl?: FetchLike): OllamaAdapter {
  return new OllamaAdapter({ fetchImpl });
}
