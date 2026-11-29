/**
 * Unified provider interface (Phase 3, spec section 4). One contract over
 * heterogeneous provider APIs: what every adapter must expose, what requests
 * may ask for, and what every response, error and model description looks
 * like. Adapters translate to/from their provider's native wire format and
 * never report capabilities the provider does not actually support.
 */

export type ProviderId = string;

// ─── Generation requests ─────────────────────────────────────────────────────

export interface ToolCall {
  id: string;
  name: string;
  /** JSON-encoded argument string (text, because streams deliver partial JSON). */
  arguments: string;
}

export interface GenerationMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** For role "assistant": tool calls the assistant made in this turn. */
  toolCalls?: ToolCall[];
  /** For role "tool": the tool's name (Gemini's native API requires it). */
  toolName?: string;
  /** For role "tool": the id of the tool call this result responds to. */
  toolCallId?: string;
}

export interface ToolDeclaration {
  name: string;
  description: string;
  /** JSON Schema describing the tool's parameters. */
  parameters: Record<string, unknown>;
}

export type ToolChoice = "auto" | "none" | "required" | { type: "tool"; name: string };

export interface StructuredOutputRequest {
  /** JSON Schema for the expected output. */
  schema: Record<string, unknown>;
  /** Optional schema name (required by some providers). */
  name?: string;
}

export interface GenerationRequest {
  model: string;
  messages: GenerationMessage[];
  tools?: ToolDeclaration[];
  toolChoice?: ToolChoice;
  structuredOutput?: StructuredOutputRequest;
  maxOutputTokens?: number;
  temperature?: number;
  topP?: number;
  timeoutMs?: number;
}

// ─── Generation results ─────────────────────────────────────────────────────

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens?: number;
}

export type FinishReason = "stop" | "tool_calls" | "length" | "content_filter" | "other";

export interface GenerationResult {
  content: string;
  toolCalls: ToolCall[];
  usage: TokenUsage | null;
  finishReason: FinishReason;
}

export type StreamEvent =
  | { type: "content-delta"; text: string }
  | { type: "tool-call-delta"; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { type: "usage"; usage: TokenUsage }
  | { type: "done"; finishReason: FinishReason };

// ─── Models and capabilities ───────────────────────────────────────────────

export interface ModelCapabilities {
  toolCalling: boolean;
  structuredOutput: boolean;
  streaming: boolean;
  inputModalities: string[];
  outputModalities: string[];
}

export interface ModelInfo {
  providerId: string;
  modelId: string;
  displayName?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  capabilities: ModelCapabilities;
  freeTier: "free" | "free-local" | "paid" | "unknown";
  source: "snapshot" | "discovered" | "override";
  verifiedAt?: string;
  sourceUrl?: string;
  note?: string;
}

export interface ProviderCapabilities {
  generation: boolean;
  streaming: boolean;
  toolCalling: boolean;
  structuredOutput: boolean;
  modelDiscovery: boolean;
  /** Embeddings ride the separate approved embedding architecture (Phase 5), gated by data classification. */
  embeddings: boolean;
  healthCheck: boolean;
}

// ─── Provider definitions (verified facts) ─────────────────────────────────

export interface QuotaScopeInfo {
  level: "organization" | "account" | "project" | "key" | "local";
  description: string;
  sourceUrl: string;
}

export interface DataUseTermsInfo {
  trainsOnContent: boolean | "unknown";
  summary: string;
  sourceUrl: string;
}

/**
 * Structured, PUBLISHED quota numbers (Phase 4 quota ledger). Only numbers the
 * official docs actually publish appear here; anything absent is UNKNOWN and
 * is enforced at runtime via 429 handling, never guessed or assumed.
 */
export interface QuotaLimits {
  requestsPerMinute?: number;
  requestsPerDay?: number;
  tokensPerMinute?: number;
  tokensPerDay?: number;
  /** Which requests the published limits apply to (free-tier models, all models…). */
  appliesTo: "free-tier-models" | "all-models";
  /** Why these numbers (verification note). */
  note: string;
  sourceUrl: string;
}

export interface ProviderVerification {
  /** Date the provider facts were verified against the source URLs. */
  verifiedAt: string;
  sourceUrls: string[];
  notes?: string[];
}

export interface ProviderDefinition {
  providerId: string;
  displayName: string;
  credentialClass: "free" | "free-local" | "paid";
  freeTierStatus: "free" | "free-local" | "paid" | "unknown";
  auth: { type: "bearer" | "x-goog-api-key" | "none"; envVar?: string };
  endpoints: {
    /** API base URL (OpenAI-compatible base or native API base). */
    apiBaseUrl: string;
    /** Path (or absolute URL) used to list models. */
    modelsUrl: string;
    /** Path (or absolute URL) used for health checks. */
    healthUrl: string;
    /** Official documentation entry point. */
    docsUrl: string;
  };
  capabilities: ProviderCapabilities;
  quotaScope: QuotaScopeInfo;
  /** Structured published quota numbers for the Phase 4 ledger (null/absent = UNKNOWN, runtime-enforced). */
  quotaLimits?: QuotaLimits;
  dataUseTerms: DataUseTermsInfo;
  paymentRequired: boolean;
  verification: ProviderVerification;
  /** Verified model snapshots; the registry layers discovery and overrides on top. */
  defaultModels: ModelInfo[];
  notes?: string[];
}

// ─── Health ─────────────────────────────────────────────────────────────────

export interface HealthReport {
  ok: boolean;
  latencyMs: number;
  checkedAt: string;
  /** false = invalid/unconfigured credential, true = validated, "unknown" = not checked. */
  credentialValid: boolean | "unknown";
  detail?: string;
}

// ─── Adapter contract ──────────────────────────────────────────────────────

export interface AdapterSecret {
  providerId: string;
  /** Human-readable reference (e.g. "env:GROQ_API_KEY") — never the secret itself. */
  reference: string;
  /** Masked preview safe for display, e.g. "gsk_…9f2c". */
  maskedPreview: string | null;
  /** The actual key, present only when configured; adapters use it at execution time only and never log it. */
  secret?: string;
}

/**
 * The unified provider adapter. Credentials are passed per call — adapters
 * never store them. Errors are normalized to ProviderError; unsupported
 * capability requests are rejected before any network call.
 */
export interface AIProviderAdapter {
  readonly definition: ProviderDefinition;
  generate(request: GenerationRequest, secret: AdapterSecret): Promise<GenerationResult>;
  generateStream(request: GenerationRequest, secret: AdapterSecret): AsyncIterable<StreamEvent>;
  listModels(secret: AdapterSecret): Promise<ModelInfo[]>;
  checkHealth(secret: AdapterSecret): Promise<HealthReport>;
}
