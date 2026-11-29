import { groqDefinition } from "../definitions.js";
import type { FetchLike } from "../http.js";
import { OpenAICompatibleAdapter } from "./openai-compatible.js";

/**
 * Groq adapter. OpenAI-compatible base (verified 2026-11-29:
 * https://console.groq.com/docs/openai) with the organization-level quota
 * caveat carried in the definition. Unsupported OpenAI parameters are dropped:
 * Groq returns 400 for logprobs/top_logprobs/logit_bias and `name` on messages.
 */
export class GroqAdapter extends OpenAICompatibleAdapter {
  constructor(options: { fetchImpl?: FetchLike } = {}) {
    super({
      definition: groqDefinition,
      fetchImpl: options.fetchImpl,
      requestMutator: (body) => {
        const messages = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : [];
        return {
          ...body,
          // Groq rejects `name` on messages (documented incompatibility).
          messages: messages.map((message) => {
            const { name: _unsupported, ...rest } = message;
            return rest;
          }),
        };
      },
    });
  }
}

export function createGroqAdapter(fetchImpl?: FetchLike): GroqAdapter {
  return new GroqAdapter({ fetchImpl });
}
