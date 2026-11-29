import { definePlugin, runWorker } from "@paperclipai/plugin-sdk";

import { loadPlatformConfig } from "./config/index.js";
import { PaidAuthorizer } from "./paid-authorization/authorizer.js";
import {
  FileAuthorizationStore,
  defaultPaidAuthorizationStorePath,
} from "./paid-authorization/store.js";
import { ProviderHubService } from "./providers/hub/service.js";
import { FileActivationStore, defaultProviderStatePath } from "./providers/hub/state.js";

const PLUGIN_NAME = "ai-workforce";
const HEALTH_MESSAGE = "AI Workforce Platform provider hub ready (phase 3)";

/**
 * Phase 3 worker: wires the Provider Hub backend to the host bridge. The UI
 * page (ProviderHubPage) reads `providers` data and calls the registered
 * actions; every action runs real logic over the provider layer — health
 * checks, discovery, and the audited activation store. All outbound requests
 * go through ctx.http.fetch under the `http.outbound` capability.
 */
const plugin = definePlugin({
  async setup(ctx) {
    const config = loadPlatformConfig();
    const service = new ProviderHubService({
      config,
      activationStore: new FileActivationStore(config.runtime.providerStatePath ?? defaultProviderStatePath()),
      authorizer: new PaidAuthorizer(
        new FileAuthorizationStore(config.runtime.paidAuthorizationStorePath ?? defaultPaidAuthorizationStorePath()),
      ),
      fetchImpl: (input: URL | RequestInfo, init?: RequestInit) => ctx.http.fetch(normalizeUrl(input), init),
    });

    ctx.data.register("providers", async () => service.snapshot());

    ctx.actions.register("test-connection", async (params: Record<string, unknown>) => {
      const providerId = requiredString(params, "providerId");
      return service.testConnection(providerId);
    });

    ctx.actions.register("set-provider-enabled", async (params: Record<string, unknown>) => {
      const providerId = requiredString(params, "providerId");
      const enabled = params["enabled"] === true;
      const actor = optionalString(params, "actor") ?? "provider-hub";
      return service.setProviderEnabled(providerId, enabled, actor);
    });

    ctx.actions.register("refresh-models", async (params: Record<string, unknown>) => {
      const providerId = requiredString(params, "providerId");
      return service.refreshModels(providerId);
    });

    ctx.logger.info(`${PLUGIN_NAME} plugin setup complete (phase 3 provider hub)`);
  },

  async onHealth() {
    return { status: "ok", message: HEALTH_MESSAGE };
  },
});

function normalizeUrl(input: URL | RequestInfo): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url; // Request
}

function requiredString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Missing required parameter "${key}"`);
  }
  return value;
}

function optionalString(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

export default plugin;
runWorker(plugin, import.meta.url);
