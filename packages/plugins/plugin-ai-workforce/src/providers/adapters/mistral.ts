import { mistralDefinition } from "../definitions.js";
import type { FetchLike } from "../http.js";
import { OpenAICompatibleAdapter } from "./openai-compatible.js";

/**
 * Mistral adapter (verified 2026-11-29: https://docs.mistral.ai). The Mistral
 * API follows the same Chat Completions structure as OpenAI, with the same
 * tool-calling schema and streaming format
 * (https://docs.mistral.ai/resources/migration-guides).
 *
 * PAID provider: no free API tier exists (API keys require billing
 * activation) — excluded from automatic routing; explicit paid authorization
 * required, enforced by the eligibility machine and the execution guard.
 */
export class MistralAdapter extends OpenAICompatibleAdapter {
  constructor(options: { fetchImpl?: FetchLike } = {}) {
    super({ definition: mistralDefinition, fetchImpl: options.fetchImpl });
  }
}

export function createMistralAdapter(fetchImpl?: FetchLike): MistralAdapter {
  return new MistralAdapter({ fetchImpl });
}
