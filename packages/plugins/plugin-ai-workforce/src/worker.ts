import { definePlugin, runWorker } from "@paperclipai/plugin-sdk";
import postgres from "postgres";

import { loadPlatformConfig } from "./config/index.js";
import { resolveApplicationConnection } from "./db/connection.js";
import { sqlExecutorFromPostgresJs } from "./db/pgvector.js";
import {
  CloudflareEmbeddingAdapter,
  EmbeddingCredentialSource,
  GeminiEmbeddingAdapter,
  JinaEmbeddingAdapter,
  OllamaEmbeddingAdapter,
} from "./memory/adapters.js";
import { MemoryService } from "./memory/service.js";
import { MemoryStore } from "./memory/store.js";
import type { EmbeddingProvider } from "./memory/types.js";
import { PaidAuthorizer } from "./paid-authorization/authorizer.js";
import {
  FileAuthorizationStore,
  defaultPaidAuthorizationStorePath,
} from "./paid-authorization/store.js";
import { ProviderHubService } from "./providers/hub/service.js";
import { FileActivationStore, defaultProviderStatePath } from "./providers/hub/state.js";
import { defaultRoutingLogPath } from "./routing/analytics.js";

const PLUGIN_NAME = "ai-workforce";
const HEALTH_MESSAGE = "AI Workforce Platform ready (phase 4: credentials + quota-aware routing)";

/**
 * Phase 4 worker: wires the Provider Hub backend to the host bridge.
 * Credentials arrive as secret_ref bindings in the operator's host plugin
 * configuration (ctx.config) and resolve through the host vault
 * (ctx.secrets, `secrets.read-ref` capability) at call time — raw values
 * never enter the plugin. Data keys: `providers` (masked snapshot) and
 * `routing` (decisions, usage rollups, pool quota, in-flight). Actions run
 * real backend logic; all outbound requests go through ctx.http.fetch under
 * the `http.outbound` capability.
 */
const plugin = definePlugin({
  async setup(ctx) {
    // Host plugin configuration: credential bindings (secret_ref vault
    // references) + routing section. The file/env config path stays
    // secret-free by design; the host config never contains raw values.
    let hostConfig: Record<string, unknown> = {};
    try {
      hostConfig = await ctx.config.get();
    } catch {
      hostConfig = {}; // optional: the env bridge still serves CLI-style runs
    }
    const config = loadPlatformConfig({ env: process.env, hostConfig });
    const service = new ProviderHubService({
      config,
      activationStore: new FileActivationStore(config.runtime.providerStatePath ?? defaultProviderStatePath()),
      authorizer: new PaidAuthorizer(
        new FileAuthorizationStore(config.runtime.paidAuthorizationStorePath ?? defaultPaidAuthorizationStorePath()),
      ),
      fetchImpl: (input: URL | RequestInfo, init?: RequestInit) => ctx.http.fetch(normalizeUrl(input), init),
      credentials: config.credentials,
      secretsClient: {
        // Narrow adapter over the host's ctx.secrets (PluginSecretsClient).
        resolve: (ref, options) => ctx.secrets.resolve(ref, options),
      },
      routingLogPath: config.runtime.routingLogPath ?? defaultRoutingLogPath(),
    });

    ctx.data.register("providers", async () => service.snapshot());
    ctx.data.register("routing", async () => service.routingSnapshot());

    ctx.actions.register("test-connection", async (params: Record<string, unknown>) => {
      const providerId = requiredString(params, "providerId");
      const credentialId = optionalString(params, "credentialId");
      return service.testConnection(providerId, credentialId);
    });

    ctx.actions.register("set-provider-enabled", async (params: Record<string, unknown>) => {
      const providerId = requiredString(params, "providerId");
      const enabled = params["enabled"] === true;
      const actor = optionalString(params, "actor") ?? "provider-hub";
      return service.setProviderEnabled(providerId, enabled, actor);
    });

    ctx.actions.register("refresh-models", async (params: Record<string, unknown>) => {
      const providerId = requiredString(params, "providerId");
      const credentialId = optionalString(params, "credentialId");
      return service.refreshModels(providerId, credentialId);
    });

    ctx.actions.register("validate-credential", async (params: Record<string, unknown>) => {
      const credentialId = requiredString(params, "credentialId");
      return service.validateCredential(credentialId);
    });

    ctx.actions.register("set-credential-enabled", async (params: Record<string, unknown>) => {
      const credentialId = requiredString(params, "credentialId");
      const enabled = params["enabled"] === true;
      const actor = optionalString(params, "actor") ?? "provider-hub";
      return service.setCredentialEnabled(credentialId, enabled);
    });

    ctx.actions.register("preview-routing", async (params: Record<string, unknown>) => {
      const strategy = optionalString(params, "strategy");
      const allowedProviders = Array.isArray(params["allowedProviders"])
        ? (params["allowedProviders"] as unknown[]).filter((value): value is string => typeof value === "string")
        : undefined;
      return service.previewRouting({
        request: { messages: [{ role: "user", content: "routing preview" }] },
        strategy: strategy === undefined ? undefined : (strategy as never),
        allowedProviders,
      });
    });

    // ── Shared memory (Phase 5) ─────────────────────────────────────────
    // Fail-closed without a database URL: memory actions stay unavailable
    // with explicit guidance (Neon is the verified pgvector host; migrations
    // additionally require the direct URL).
    if (config.features.memory) {
      const memoryDbUrl = config.database.pooledUrl ?? config.database.directUrl;
      if (!memoryDbUrl) {
        ctx.logger.warn(
          "memory: feature enabled but no database URL configured — memory actions stay unavailable (set AWP_DATABASE_POOLED_URL for traffic and AWP_DATABASE_DIRECT_URL for migrations; Neon is the verified pgvector host)",
        );
      } else {
        const appConnection = resolveApplicationConnection(memoryDbUrl, {
          preparedStatements: config.database.preparedStatements,
          ssl: config.database.ssl,
        });
        const sql = postgres(appConnection.url, { max: 2, prepare: appConnection.preparedStatements });
        const store = await MemoryStore.create(sqlExecutorFromPostgresJs(sql), {
          defaultTtlDays: config.memory.defaultTtlDays,
        });
        const credentialSource = new EmbeddingCredentialSource({
          env: process.env,
          configCredentials: config.credentials,
          secretsClient: {
            resolve: (ref, options) => ctx.secrets.resolve(ref, options),
          },
        });
        const embeddingFetch = (input: URL | RequestInfo, init?: RequestInit) =>
          ctx.http.fetch(normalizeUrl(input), init);
        const providers = new Map<string, EmbeddingProvider>();
        providers.set("gemini-free", new GeminiEmbeddingAdapter({ fetchImpl: embeddingFetch }));
        providers.set("cloudflare-workers-ai", new CloudflareEmbeddingAdapter({ fetchImpl: embeddingFetch }));
        providers.set("jina-free", new JinaEmbeddingAdapter({ fetchImpl: embeddingFetch }));
        providers.set("ollama-local", new OllamaEmbeddingAdapter({ fetchImpl: embeddingFetch }));
        const memory = new MemoryService({
          gate: {
            policies: config.classification.tiers,
            defaultTier: config.classification.defaultTier,
            localEmbeddingOptIn: config.memory.localEmbeddingOptIn,
            activeProviders: [...providers.keys()],
            hasCredential: (providerId) => credentialSource.hasCredential(providerId),
          },
          store,
          providers,
          resolveCredential: (providerId) => credentialSource.resolve(providerId),
          log: (line) => ctx.logger.info(line),
        });

        ctx.data.register("memory-stats", async (params: Record<string, unknown>) =>
          memory.stats(requiredString(params, "companyId")),
        );

        ctx.actions.register("memory-remember", async (params: Record<string, unknown>) => {
          const { record, gate } = await memory.remember({
            companyId: requiredString(params, "companyId"),
            agentId: optionalString(params, "agentId"),
            scope: params["scope"] === "agent-private" ? "agent-private" : "shared",
            content: requiredString(params, "content"),
            labeledTier: optionalString(params, "labeledTier"),
            ttlDays: typeof params["ttlDays"] === "number" ? params["ttlDays"] : undefined,
            actor: optionalString(params, "actor") ?? "memory-worker",
          });
          // Masked record: embeddings never leave the bridge either.
          return { record: { ...record, embedding: record.embedding ? `[${record.embeddingDimensions} dims]` : null }, gate };
        });

        ctx.actions.register("memory-recall", async (params: Record<string, unknown>) => {
          const { results, gate } = await memory.recall({
            companyId: requiredString(params, "companyId"),
            agentId: optionalString(params, "agentId"),
            query: requiredString(params, "query"),
            k: typeof params["k"] === "number" ? params["k"] : config.memory.recallK,
          });
          return { results, gate };
        });

        ctx.actions.register("memory-edit", async (params: Record<string, unknown>) => {
          const record = await memory.edit(
            requiredString(params, "companyId"),
            requiredString(params, "recordId"),
            { content: optionalString(params, "content"), labeledTier: optionalString(params, "labeledTier") },
            optionalString(params, "actor") ?? "memory-worker",
          );
          return { record: record ? { ...record, embedding: record.embedding ? `[${record.embeddingDimensions} dims]` : null } : null };
        });

        ctx.actions.register("memory-delete", async (params: Record<string, unknown>) => {
          const deleted = await memory.delete(
            requiredString(params, "companyId"),
            requiredString(params, "recordId"),
            optionalString(params, "actor") ?? "memory-worker",
          );
          return { deleted };
        });

        ctx.actions.register("memory-reembed", async (params: Record<string, unknown>) => {
          return memory.reembed(
            requiredString(params, "companyId"),
            {
              providerId: optionalString(params, "providerId"),
              fromModel: optionalString(params, "fromModel"),
            },
            optionalString(params, "actor") ?? "reembed-batch",
          );
        });

        ctx.actions.register("memory-sweep", async () => ({ expired: await memory.sweep() }));
        ctx.logger.info(
          `memory: ready (store=${store.info.pgVector ? "pgvector" : "portable real[]+cosine"}, providers=${[...providers.keys()].join(",")})`,
        );
      }
    }

    ctx.logger.info(`${PLUGIN_NAME} plugin setup complete (phase 4 credentials + routing)`);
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
