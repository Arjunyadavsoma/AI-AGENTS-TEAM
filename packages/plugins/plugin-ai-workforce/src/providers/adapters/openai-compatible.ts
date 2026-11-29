import { ProviderError } from "../errors.js";
import { ProviderHttpClient, type FetchLike } from "../http.js";
import type {
  AdapterSecret,
  AIProviderAdapter,
  GenerationRequest,
  GenerationResult,
  HealthReport,
  ModelInfo,
  ProviderDefinition,
  StreamEvent,
  ToolCall,
} from "../types.js";

/**
 * Base adapter for the six providers with verified OpenAI-compatible chat
 * completion APIs (Groq, OpenRouter, Cerebras, SambaNova, Mistral, Ollama).
 * Providers differ in verified facts (endpoints, quotas, models, restrictions)
 * — those live in their ProviderDefinition; provider-specific wire tweaks are
 * expressed through the options below instead of copying the adapter.
 */

export interface OpenAICompatibleAdapterOptions {
  definition: ProviderDefinition;
  /** Injectable fetch (tests; the worker passes ctx.http.fetch). */
  fetchImpl?: FetchLike;
  defaultTimeoutMs?: number;
  /**
   * Provider body tweaks applied to the serialized request (e.g. dropping
   * parameters a provider rejects). Must stay JSON-safe.
   */
  requestMutator?: (body: Record<string, unknown>) => Record<string, unknown>;
  /** Extra headers per request (e.g. OpenRouter attribution headers). */
  extraHeaders?: (secret: AdapterSecret) => Record<string, string>;
  /** Free-tier classification for discovered models (e.g. OpenRouter :free rule). */
  discoveredModelFreeTier?: (modelId: string) => ModelInfo["freeTier"];
}

const PROVIDER_TEXT = "Paperclip AI Workforce Platform";

export class OpenAICompatibleAdapter implements AIProviderAdapter {
  readonly definition: ProviderDefinition;
  protected readonly http: ProviderHttpClient;
  private readonly requestMutator?: (body: Record<string, unknown>) => Record<string, unknown>;
  private readonly extraHeaders?: (secret: AdapterSecret) => Record<string, string>;
  private readonly discoveredModelFreeTier?: (modelId: string) => ModelInfo["freeTier"];

  constructor(options: OpenAICompatibleAdapterOptions) {
    this.definition = options.definition;
    this.http = new ProviderHttpClient({
      providerId: options.definition.providerId,
      fetchImpl: options.fetchImpl,
      defaultTimeoutMs: options.defaultTimeoutMs,
    });
    this.requestMutator = options.requestMutator;
    this.extraHeaders = options.extraHeaders;
    this.discoveredModelFreeTier = options.discoveredModelFreeTier;
  }

  // ─── Generation ───────────────────────────────────────────────────────────

  async generate(request: GenerationRequest, secret: AdapterSecret): Promise<GenerationResult> {
    assertProviderSupports(this.definition, request);
    const response = await this.http.request({
      url: this.chatCompletionsUrl(),
      method: "POST",
      headers: this.headers(secret),
      body: JSON.stringify(this.buildBody(request, false)),
      timeoutMs: request.timeoutMs,
    });
    return parseOpenAiChatCompletion(this.definition.providerId, response.json());
  }

  async *generateStream(request: GenerationRequest, secret: AdapterSecret): AsyncIterable<StreamEvent> {
    assertProviderSupports(this.definition, request);
    const response = await this.http.requestStream({
      url: this.chatCompletionsUrl(),
      method: "POST",
      headers: { ...this.headers(secret), accept: "text/event-stream" },
      body: JSON.stringify(this.buildBody(request, true)),
      timeoutMs: request.timeoutMs,
    });
    let finishReason: import("../types.js").FinishReason = "stop";
    for await (const data of ProviderHttpClient.iterateSseData(response)) {
      if (data === "[DONE]") {
        yield { type: "done", finishReason };
        return;
      }
      let chunk: OpenAiStreamChunk;
      try {
        chunk = JSON.parse(data) as OpenAiStreamChunk;
      } catch {
        continue; // ignore malformed keep-alive payloads
      }
      const choice = chunk.choices?.[0];
      if (chunk.usage) {
        yield { type: "usage", usage: openAiUsageToTokenUsage(chunk.usage) };
      }
      if (!choice) continue;
      if (choice.finish_reason) finishReason = mapFinishReason(choice.finish_reason);
      const delta = choice.delta ?? {};
      if (typeof delta.content === "string" && delta.content !== "") {
        yield { type: "content-delta", text: delta.content };
      }
      for (const toolCall of delta.tool_calls ?? []) {
        yield {
          type: "tool-call-delta",
          index: toolCall.index ?? 0,
          id: toolCall.id,
          name: toolCall.function?.name,
          argumentsDelta: toolCall.function?.arguments,
        };
      }
    }
    yield { type: "done", finishReason };
  }

  // ─── Discovery and health ────────────────────────────────────────────────

  async listModels(secret: AdapterSecret): Promise<ModelInfo[]> {
    const response = await this.http.request({ url: this.modelsUrl(), method: "GET", headers: this.headers(secret) });
    return this.parseModelsResponse(response.json());
  }

  async checkHealth(secret: AdapterSecret): Promise<HealthReport> {
    const startedAt = Date.now();
    try {
      await this.http.request({ url: this.healthUrl(), method: "GET", headers: this.headers(secret), timeoutMs: 10_000 });
      return {
        ok: true,
        latencyMs: Date.now() - startedAt,
        checkedAt: new Date().toISOString(),
        // A successful authenticated call proves the credential valid; for
        // no-auth providers there is nothing to validate.
        credentialValid: true,
      };
    } catch (error) {
      if (error instanceof ProviderError) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          checkedAt: new Date().toISOString(),
          credentialValid: error.category === "auth" ? false : "unknown",
          detail: error.message,
        };
      }
      throw error;
    }
  }

  /** Overridable response parsing (Ollama's native /api/tags differs). */
  protected parseModelsResponse(json: unknown): ModelInfo[] {
    const payload = (json ?? {}) as { data?: Array<{ id?: string }> };
    const entries = Array.isArray(payload.data) ? payload.data : [];
    return entries
      .filter((entry): entry is { id: string } => typeof entry.id === "string" && entry.id !== "")
      .map((entry) => this.discoveredModel(entry.id));
  }

  protected discoveredModel(modelId: string): ModelInfo {
    return {
      providerId: this.definition.providerId,
      modelId,
      capabilities: {
        toolCalling: this.definition.capabilities.toolCalling,
        structuredOutput: this.definition.capabilities.structuredOutput,
        streaming: this.definition.capabilities.streaming,
        inputModalities: ["text"],
        outputModalities: ["text"],
      },
      freeTier: this.discoveredModelFreeTier?.(modelId) ?? this.definition.freeTierStatus,
      source: "discovered",
      verifiedAt: new Date().toISOString(),
    };
  }

  // ─── Wire format ─────────────────────────────────────────────────────────

  protected chatCompletionsUrl(): string {
    return joinUrl(this.definition.endpoints.apiBaseUrl, "/chat/completions");
  }

  protected modelsUrl(): string {
    return this.definition.endpoints.modelsUrl;
  }

  protected healthUrl(): string {
    return this.definition.endpoints.healthUrl;
  }

  protected headers(secret: AdapterSecret): Record<string, string> {
    if (this.definition.auth.type === "bearer") {
      if (!secret.secret) throw missingCredentialError(this.definition);
      return {
        "content-type": "application/json",
        authorization: `Bearer ${secret.secret}`,
        ...this.extraHeaders?.(secret),
      };
    }
    if (this.definition.auth.type === "x-goog-api-key") {
      if (!secret.secret) throw missingCredentialError(this.definition);
      return { "content-type": "application/json", "x-goog-api-key": secret.secret };
    }
    return { "content-type": "application/json", ...this.extraHeaders?.(secret) };
  }

  protected buildBody(request: GenerationRequest, stream: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: request.model,
      messages: request.messages.map(toOpenAiMessage),
      stream,
    };
    if (request.maxOutputTokens !== undefined) body.max_tokens = request.maxOutputTokens;
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.topP !== undefined) body.top_p = request.topP;
    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map((tool) => ({
        type: "function",
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      }));
      body.tool_choice = toOpenAiToolChoice(request.toolChoice ?? "auto");
    } else if (request.toolChoice === "none") {
      body.tool_choice = "none";
    }
    if (request.structuredOutput) {
      body.response_format = {
        type: "json_schema",
        json_schema: {
          name: request.structuredOutput.name ?? "response",
          schema: request.structuredOutput.schema,
          strict: true,
        },
      };
    }
    return this.requestMutator ? this.requestMutator(body) : body;
  }
}

// ─── Shared wire helpers ────────────────────────────────────────────────────

interface OpenAiMessage {
  role: string;
  content?: string;
  tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
}

function toOpenAiMessage(message: import("../types.js").GenerationMessage): OpenAiMessage {
  if (message.role === "tool") {
    return { role: "tool", tool_call_id: message.toolCallId ?? "", content: message.content };
  }
  if (message.role === "assistant" && message.toolCalls && message.toolCalls.length > 0) {
    return {
      role: "assistant",
      content: message.content || undefined,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments },
      })),
    };
  }
  return { role: message.role, content: message.content };
}

function toOpenAiToolChoice(choice: import("../types.js").ToolChoice): unknown {
  if (choice === "auto" || choice === "none" || choice === "required") return choice;
  return { type: "function", function: { name: choice.name } };
}

export function mapFinishReason(reason: string): import("../types.js").FinishReason {
  switch (reason) {
    case "stop":
      return "stop";
    case "tool_calls":
    case "function_call":
      return "tool_calls";
    case "length":
      return "length";
    case "content_filter":
    case "safety":
      return "content_filter";
    default:
      return "other";
  }
}

export function openAiUsageToTokenUsage(usage: {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}): import("../types.js").TokenUsage {
  return {
    inputTokens: usage.prompt_tokens ?? 0,
    outputTokens: usage.completion_tokens ?? 0,
    totalTokens: usage.total_tokens,
  };
}

export function parseOpenAiChatCompletion(providerId: string, json: unknown): GenerationResult {
  const payload = (json ?? {}) as {
    choices?: Array<{
      message?: {
        content?: string | null;
        tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
      };
      finish_reason?: string;
    }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  };
  const choice = payload.choices?.[0];
  const message = choice?.message ?? {};
  const toolCalls: ToolCall[] = (message.tool_calls ?? []).map((call, index) => ({
    id: call.id ?? `call_${index}`,
    name: call.function?.name ?? "",
    arguments: call.function?.arguments ?? "{}",
  }));
  return {
    content: message.content ?? "",
    toolCalls,
    usage: payload.usage ? openAiUsageToTokenUsage(payload.usage) : null,
    finishReason: choice?.finish_reason ? mapFinishReason(choice.finish_reason) : "stop",
  };
}

function assertProviderSupports(definition: ProviderDefinition, request: GenerationRequest): void {
  if (request.tools && request.tools.length > 0 && !definition.capabilities.toolCalling) {
    throw new ProviderError(`${definition.providerId}: tool calling requested but the provider does not support it`, {
      providerId: definition.providerId,
      category: "invalid_request",
      retryable: false,
    });
  }
  if (request.structuredOutput && !definition.capabilities.structuredOutput) {
    throw new ProviderError(`${definition.providerId}: structured output requested but the provider does not support it`, {
      providerId: definition.providerId,
      category: "invalid_request",
      retryable: false,
    });
  }
}

function missingCredentialError(definition: ProviderDefinition): ProviderError {
  return new ProviderError(
    `${definition.providerId}: no credential configured — set ${definition.auth.envVar} in the instance environment`,
    { providerId: definition.providerId, category: "auth", retryable: false },
  );
}

function joinUrl(base: string, path: string): string {
  if (path.startsWith("http://") || path.startsWith("https://")) return path;
  return base.replace(/\/+$/, "") + path;
}

// Internal stream chunk shape (subset of the OpenAI wire format).
interface OpenAiStreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}
