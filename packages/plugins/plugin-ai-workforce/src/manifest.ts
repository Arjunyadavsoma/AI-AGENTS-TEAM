import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

/**
 * Stable plugin ID used by host registration and namespacing.
 */
const PLUGIN_ID = "paperclip.ai-workforce";
const PLUGIN_VERSION = "0.3.0";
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
    "Platform services for the AI workforce. Phase 4 ships multi-credential provider access (host-vault secret references, quota pools, per-credential concurrency) and quota-aware routing with ten strategies, free-tier-only fallback, pre-request limit enforcement and routing analytics on top of the Phase 3 provider hub.",
  author: "AI Workforce Platform",
  categories: ["connector"],
  capabilities: ["ui.page.register", "http.outbound", "secrets.read-ref"],
  instanceConfigSchema: {
    type: "object",
    properties: {
      credentials: {
        type: "array",
        description:
          "Provider credentials. Each entry binds a host-vault secret reference to a provider and a quota pool; credentials sharing a pool share quota and never multiply capacity.",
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
              type: "object",
              description: "Bound in this UI as a vault secret reference (never a raw key value).",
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
    },
  },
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
    ],
  },
};

export default manifest;
