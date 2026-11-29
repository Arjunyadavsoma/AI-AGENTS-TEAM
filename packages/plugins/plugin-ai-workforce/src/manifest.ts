import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

/**
 * Stable plugin ID used by host registration and namespacing.
 */
const PLUGIN_ID = "paperclip.ai-workforce";
const PLUGIN_VERSION = "0.1.0";

/**
 * Phase 2 foundation manifest. Deliberately minimal: the plugin declares no
 * capabilities yet — each later phase adds exactly the capabilities it
 * implements (provider hub, routing, memory, research, workforce, approvals,
 * observability). Hosts can load the worker; it registers nothing.
 */
const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: PLUGIN_VERSION,
  displayName: "AI Workforce Platform",
  description:
    "Platform services for the AI workforce: provider hub, quota-aware routing, classification-gated shared memory, research tooling and workforce collaboration. Phase 2 ships the foundation: configuration, data-classification policy and Neon/pgvector database checks.",
  author: "AI Workforce Platform",
  categories: [],
  capabilities: [],
  entrypoints: {
    worker: "./dist/worker.js",
  },
};

export default manifest;
