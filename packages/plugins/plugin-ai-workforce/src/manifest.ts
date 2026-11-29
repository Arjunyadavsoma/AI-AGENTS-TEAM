import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

/**
 * Stable plugin ID used by host registration and namespacing.
 */
const PLUGIN_ID = "paperclip.ai-workforce";
const PLUGIN_VERSION = "0.2.1";
// Host rule (validated at install): a page slot's routePath is a lowercase
// single-segment slug (letters, numbers, hyphens). The page renders at
// /<companyPrefix>/provider-hub.
const PROVIDER_HUB_ROUTE = "provider-hub";

/**
 * Phase 3 manifest: the Provider Hub registers a page (the admin UI) and uses
 * outbound HTTP for provider calls (host-enforced via ctx.http.fetch). Still
 * no agent tools, apps or jobs — later phases declare exactly what they
 * implement.
 */
const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: PLUGIN_VERSION,
  displayName: "AI Workforce Platform",
  description:
    "Platform services for the AI workforce. Phase 3 ships the multi-provider AI hub: seven verified provider adapters, the model registry, health tracking with circuit breakers, fail-closed paid-provider authorization, and the Provider Hub administration page.",
  author: "AI Workforce Platform",
  categories: ["connector"],
  capabilities: ["ui.page.register", "http.outbound"],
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
