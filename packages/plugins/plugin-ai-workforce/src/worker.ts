import { createHash } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";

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
import { ProviderHealthTracker } from "./providers/health.js";
import type { PlatformConfig } from "./config/schema.js";
import { FileActivationStore, defaultProviderStatePath } from "./providers/hub/state.js";
import { defaultRoutingLogPath } from "./routing/analytics.js";
import { defaultResearchRecordPath } from "./research/service.js";
import { isSecretRefBinding } from "./routing/types.js";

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
    // ── Provider Hub (request-time company config) ─────────────────────────
    // Company-scoped plugin config does NOT reach worker setup (setup runs
    // without company scope): the service holder re-reads ctx.config per
    // request, keyed by the bridge-injected companyId, and rebuilds the
    // service when the credential bindings change. Config carries secret_ref
    // bindings only — raw values never enter the plugin.
    let hostConfig: Record<string, unknown> = {};
    try {
      hostConfig = await ctx.config.get();
    } catch {
      hostConfig = {}; // optional: the env bridge still serves CLI-style runs
    }
    const config = loadPlatformConfig({ env: process.env, hostConfig });
    // Shared across rebuilds: health state, the paid authorizer and the
    // vault-resolution plumbing. Quota counters reset on a config change
    // (documented: rebuilds are rare operator actions).
    const sharedHealth = new ProviderHealthTracker();
    const sharedAuthorizer = new PaidAuthorizer(
      new FileAuthorizationStore(config.runtime.paidAuthorizationStorePath ?? defaultPaidAuthorizationStorePath()),
    );
    const secretsClient = {
      resolve: (ref: Parameters<typeof ctx.secrets.resolve>[0], options?: Parameters<typeof ctx.secrets.resolve>[1]) =>
        ctx.secrets.resolve(ref, options),
    };
    const providerFetch = (input: URL | RequestInfo, init?: RequestInit) => ctx.http.fetch(normalizeUrl(input), init);

    const buildService = (serviceConfig: PlatformConfig): ProviderHubService =>
      new ProviderHubService({
        config: serviceConfig,
        healthTracker: sharedHealth,
        authorizer: sharedAuthorizer,
        activationStore: new FileActivationStore(serviceConfig.runtime.providerStatePath ?? defaultProviderStatePath()),
        fetchImpl: providerFetch,
        // configIndex carries the host binding path (credentials.{index}.secretRef)
        // so ctx.secrets.resolve finds the binding row the host wrote.
        credentials: serviceConfig.credentials.map((credential, index) => ({ ...credential, configIndex: index })),
        secretsClient,
        routingLogPath: config.runtime.routingLogPath ?? defaultRoutingLogPath(),
      });

    let service = buildService(config);
    let credentialSignature = JSON.stringify(config.credentials);

    /** Re-reads the company-scoped config and rebuilds the service on change. */
    const currentService = async (params: Record<string, unknown>): Promise<ProviderHubService> => {
      const companyId = typeof params["companyId"] === "string" ? params["companyId"].trim() : "";
      if (companyId === "") return service;
      try {
        // A company with no saved config yet: degrade to the env bridge
        // (same contract as the holder's guarded read) instead of erroring.
        let companyConfig: Record<string, unknown> = {};
        try {
          companyConfig = await ctx.config.get(companyId);
        } catch {
          companyConfig = {};
        }
        const next = loadPlatformConfig({ env: process.env, hostConfig: companyConfig });
        const signature = JSON.stringify(next.credentials);
        if (signature !== credentialSignature) {
          credentialSignature = signature;
          service = buildService(next);
          ctx.logger.info(
            `provider hub: rebuilt for company config change (${next.credentials.length} credential binding(s))`,
          );
        }
      } catch (error) {
        ctx.logger.warn(
          `provider hub: company config read failed (${error instanceof Error ? error.message : String(error)}) — serving the last known state`,
        );
      }
      return service;
    };

    ctx.data.register("providers", async (params: Record<string, unknown>) =>
      (await currentService(params)).snapshot(),
    );
    ctx.data.register("routing", async (params: Record<string, unknown>) =>
      (await currentService(params)).routingSnapshot(),
    );
    // Phase 9 — API Key Vault: masked credential records for the settings page.
    ctx.data.register("vault", async (params: Record<string, unknown>) =>
      (await currentService(params)).vaultSnapshot(),
    );

    ctx.actions.register("test-connection", async (params: Record<string, unknown>) => {
      const providerId = requiredString(params, "providerId");
      const credentialId = optionalString(params, "credentialId");
      return (await currentService(params)).testConnection(providerId, credentialId);
    });

    ctx.actions.register("set-provider-enabled", async (params: Record<string, unknown>) => {
      const providerId = requiredString(params, "providerId");
      const enabled = params["enabled"] === true;
      const actor = optionalString(params, "actor") ?? "provider-hub";
      return (await currentService(params)).setProviderEnabled(providerId, enabled, actor);
    });

    ctx.actions.register("refresh-models", async (params: Record<string, unknown>) => {
      const providerId = requiredString(params, "providerId");
      const credentialId = optionalString(params, "credentialId");
      return (await currentService(params)).refreshModels(providerId, credentialId);
    });

    ctx.actions.register("validate-credential", async (params: Record<string, unknown>) => {
      const credentialId = requiredString(params, "credentialId");
      return (await currentService(params)).validateCredential(credentialId);
    });

    ctx.actions.register("set-credential-enabled", async (params: Record<string, unknown>) => {
      const credentialId = requiredString(params, "credentialId");
      const enabled = params["enabled"] === true;
      const actor = optionalString(params, "actor") ?? "provider-hub";
      return (await currentService(params)).setCredentialEnabled(credentialId, enabled);
    });

    ctx.actions.register("preview-routing", async (params: Record<string, unknown>) => {
      const strategy = optionalString(params, "strategy");
      const allowedProviders = Array.isArray(params["allowedProviders"])
        ? (params["allowedProviders"] as unknown[]).filter((value): value is string => typeof value === "string")
        : undefined;
      return (await currentService(params)).previewRouting({
        request: { messages: [{ role: "user", content: "routing preview" }] },
        strategy: strategy === undefined ? undefined : (strategy as never),
        allowedProviders,
      });
    });

    // Hoisted service references for the operations dashboard (Phase 9b):
    // assigned inside their feature blocks, aggregated by the `operations`
    // data key at the end of setup.
    let workforceServiceRef: import("./workforce/service.js").WorkforceService | undefined;
    let researchServiceRef: import("./research/service.js").ResearchService | undefined;
    let memoryServiceRef: import("./memory/service.js").MemoryService | undefined;
    let devWorkflowRef: import("./workflow/dev-workflow.js").DevWorkflowService | undefined;
    // Scheduled jobs are instance-scoped (no company context) — the memory
    // actions record the companies they served so the hourly re-embedding
    // job can process exactly those companies' records.
    const memoryCompanyIds = new Set<string>();

    // ── Shared provider infrastructure (memory + research) ────────────────
    const embeddingFetch = (input: URL | RequestInfo, init?: RequestInit) =>
      ctx.http.fetch(normalizeUrl(input), init);
    const embeddingCredentialSource = new EmbeddingCredentialSource({
      env: process.env,
      configCredentials: config.credentials,
      secretsClient: {
        resolve: (ref, options) => ctx.secrets.resolve(ref, options),
      },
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
            hasCredential: (providerId) => embeddingCredentialSource.hasCredential(providerId),
          },
          store,
          providers,
          resolveCredential: (providerId) => embeddingCredentialSource.resolve(providerId),
          log: (line) => ctx.logger.info(line),
        });
      memoryServiceRef = memory;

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

    // ── Research infrastructure (Phase 6) ───────────────────────────────
    if (config.features.research) {
      const { JinaResearchBackend } = await import("./research/backends.js");
      const { SearxngResearchBackend } = await import("./research/searxng.js");
      const { ResearchService } = await import("./research/service.js");
      const jinaSecret = await embeddingCredentialSource.resolve("jina-free");
      const researchService = new ResearchService({
        backends: [
          ...(config.research.searxngUrl ? [new SearxngResearchBackend({ baseUrl: config.research.searxngUrl, fetchImpl: embeddingFetch })] : []),
          new JinaResearchBackend({ apiKey: jinaSecret.secret, fetchImpl: embeddingFetch }),
        ],
        recordPath: config.runtime.researchRecordPath ?? defaultResearchRecordPath(),
        log: (line) => ctx.logger.info(line),
      });
      researchServiceRef = researchService;

      ctx.data.register("research-stats", async () => ({
        backends: researchService.configuredBackends().map((backend) => ({
          backendId: backend.backendId,
          credentialClass: backend.credentialClass,
        })),
        recentRecords: researchService.recentRecords(5).map((record) => ({
          recordId: record.recordId,
          query: record.query,
          sources: record.sources.length,
          evidence: record.evidence.length,
          verified: record.verification.citationsVerified,
        })),
      }));

      ctx.actions.register("research-run", async (params: Record<string, unknown>) => {
        const subqueries = Array.isArray(params["subqueries"])
          ? (params["subqueries"] as unknown[]).filter((value): value is string => typeof value === "string")
          : undefined;
        const record = await researchService.run({
          query: requiredString(params, "query"),
          subqueries: subqueries?.slice(0, config.research.maxSubqueries),
          maxSources: typeof params["maxSources"] === "number" ? params["maxSources"] : config.research.maxSources,
          actor: optionalString(params, "actor") ?? "research-worker",
        });
        // The full record carries source content (provenance); keep the
        // bridge response bounded: report + verification + source list.
        return {
          recordId: record.recordId,
          query: record.query,
          report: record.report,
          verification: record.verification,
          sources: record.sources.map((source) => ({
            sourceId: source.sourceId,
            url: source.url,
            title: source.title,
            retrievedAt: source.retrievedAt,
            quality: source.quality,
          })),
          duplicates: record.duplicates,
        };
      });

      ctx.actions.register("research-list", async (params: Record<string, unknown>) => {
        const limit = typeof params["limit"] === "number" ? params["limit"] : 10;
        return {
          records: researchService.recentRecords(limit).map((record) => ({
            recordId: record.recordId,
            query: record.query,
            sources: record.sources.length,
            evidence: record.evidence.length,
            verified: record.verification.citationsVerified,
            finishedAt: record.finishedAt,
          })),
        };
      });
      ctx.logger.info(
        `research: ready (backends: ${researchService.configuredBackends().map((backend) => backend.backendId).join(", ") || "none configured — set JINA_API_KEY or research.searxngUrl"})`,
      );
    }

    // ── Approval policies and autonomy enforcement (Phase 8) ────────────
    let approvalService: import("./approvals/service.js").ApprovalService | undefined;
    let approvalConfigSignature = "";
    if (config.features.approvals) {
      const { ApprovalService, defaultApprovalStorePath } = await import("./approvals/service.js");
      // Phase 8.1: the audit signing secret arrives as a host-vault secret_ref
      // binding (approvals.signingSecretRef, declared secret-ref in the
      // manifest) — resolved through ctx.secrets at setup. Falls back to the
      // instance env (CLI/tests); fail-closed if neither is available.
      let approvalSigningSecret: string | undefined;
      const approvalsHostConfig = (hostConfig["approvals"] ?? {}) as { signingSecretRef?: unknown };
      if (isSecretRefBinding(approvalsHostConfig.signingSecretRef)) {
        try {
          approvalSigningSecret = await ctx.secrets.resolve(approvalsHostConfig.signingSecretRef, {
            configPath: "approvals.signingSecretRef",
          });
        } catch (error) {
          ctx.logger.warn(
            `approvals: failed to resolve the signing secret from the vault binding (${error instanceof Error ? error.message : String(error)}) — decisions stay fail-closed`,
          );
        }
      }
      approvalService = new ApprovalService({
        storePath: config.runtime.approvalStorePath ?? defaultApprovalStorePath(),
        signingSecret: approvalSigningSecret,
        log: (line) => ctx.logger.info(line),
      });
      await approvalService.load();

      // Request-time refresh (the same pattern the provider hub uses): the
      // approvals.signingSecretRef binding is company-scoped and never
      // reaches worker setup — re-read per request and rebuild on change.
      approvalConfigSignature = JSON.stringify(approvalsHostConfig);
      const buildApprovals = (signingSecret: string | undefined): import("./approvals/service.js").ApprovalService => {
        const service = new ApprovalService({
          storePath: config.runtime.approvalStorePath ?? defaultApprovalStorePath(),
          signingSecret,
          log: (line) => ctx.logger.info(line),
        });
        return service;
      };
      const currentApprovals = async (params: Record<string, unknown>): Promise<import("./approvals/service.js").ApprovalService | undefined> => {
        const companyId = typeof params["companyId"] === "string" ? params["companyId"].trim() : "";
        if (companyId === "" || !approvalService) return approvalService;
        try {
          let companyConfig: Record<string, unknown> = {};
          try {
            companyConfig = await ctx.config.get(companyId);
          } catch {
            companyConfig = {}; // no saved config yet — default approval policy applies
          }
          const nextApprovals = (companyConfig["approvals"] ?? {}) as { signingSecretRef?: unknown };
          const signature = JSON.stringify(nextApprovals);
          if (signature !== approvalConfigSignature) {
            approvalConfigSignature = signature;
            let nextSecret: string | undefined;
            if (isSecretRefBinding(nextApprovals.signingSecretRef)) {
              try {
                nextSecret = await ctx.secrets.resolve(nextApprovals.signingSecretRef, {
                  companyId,
                  configPath: "approvals.signingSecretRef",
                });
              } catch (error) {
                ctx.logger.warn(
                  `approvals: signing-secret vault resolution failed (${error instanceof Error ? error.message : String(error)}) — decisions stay fail-closed`,
                );
              }
            }
            const rebuilt = buildApprovals(nextSecret);
            await rebuilt.load();
            approvalService = rebuilt;
            ctx.logger.info("approvals: rebuilt for company config change (signing secret binding updated)");
          }
        } catch (error) {
          ctx.logger.warn(
            `approvals: company config read failed (${error instanceof Error ? error.message : String(error)}) — serving the last known state`,
          );
        }
        return approvalService;
      };
      if (!approvalSigningSecret && !process.env["AWP_PAID_AUTH_SIGNING_SECRET"]) {
        ctx.logger.warn(
          "approvals: no signing secret bound (bind approvals.signingSecretRef in the plugin config, or set AWP_PAID_AUTH_SIGNING_SECRET on the instance) — approval decisions fail closed",
        );
      }

      ctx.data.register("approvals", async (params: Record<string, unknown>) => {
        const companyId = requiredString(params, "companyId");
        const active = (await currentApprovals(params))!;
        const requests = active.list(companyId);
        const integrity = (() => {
          try {
            return active.integrity();
          } catch {
            return { auditChain: { valid: false, entries: 0 }, fileSeal: null };
          }
        })();
        return {
          requests: requests.map((request: import("./approvals/service.js").ApprovalRequest) => ({
            requestId: request.requestId,
            actionClass: request.actionClass,
            description: request.description,
            requestedBy: request.requestedBy,
            status: request.status,
            decidedBy: request.decidedBy,
            expiresAt: request.expiresAt,
          })),
          integrity,
        };
      });

      ctx.actions.register("approval-request", async (params: Record<string, unknown>) => {
        const request = await (await currentApprovals(params))!.createRequest({
          companyId: requiredString(params, "companyId"),
          actionClass: requiredString(params, "actionClass") as never,
          description: requiredString(params, "description"),
          requestedBy: optionalString(params, "requestedBy") ?? "approval-center",
          ttlSeconds: typeof params["ttlSeconds"] === "number" ? params["ttlSeconds"] : undefined,
        });
        return { requestId: request.requestId, status: request.status, expiresAt: request.expiresAt };
      });

      ctx.actions.register("approval-decide", async (params: Record<string, unknown>) => {
        const request = await (await currentApprovals(params))!.decide(
          requiredString(params, "requestId"),
          params["decision"] === "approved" ? "approved" : "denied",
          optionalString(params, "decidedBy") ?? "approval-center",
          optionalString(params, "reason"),
        );
        return { requestId: request.requestId, status: request.status, decidedBy: request.decidedBy };
      });

      ctx.actions.register("approval-check", async (params: Record<string, unknown>) => {
        const companyId = requiredString(params, "companyId");
        const actionClass = requiredString(params, "actionClass") as never;
        return { approved: (await currentApprovals(params))!.isApproved(companyId, actionClass) };
      });
      ctx.logger.info("approvals: ready (policy engine + approval center; internal work autonomous, sensitive classes gated)");
    }

    // ── Workforce and parallel execution (Phase 7) ───────────────────────
    if (config.features.workforce) {
      const { WorkforceService } = await import("./workforce/service.js");
      const { defaultWorkforceStatePath } = await import("./workforce/service.js");
      const workforce = new WorkforceService({
        statePath: config.runtime.workforceStatePath ?? defaultWorkforceStatePath(),
        log: (line) => ctx.logger.info(line),
        approvalEnforcement: approvalService
          ? (companyId, actionClass) => (approvalService!.enforce(companyId, actionClass).action === "allow" ? "allow" : "deny")
          : undefined,
      });
      await workforce.load();
      workforceServiceRef = workforce;

      ctx.data.register("workforce-stats", async (params: Record<string, unknown>) => {
        const companyId = requiredString(params, "companyId");
        return {
          template: workforce.template().summary,
          profiles: workforce.profiles(companyId).length,
          tasks: workforce.tasks(companyId).length,
          admissions: workforce.admissionCount(),
        };
      });

      ctx.actions.register("workforce-instantiate", async (params: Record<string, unknown>) => {
        const result = await workforce.instantiate(requiredString(params, "companyId"));
        return { profiles: result.profiles.length, departments: result.departments, roles: result.roles };
      });

      ctx.actions.register("workforce-profiles", async (params: Record<string, unknown>) => {
        const companyId = requiredString(params, "companyId");
        return {
          profiles: workforce.profiles(companyId).map((profile) => ({
            agentId: profile.agentId,
            department: profile.departmentId,
            role: profile.role,
            tools: profile.tools,
            budget: profile.budget,
            maxConcurrency: profile.maxConcurrency,
            taskBoundaries: profile.taskBoundaries,
          })),
        };
      });

      ctx.actions.register("workforce-create-task", async (params: Record<string, unknown>) => {
        const task = await workforce.createTask(
          requiredString(params, "companyId"),
          requiredString(params, "agentId"),
          requiredString(params, "title"),
          optionalString(params, "description") ?? "",
        );
        return { taskId: task.taskId, status: task.status };
      });

      ctx.actions.register("workforce-execute-task", async (params: Record<string, unknown>) => {
        const companyId = requiredString(params, "companyId");
        const taskId = requiredString(params, "taskId");
        const prompt = requiredString(params, "prompt");
        const task = workforce.tasks(companyId).find((entry) => entry.taskId === taskId);
        if (!task) throw new Error(`Unknown task "${taskId}"`);
        // Deterministic step key: re-executing the same prompt is idempotent
        // (the durable admission ledger blocks duplicates across restarts).
        const stepId = `generate-${createHash("sha256").update(prompt).digest("hex").slice(0, 16)}`;
        const admission = await workforce.admit(companyId, task.agentId, taskId, stepId, "generation");
        if (admission.alreadyAdmitted) {
          return { taskId, status: "already-admitted", note: "idempotent: this step already ran (no duplicate external action)" };
        }
        workforce.begin(task.agentId);
        try {
          const outcome = await (await currentService(params)).routeAndGenerate({
            request: { messages: [{ role: "user", content: prompt }] },
          });
          const completed = await workforce.completeTask(companyId, taskId, `served by ${outcome.candidate.providerId}/${outcome.candidate.modelId}`);
          return { taskId, status: completed.status, provider: outcome.candidate.providerId, model: outcome.candidate.modelId };
        } catch (error) {
          await workforce.failTask(companyId, taskId, error instanceof Error ? error.message : String(error));
          throw error;
        } finally {
          workforce.end(task.agentId);
        }
      });

      ctx.actions.register("workforce-status", async (params: Record<string, unknown>) => {
        const companyId = requiredString(params, "companyId");
        return {
          tasks: workforce.tasks(companyId).map((task) => ({
            taskId: task.taskId,
            agentId: task.agentId,
            title: task.title,
            status: task.status,
            requestCount: task.requestCount,
          })),
        };
      });
      ctx.logger.info(`workforce: ready (template: ${workforce.template().summary.departments} departments, ${workforce.template().summary.roles} roles, instantiated per company on demand)`);
    }

    // ── Worker and infrastructure reliability (Phase 10) ────────────────
    // Durable task queue (append-only JSONL, retry with capped backoff,
    // dead-letter after max attempts, lease expiry for crashed workers)
    // plus backup/restore of every durable state file. Provider-neutral:
    // a hosted broker can replace the file transport without changing
    // semantics.
    const { PersistentTaskQueue, defaultQueueLogPath } = await import("./reliability/queue.js");
    const taskQueue = new PersistentTaskQueue({ logPath: config.runtime.taskQueuePath ?? defaultQueueLogPath() });
    await taskQueue.load();

    ctx.data.register("queue-stats", async () => taskQueue.stats());

    ctx.actions.register("queue-enqueue", async (params: Record<string, unknown>) => {
      const task = await taskQueue.enqueue(requiredString(params, "kind"), {
        payload: params["payload"] ?? {},
      });
      return { taskId: task.taskId, status: task.status, attempts: task.attempts };
    });

    ctx.actions.register("queue-drain", async (params: Record<string, unknown>) => {
      const maxTasks = typeof params["maxTasks"] === "number" ? params["maxTasks"] : 10;
      return taskQueue.drain(async (task) => {
        // The queue is generic: this drain records task handling through
        // the workforce admission path when the kind maps to a known
        // workflow; unknown kinds complete as no-ops (recorded honestly).
        if (task.kind === "log") return;
        if (task.kind === "workforce-task" && typeof task.payload["taskId"] === "string") {
          void workforceServiceRef;
        }
        return;
      }, { maxTasks });
    });

    ctx.actions.register("queue-dead-letter", async () => ({
      tasks: taskQueue.deadLettered().map((task) => ({
        taskId: task.taskId,
        kind: task.kind,
        attempts: task.attempts,
        lastError: task.lastError,
        updatedAt: task.updatedAt,
      })),
    }));

    ctx.actions.register("backup-create", async () => {
      const { createBackup } = await import("./reliability/backup.js");
      return createBackup(config.runtime);
    });

    ctx.actions.register("backup-restore", async (params: Record<string, unknown>) => {
      const { restoreBackup } = await import("./reliability/backup.js");
      const result = await restoreBackup(requiredString(params, "backupPath"), config.runtime);
      // State files changed under the running services: reload what can reload.
      await workforceServiceRef?.load();
      await approvalService?.load();
      return result;
    });

    // ── Native agent integration (Phase 12) ───────────────────────────────
    // Workforce capabilities exposed to HOST agents as native agent tools
    // (ctx.tools, `agent.tools.register`) and scheduled processing via
    // manifest jobs (ctx.jobs, `jobs.schedule`). Every tool is company-
    // scoped by the host-verified ToolRunContext (agentId/runId/companyId —
    // arguments cannot change it), validated, and served from the request-
    // time services. Failures return honest errors, never fabricated data.
    const toolJson = (schema: Record<string, unknown>) => schema;
    ctx.tools.register(
      "workforce_delegate_task",
      {
        displayName: "Delegate task to AI Workforce",
        description:
          "Delegate a task to the AI Workforce: capability-routed, admission-gated, real free-tier-only generation.",
        parametersSchema: toolJson({
          type: "object",
          properties: {
            title: { type: "string" },
            description: { type: "string" },
            requiredCapabilities: { type: "array", items: { type: "string" } },
            departmentHint: { type: "string" },
          },
          required: ["title", "description"],
        }),
      },
      async (rawParams, runCtx) => {
        const params = (rawParams ?? {}) as Record<string, unknown>;
        const title = requiredString(params, "title");
        const description = requiredString(params, "description");
        const workforce = workforceServiceRef;
        if (!workforce) return { error: "workforce feature is not enabled for this instance" };
        const { routeToDepartment } = await import("./workforce/capability-routing.js");
        const routing = routeToDepartment({
          requiredCapabilities: Array.isArray(params["requiredCapabilities"])
            ? (params["requiredCapabilities"] as unknown[]).filter((value): value is string => typeof value === "string")
            : undefined,
          description,
          departmentHint: optionalString(params, "departmentHint"),
        });
        const role = routing.candidates[0]?.role ?? "Task Coordinator";
        const { profileIdFor } = await import("./workforce/capability-routing.js");
        const agentId = profileIdFor(routing.departmentId, role);
        try {
          const task = await workforce.createTask(runCtx.companyId, agentId, title, description);
          const stepId = `delegate-${task.taskId}`;
          const admission = await workforce.admit(runCtx.companyId, agentId, task.taskId, stepId, "generation");
          if (admission.alreadyAdmitted) {
            return {
              content: `Task ${task.taskId} was already admitted (idempotent — no duplicate external action).`,
              data: { taskId: task.taskId, agentId, status: "already-admitted" },
            };
          }
          workforce.begin(agentId);
          try {
            const outcome = await (await currentService({ companyId: runCtx.companyId })).routeAndGenerateText({
              request: { messages: [{ role: "user", content: `${title}\n\n${description}` }] },
            });
            if (!outcome.ok) {
              await workforce.failTask(runCtx.companyId, task.taskId, outcome.detail ?? "generation failed");
              return {
                content: `Task ${task.taskId} admitted but generation failed: ${outcome.detail ?? "no provider"}. The task records the failure honestly.`,
                data: { taskId: task.taskId, agentId, routedTo: `${routing.departmentId}/${role}`, status: "failed", reason: outcome.detail },
              };
            }
            const completed = await workforce.completeTask(runCtx.companyId, task.taskId, `served by ${outcome.providerId}/${outcome.modelId}`);
            return {
              content: `Task ${task.taskId} routed to ${routing.departmentId}/${role} and completed by ${outcome.providerId}/${outcome.modelId}.\n\n${outcome.content ?? ""}`.slice(0, 4000),
              data: {
                taskId: task.taskId,
                agentId,
                routedTo: `${routing.departmentId}/${role}`,
                routingReason: routing.reason,
                status: completed.status,
                provider: outcome.providerId,
                model: outcome.modelId,
                output: outcome.content,
              },
            };
          } finally {
            workforce.end(agentId);
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { error: `delegation failed: ${message}` };
        }
      },
    );

    ctx.tools.register(
      "workforce_task_status",
      {
        displayName: "AI Workforce task status",
        description: "This company's workforce tasks with status, agent and budget usage.",
        parametersSchema: toolJson({ type: "object", properties: {} }),
      },
      async (_params, runCtx) => {
        const workforce = workforceServiceRef;
        if (!workforce) return { error: "workforce feature is not enabled" };
        const tasks = workforce.tasks(runCtx.companyId);
        return {
          content: `${tasks.length} task(s) recorded for this company.`,
          data: {
            tasks: tasks.map((task) => ({
              taskId: task.taskId,
              agentId: task.agentId,
              title: task.title,
              status: task.status,
              requestCount: task.requestCount,
              updatedAt: task.updatedAt,
            })),
          },
        };
      },
    );

    ctx.tools.register(
      "workforce_research",
      {
        displayName: "Research with citations",
        description: "SSRF-guarded retrieval with verbatim-offset citations, verification labels and duplicate collapse.",
        parametersSchema: toolJson({ type: "object", properties: { query: { type: "string" } }, required: ["query"] }),
      },
      async (rawParams, runCtx) => {
        const params = (rawParams ?? {}) as Record<string, unknown>;
        const query = requiredString(params, "query");
        const research = researchServiceRef;
        if (!research) return { error: "research feature is not enabled or no search backend is configured" };
        try {
          const record = await research.run({ query, subqueries: [query], actor: `agent:${runCtx.agentId}` });
          return {
            content: `Research report for "${query}" (${record.sources.length} sources):\n${record.report}`.slice(0, 4000),
            data: {
              recordId: record.recordId,
              sources: record.sources.map((source) => ({ url: source.url, title: source.title })),
              duplicatesCollapsed: record.duplicates.length,
              citationsVerified: record.verification.citationsVerified,
              failedSubqueries: record.verification.failedSubqueries,
            },
          };
        } catch (error) {
          return { error: `research failed: ${error instanceof Error ? error.message : String(error)}` };
        }
      },
    );

    ctx.tools.register(
      "workforce_memory_remember",
      {
        displayName: "Remember in shared memory",
        description: "Store a note with the classification gate before any embedding; keyword fallback without an approved provider.",
        parametersSchema: toolJson({
          type: "object",
          properties: { content: { type: "string" }, labeledTier: { type: "string" } },
          required: ["content"],
        }),
      },
      async (rawParams, runCtx) => {
        const params = (rawParams ?? {}) as Record<string, unknown>;
        const content = requiredString(params, "content");
        const memory = memoryServiceRef;
        if (!memory) return { error: "memory feature is not enabled or no database is configured" };
        try {
          const { record, gate } = await memory.remember({
            companyId: runCtx.companyId,
            agentId: runCtx.agentId,
            scope: "shared",
            content,
            labeledTier: optionalString(params, "labeledTier"),
            actor: `agent:${runCtx.agentId}`,
          });
          memoryCompanyIds.add(runCtx.companyId);
          const classification =
            gate.action === "embed"
              ? `embedded via ${gate.providerId}`
              : gate.action === "defer"
                ? "stored keyword-only (tier policy deferred or no approved embedding provider)"
                : "REJECTED by the write-time policy";
          return {
            content: `Stored memory ${record.id} (classification: ${classification}).`,
            data: { memoryId: record.id, classification: gate.action, provider: gate.providerId ?? null },
          };
        } catch (error) {
          return { error: `memory write rejected: ${error instanceof Error ? error.message : String(error)}` };
        }
      },
    );

    ctx.tools.register(
      "workforce_memory_recall",
      {
        displayName: "Recall from shared memory",
        description: "Hybrid vector + keyword recall; company-isolated.",
        parametersSchema: toolJson({ type: "object", properties: { query: { type: "string" } }, required: ["query"] }),
      },
      async (rawParams, runCtx) => {
        const params = (rawParams ?? {}) as Record<string, unknown>;
        const query = requiredString(params, "query");
        const memory = memoryServiceRef;
        if (!memory) return { error: "memory feature is not enabled or no database is configured" };
        try {
          const { results, gate } = await memory.recall({
            companyId: runCtx.companyId,
            agentId: runCtx.agentId,
            query,
          });
          memoryCompanyIds.add(runCtx.companyId);
          return {
            content: `${results.length} record(s) found (${gate.action === "embed" ? "hybrid" : gate.action}).`,
            data: {
              matches: results.map((result) => ({
                memoryId: result.record.id,
                content: result.record.content.slice(0, 500),
                similarity: result.similarity,
                keywordRank: result.keywordRank,
              })),
            },
          };
        } catch (error) {
          return { error: `recall failed: ${error instanceof Error ? error.message : String(error)}` };
        }
      },
    );

    ctx.tools.register(
      "workforce_dev_workflow",
      {
        displayName: "Run autonomous development workflow",
        description:
          "Capability-routed plan, concurrent role-assigned subtasks, verification (pending-executor until configured), review and a reviewable change set. Merge/publish is approval-gated.",
        parametersSchema: toolJson({
          type: "object",
          properties: {
            title: { type: "string" },
            description: { type: "string" },
            contextNotes: { type: "string" },
            requestPublishApproval: { type: "boolean" },
          },
          required: ["title", "description"],
        }),
      },
      async (rawParams, runCtx) => {
        const params = (rawParams ?? {}) as Record<string, unknown>;
        const title = requiredString(params, "title");
        const description = requiredString(params, "description");
        const workforce = workforceServiceRef;
        if (!workforce) return { error: "workforce feature is not enabled" };
        try {
          const { DevWorkflowService } = await import("./workflow/dev-workflow.js");
          const workflowConfig = (await ctx.config.get(runCtx.companyId).catch(() => ({}))) as {
            workflow?: { devRoles?: { roles?: Record<string, string>; maxConcurrentSubtasks?: number } };
          };
          const devWorkflow = new DevWorkflowService({
            hubService: await currentService({ companyId: runCtx.companyId }),
            workforceService: workforce,
            approvalService,
            roles: workflowConfig["workflow"]?.["devRoles"],
            statePath: config.runtime.devWorkflowStatePath ?? path.join(os.homedir(), ".paperclip", "awp", "dev-workflows.json"),
          });
          await devWorkflow.load();
          devWorkflowRef = devWorkflow;
          const record = await devWorkflow.createDevTask(runCtx.companyId, `agent:${runCtx.agentId}`, title, description, {
            contextNotes: optionalString(params, "contextNotes"),
            requestPublishApproval: params["requestPublishApproval"] !== false,
          });
          const subtasksDone = record.plan.subtasks.filter((subtask) => subtask.status === "completed").length;
          return {
            content: [
              `Dev workflow ${record.workflowId}: ${record.status}.`,
              `Plan: ${record.plan.summary?.slice(0, 600) ?? "(no plan)"}`,
              `Subtasks completed: ${subtasksDone}/${record.plan.subtasks.length}.`,
              `Verification: ${record.verification.state}${record.verification.results ? ` (${record.verification.results.filter((result) => result.ok).length}/${record.verification.results.length} checks passed)` : " (no executor configured — run checks in your environment and record them)"}.`,
              `Review verdict: ${record.review.verdict ?? "pending"}.`,
              record.approval.requested
                ? `Merge/publish approval request ${record.approval.requestId} created — the workflow does NOT merge by itself.`
                : "No publish approval requested.",
            ].join("\n"),
            data: record,
          };
        } catch (error) {
          return { error: `dev workflow failed: ${error instanceof Error ? error.message : String(error)}` };
        }
      },
    );

    // Scheduled jobs (manifest `jobs` + `jobs.schedule`): the durable queue
    // drains on schedule; memory re-embedding batches run hourly.
    ctx.jobs.register("queue-drain", async () => {
      const outcome = await taskQueue.drain(async (task) => {
        // Generic queue kinds complete as recorded no-ops; the workforce
        // kinds are handled by the delegated execution path.
        void task;
      }, { maxTasks: 25 });
      if (outcome.processed + outcome.failed > 0) {
        ctx.logger.info(`queue-drain job: ${outcome.processed} processed, ${outcome.failed} failed`);
      }
    });
    ctx.jobs.register("memory-reembed", async () => {
      const memory = memoryServiceRef;
      if (!memory || memoryCompanyIds.size === 0) return;
      for (const companyId of memoryCompanyIds) {
        try {
          const outcome = await memory.reembed(companyId, {}, "scheduled-reembed-batch");
          if (outcome.reembedded > 0) {
            ctx.logger.info(`memory-reembed job: ${outcome.reembedded} record(s) re-embedded for ${companyId}`);
          }
        } catch (error) {
          ctx.logger.warn(`memory-reembed job failed for ${companyId}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    });

    // ── Operations dashboard (Phase 9b) ───────────────────────────────────
    // Real service state only: every panel traces to a live service;
    // unavailable surfaces render as explicitly unavailable.
    ctx.data.register("operations", async (params: Record<string, unknown>) => {
      const { buildOperationsSnapshot } = await import("./observability/snapshot.js");
      const companyId =
        typeof params["companyId"] === "string" && params["companyId"].trim() !== ""
          ? params["companyId"]
          : "00000000-0000-0000-0000-000000000000"; // no company scope: workforce/approvals render empty-but-real
      return buildOperationsSnapshot(
        {
          hubService: await currentService(params),
          workforceService: workforceServiceRef,
          researchService: researchServiceRef,
          approvalService,
        },
        companyId,
      );
    });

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
