import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

/**
 * Stable plugin ID used by host registration and namespacing.
 */
const PLUGIN_ID = "paperclip.ai-workforce";
const PLUGIN_VERSION = "0.6.0";
// Host rule (validated at install): a page slot's routePath is a lowercase
// single-segment slug (letters, numbers, hyphens). The page renders at
// /<companyPrefix>/provider-hub.
const PROVIDER_HUB_ROUTE = "provider-hub";

/**
 * Phase 4 manifest: the Provider Hub page, outbound HTTP for provider calls
 * (host-enforced via ctx.http.fetch), and secret-REFERENCE resolution through
 * the host vault (ctx.secrets under `secrets.read-ref` — the plugin resolves
 * operator-bound secret_refs at runtime; raw values never enter the plugin).
 *
 * The operator's plugin configuration (configSchema below) carries credential
 * bindings (secret_ref vault references, grouped into quota pools) and the
 * routing section (strategy, weights, priorities, concurrency caps).
 */
const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: PLUGIN_VERSION,
  displayName: "AI Workforce Platform",
  description:
    "Platform services for the AI workforce. Phase 9 ships the API Key Vault (company settings page over the host's AES-256-GCM secret vault: add, test, rotate and delete provider credentials with masked previews only) plus multi-credential quota-aware routing (Phase 4), classified shared memory (Phase 5), research with citation integrity (Phase 6), the admission-gated workforce (Phase 7) and the approval center (Phase 8).",
  author: "AI Workforce Platform",
  categories: ["connector"],
  capabilities: ["ui.page.register", "http.outbound", "secrets.read-ref", "instance.settings.register", "agent.tools.register", "jobs.schedule"],
  instanceConfigSchema: {
    type: "object",
    properties: {
      credentials: {
        type: "array",
        description:
          "Provider credentials. Each entry binds a host-vault secret reference to a provider and a quota pool; credentials sharing a pool share quota and never multiply capacity. Manage them from Settings → AI Providers → API Key Vault.",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "Stable credential id, unique per provider" },
            providerId: {
              type: "string",
              description: "One of: groq, gemini, openrouter, cerebras, sambanova, mistral",
            },
            label: { type: "string", description: "Human label (e.g. 'Groq — work account')" },
            poolId: {
              type: "string",
              description:
                "Quota pool. Credentials from the SAME organization/project/account MUST share a poolId (shared limits). Separate accounts use separate poolIds.",
            },
            secretRef: {
              type: "string",
              format: "secret-ref",
              description: "Host-vault secret reference (bound in the API Key Vault; never a raw key value).",
            },
            enabled: { type: "boolean" },
          },
          required: ["id", "providerId", "secretRef"],
        },
      },
      routing: {
        type: "object",
        description: "Automatic routing (free-tier only; paid providers are never automatic).",
        properties: {
          strategy: {
            type: "string",
            description: "free-first (default), local-first, round-robin, weighted, priority, capability, latency, least-used, most-quota, explicit",
          },
          weights: {
            type: "object",
            description: "Per-provider weights for the weighted strategy (providerId -> number).",
          },
          priorities: {
            type: "object",
            description: "Per-provider priorities for the priority strategy (lower first).",
          },
          maxConcurrentPerCredential: { type: "number" },
          maxConcurrentPerPool: { type: "number" },
          maxCandidates: { type: "number", description: "Fallback chain length (default 3)." },
        },
      },
      approvals: {
        type: "object",
        description: "Approval center. The signing secret signs the audit hash chain and file seal.",
        properties: {
          signingSecretRef: {
            type: "string",
            format: "secret-ref",
            description: "Host-vault secret reference holding the approval signing secret (bind in Settings; never a raw value).",
          },
        },
      },
    },
  },
  tools: [
    {
      name: "workforce_delegate_task",
      displayName: "Delegate task to AI Workforce",
      description:
        "Delegate a task to the AI Workforce: routed to the department that owns the required capabilities, executed through admission gates (tool scope, per-agent concurrency, per-task budget, idempotency ledger) with real free-tier-only generation. Returns the task id and routing decision.",
      parametersSchema: {
        type: "object",
        properties: {
          title: { type: "string", description: "Short task title" },
          description: { type: "string", description: "What needs to be done (the more context, the better the routing)" },
          requiredCapabilities: {
            type: "array",
            items: { type: "string" },
            description: "Optional explicit capabilities (e.g. research, generation, memory-read, memory-write, or department keywords)",
          },
          departmentHint: { type: "string", description: "Optional department (research, engineering, quality, data, documentation, coordination)" },
        },
        required: ["title", "description"],
      },
    },
    {
      name: "workforce_task_status",
      displayName: "AI Workforce task status",
      description: "Returns this company's workforce tasks with status, agent and budget usage — real recorded state only.",
      parametersSchema: { type: "object", properties: {} },
    },
    {
      name: "workforce_research",
      displayName: "Research with citations",
      description:
        "Run a research query through the workforce's research infrastructure (SSRF-guarded retrieval, verbatim-offset citations, duplicate collapse). Returns the report with per-claim verification labels.",
      parametersSchema: {
        type: "object",
        properties: { query: { type: "string", description: "Research question" } },
        required: ["query"],
      },
    },
    {
      name: "workforce_memory_remember",
      displayName: "Remember in shared memory",
      description:
        "Store a note in the company's shared memory (classification gate applies before any embedding; keyword fallback when no approved embedding provider is configured). Agent-scoped and company-isolated.",
      parametersSchema: {
        type: "object",
        properties: {
          content: { type: "string", description: "The note to remember" },
          labeledTier: { type: "string", description: "Optional classification label: public, internal, confidential, restricted" },
        },
        required: ["content"],
      },
    },
    {
      name: "workforce_memory_recall",
      displayName: "Recall from shared memory",
      description: "Search the company's shared memory (hybrid vector + keyword; company-isolated). Returns matched records with relevance scores.",
      parametersSchema: {
        type: "object",
        properties: { query: { type: "string", description: "What to recall" } },
        required: ["query"],
      },
    },
    {
      name: "workforce_dev_workflow",
      displayName: "Run autonomous development workflow",
      description:
        "Run the full development lifecycle for one approved task: capability-routed plan, concurrent role-assigned subtasks through the workforce, verification (pending-executor until an executor is configured), review, and a reviewable change set. Merge/publish is approval-gated — the workflow never merges by itself.",
      parametersSchema: {
        type: "object",
        properties: {
          title: { type: "string", description: "Development task title" },
          description: { type: "string", description: "What to build or change" },
          contextNotes: { type: "string", description: "Optional repository context for planning" },
          requestPublishApproval: { type: "boolean", description: "Create the approval request for merge/publish (default true)" },
        },
        required: ["title", "description"],
      },
    },
  ],
  jobs: [
    {
      jobKey: "queue-drain",
      displayName: "Durable task queue drain",
      description: "Drains due tasks from the persistent task queue (retry with backoff, dead-letter handling, lease expiry).",
      schedule: "*/5 * * * *",
    },
    {
      jobKey: "memory-reembed",
      displayName: "Memory re-embedding batch",
      description: "Re-embeds memory records whose embedding model drifted from the active approved provider.",
      schedule: "17 * * * *",
    },
  ],
  entrypoints: {
    worker: "./dist/worker.js",
    ui: "./dist/ui",
  },
  ui: {
    slots: [
      {
        type: "page",
        id: "awp-provider-hub",
        displayName: "Provider Hub",
        exportName: "ProviderHubPage",
        routePath: PROVIDER_HUB_ROUTE,
      },
      {
        type: "companySettingsPage",
        id: "awp-api-key-vault",
        displayName: "API Key Vault",
        exportName: "ApiKeyVaultPage",
        routePath: "api-key-vault",
      },
      {
        type: "page",
        id: "awp-operations",
        displayName: "Operations",
        exportName: "OperationsPage",
        routePath: "operations",
      },
    ],
  },
};

export default manifest;
