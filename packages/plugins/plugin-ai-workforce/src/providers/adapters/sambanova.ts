import { sambanovaDefinition } from "../definitions.js";
import type { FetchLike } from "../http.js";
import { OpenAICompatibleAdapter } from "./openai-compatible.js";

/**
 * SambaNova adapter (verified 2026-11-29: https://docs.sambanova.ai). The
 * verified API surface restrictions (n 1–8, penalties must be 0, no tools
 * with n>1, strict-mode not enforced on json_schema) are moot for this
 * adapter's request shape: it never sends n, penalties, or parallel
 * tool-call parameters. Genuine free tier verified — limits per account
 * (20 RPM / 20 RPD / 200K tokens/day on gpt-oss-120b and gemma-4-31B-it).
 */
export class SambaNovaAdapter extends OpenAICompatibleAdapter {
  constructor(options: { fetchImpl?: FetchLike } = {}) {
    super({ definition: sambanovaDefinition, fetchImpl: options.fetchImpl });
  }
}

export function createSambaNovaAdapter(fetchImpl?: FetchLike): SambaNovaAdapter {
  return new SambaNovaAdapter({ fetchImpl });
}
