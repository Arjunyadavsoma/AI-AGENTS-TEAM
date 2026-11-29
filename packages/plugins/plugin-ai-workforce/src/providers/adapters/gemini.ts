import { geminiDefinition } from "../definitions.js";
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
  TokenUsage,
  ToolCall,
} from "../types.js";

/**
 * Gemini adapter over Google's native Generative Language API
 * (generateContent / streamGenerateContent / models list), verified 2026-11-29
 * against https://aistudio.google.com/docs. The native API is used — not the
 * OpenAI-compatible bridge — because structured output (responseSchema) and
 * function declarations are first-class here, and because Gemini's free-tier
 * data-use terms (content used to improve products, human reviewers) make it
 * the provider whose classification gate matters most: the Phase 1 matrix
 * restricts Gemini Free to public-tier content.
 */

interface GeminiPart {
  text?: string;
  functionCall?: { name: string; args: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
}

export class GeminiAdapter implements AIProviderAdapter {
  readonly definition: ProviderDefinition;
  private readonly http: ProviderHttpClient;

  constructor(options: { fetchImpl?: FetchLike } = {}) {
    this.definition = geminiDefinition;
    this.http = new ProviderHttpClient({
      providerId: geminiDefinition.providerId,
      fetchImpl: options.fetchImpl,
    });
  }

  async generate(request: GenerationRequest, secret: AdapterSecret): Promise<GenerationResult> {
    this.assertSupports(request);
    const response = await this.http.request({
      url: this.generateUrl(request.model, false),
      method: "POST",
      headers: this.headers(secret),
      body: JSON.stringify(this.buildBody(request)),
      timeoutMs: request.timeoutMs,
    });
    return this.parseGenerateResponse(response.json());
  }

  async *generateStream(request: GenerationRequest, secret: AdapterSecret): AsyncIterable<StreamEvent> {
    this.assertSupports(request);
    const response = await this.http.requestStream({
      url: this.generateUrl(request.model, true),
      method: "POST",
      headers: { ...this.headers(secret), accept: "text/event-stream" },
      body: JSON.stringify(this.buildBody(request)),
      timeoutMs: request.timeoutMs,
    });
    let finishReason: import("../types.js").FinishReason = "stop";
    for await (const data of ProviderHttpClient.iterateSseData(response)) {
      if (data === "[DONE]") {
        yield { type: "done", finishReason };
        return;
      }
      let chunk: { candidates?: GeminiCandidate[]; usageMetadata?: GeminiUsageMetadata };
      try {
        chunk = JSON.parse(data) as typeof chunk;
      } catch {
        continue;
      }
      if (chunk.usageMetadata) {
        yield { type: "usage", usage: geminiUsageToTokenUsage(chunk.usageMetadata) };
      }
      const candidate = chunk.candidates?.[0];
      if (!candidate) continue;
      if (candidate.finishReason) finishReason = mapGeminiFinishReason(candidate.finishReason);
      let toolCallIndex = 0;
      for (const part of candidate.content?.parts ?? []) {
        if (typeof part.text === "string" && part.text !== "") {
          yield { type: "content-delta", text: part.text };
        }
        if (part.functionCall) {
          yield {
            type: "tool-call-delta",
            index: toolCallIndex,
            id: `call_${toolCallIndex}`,
            name: part.functionCall.name,
            argumentsDelta: JSON.stringify(part.functionCall.args ?? {}),
          };
          toolCallIndex += 1;
        }
      }
    }
    yield { type: "done", finishReason };
  }

  async listModels(secret: AdapterSecret): Promise<ModelInfo[]> {
    const response = await this.http.request({ url: this.modelsUrl(), method: "GET", headers: this.headers(secret) });
    const payload = (response.json() ?? {}) as {
      models?: Array<{ name?: string; displayName?: string; inputTokenLimit?: number; outputTokenLimit?: number }>;
    };
    return (payload.models ?? [])
      .filter((model) => typeof model.name === "string" && model.name !== "")
      .map((model) => {
        const modelId = model.name!.replace(/^models\//, "");
        return {
          providerId: geminiDefinition.providerId,
          modelId,
          displayName: model.displayName,
          contextWindow: model.inputTokenLimit,
          maxOutputTokens: model.outputTokenLimit,
          capabilities: {
            toolCalling: geminiDefinition.capabilities.toolCalling,
            structuredOutput: geminiDefinition.capabilities.structuredOutput,
            streaming: geminiDefinition.capabilities.streaming,
            inputModalities: ["text"],
            outputModalities: ["text"],
          },
          // The free-tier model list is verified per model; discovery carries
          // the verified classification rule (see definitions notes).
          freeTier: classifyGeminiModel(modelId),
          source: "discovered" as const,
          verifiedAt: new Date().toISOString(),
        };
      });
  }

  async checkHealth(secret: AdapterSecret): Promise<HealthReport> {
    const startedAt = Date.now();
    try {
      await this.http.request({ url: this.modelsUrl(), method: "GET", headers: this.headers(secret), timeoutMs: 10_000 });
      return {
        ok: true,
        latencyMs: Date.now() - startedAt,
        checkedAt: new Date().toISOString(),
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

  // ─── Wire format ─────────────────────────────────────────────────────────

  private generateUrl(model: string, stream: boolean): string {
    const method = stream ? "streamGenerateContent?alt=sse" : "generateContent";
    return `${this.definition.endpoints.apiBaseUrl}/models/${encodeURIComponent(model)}:${method}`;
  }

  private modelsUrl(): string {
    return this.definition.endpoints.modelsUrl;
  }

  private headers(secret: AdapterSecret): Record<string, string> {
    if (!secret.secret) {
      throw new ProviderError(
        `gemini: no credential configured — set ${geminiDefinition.auth.envVar} in the instance environment`,
        { providerId: "gemini", category: "auth", retryable: false },
      );
    }
    return { "content-type": "application/json", "x-goog-api-key": secret.secret };
  }

  private buildBody(request: GenerationRequest): Record<string, unknown> {
    const contents: Array<{ role: "user" | "model"; parts: GeminiPart[] }> = [];
    const functionDeclarations: Array<Record<string, unknown>> = [];
    const systemParts: string[] = [];

    if (request.tools) {
      for (const tool of request.tools) {
        functionDeclarations.push({ name: tool.name, description: tool.description, parameters: tool.parameters });
      }
    }

    for (const message of request.messages) {
      if (message.role === "system") {
        systemParts.push(message.content);
        continue;
      }
      if (message.role === "user") {
        contents.push({ role: "user", parts: [{ text: message.content }] });
        continue;
      }
      if (message.role === "assistant") {
        const parts: GeminiPart[] = [];
        if (message.content !== "") parts.push({ text: message.content });
        for (const call of message.toolCalls ?? []) {
          parts.push({ functionCall: { name: call.name, args: safeJsonParse(call.arguments) } });
        }
        contents.push({ role: "model", parts });
        continue;
      }
      // tool result
      contents.push({
        role: "user",
        parts: [
          {
            functionResponse: {
              name: message.toolName ?? "",
              response: { result: safeJsonParse(message.content) },
            },
          },
        ],
      });
    }

    const body: Record<string, unknown> = { contents };
    if (systemParts.length > 0) {
      body.systemInstruction = { parts: [{ text: systemParts.join("\n\n") }] };
    }
    if (functionDeclarations.length > 0) {
      body.tools = [{ functionDeclarations }];
      body.toolConfig = { functionCallingConfig: { mode: "AUTO" } };
      if (request.toolChoice === "none") {
        body.toolConfig = { functionCallingConfig: { mode: "NONE" } };
      } else if (request.toolChoice === "required") {
        body.toolConfig = { functionCallingConfig: { mode: "ANY" } };
      } else if (typeof request.toolChoice === "object" && request.toolChoice.type === "tool") {
        body.toolConfig = {
          functionCallingConfig: { mode: "ANY", allowedFunctionNames: [request.toolChoice.name] },
        };
      }
    }
    const generationConfig: Record<string, unknown> = {};
    if (request.maxOutputTokens !== undefined) generationConfig.maxOutputTokens = request.maxOutputTokens;
    if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
    if (request.topP !== undefined) generationConfig.topP = request.topP;
    if (request.structuredOutput) {
      generationConfig.responseMimeType = "application/json";
      generationConfig.responseSchema = sanitizeGeminiSchema(request.structuredOutput.schema);
    }
    if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig;
    return body;
  }

  private parseGenerateResponse(json: unknown): GenerationResult {
    const payload = (json ?? {}) as {
      candidates?: GeminiCandidate[];
      usageMetadata?: GeminiUsageMetadata;
    };
    const candidate = payload.candidates?.[0];
    const parts = candidate?.content?.parts ?? [];
    let content = "";
    const toolCalls: ToolCall[] = [];
    for (const part of parts) {
      if (typeof part.text === "string") content += part.text;
      if (part.functionCall) {
        toolCalls.push({
          id: `call_${toolCalls.length}`,
          name: part.functionCall.name,
          arguments: JSON.stringify(part.functionCall.args ?? {}),
        });
      }
    }
    return {
      content,
      toolCalls,
      usage: payload.usageMetadata ? geminiUsageToTokenUsage(payload.usageMetadata) : null,
      finishReason: candidate?.finishReason ? mapGeminiFinishReason(candidate.finishReason) : "stop",
    };
  }

  private assertSupports(request: GenerationRequest): void {
    if (request.tools && request.tools.length > 0 && !this.definition.capabilities.toolCalling) {
      throw new ProviderError("gemini: tool calling not supported", {
        providerId: "gemini",
        category: "invalid_request",
        retryable: false,
      });
    }
    if (request.structuredOutput && !this.definition.capabilities.structuredOutput) {
      throw new ProviderError("gemini: structured output not supported", {
        providerId: "gemini",
        category: "invalid_request",
        retryable: false,
      });
    }
  }
}

interface GeminiCandidate {
  content?: { parts?: GeminiPart[] };
  finishReason?: string;
}

interface GeminiUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
}

function geminiUsageToTokenUsage(metadata: GeminiUsageMetadata): TokenUsage {
  return {
    inputTokens: metadata.promptTokenCount ?? 0,
    outputTokens: metadata.candidatesTokenCount ?? 0,
    totalTokens: metadata.totalTokenCount,
  };
}

function mapGeminiFinishReason(reason: string): import("../types.js").FinishReason {
  switch (reason) {
    case "STOP":
      return "stop";
    case "MAX_TOKENS":
      return "length";
    case "SAFETY":
    case "RECITATION":
    case "PROHIBITED_CONTENT":
      return "content_filter";
    default:
      return "other";
  }
}

/**
 * Free-tier classification for discovered Gemini models, per the verified
 * pricing page (2026-11-29): the listed free-tier models are eligible; new or
 * unknown model ids stay "unknown" — never assumed free.
 */
function classifyGeminiModel(modelId: string): ModelInfo["freeTier"] {
  const verifiedFree = new Set([
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
    "gemini-3.6-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
  ]);
  if (verifiedFree.has(modelId)) return "free";
  if (/^(gemini-4)-(carbon|argon|neon)/.test(modelId)) return "paid";
  return "unknown";
}

/**
 * Gemini's structured output implements a JSON-Schema subset (verified
 * 2026-11-29): unsupported keywords are dropped instead of rejected, and
 * oversized/unenforced constraints are documented in definitions notes.
 */
export function sanitizeGeminiSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const unsupported = new Set(["minLength", "maxLength", "uniqueItems", "minProperties", "maxProperties", "format"]);
  if (Array.isArray(schema)) {
    return schema.map((entry) =>
      entry !== null && typeof entry === "object" ? sanitizeGeminiSchema(entry as Record<string, unknown>) : entry,
    ) as unknown as Record<string, unknown>;
  }
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (unsupported.has(key)) continue;
    if (key === "properties" && value !== null && typeof value === "object") {
      const nested: Record<string, unknown> = {};
      for (const [name, property] of Object.entries(value as Record<string, unknown>)) {
        nested[name] =
          property !== null && typeof property === "object"
            ? sanitizeGeminiSchema(property as Record<string, unknown>)
            : property;
      }
      result[key] = nested;
      continue;
    }
    if (key === "items" && value !== null && typeof value === "object") {
      result[key] = sanitizeGeminiSchema(value as Record<string, unknown>);
      continue;
    }
    result[key] = value;
  }
  return result;
}

function safeJsonParse(text: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { value: parsed };
  } catch {
    return { raw: text };
  }
}

export function createGeminiAdapter(fetchImpl?: FetchLike): GeminiAdapter {
  return new GeminiAdapter({ fetchImpl });
}
