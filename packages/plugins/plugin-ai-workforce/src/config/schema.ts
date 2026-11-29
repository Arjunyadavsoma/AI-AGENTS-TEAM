import { z } from "zod";

import { DATA_TIERS, type DataTier } from "../classification/tiers.js";
import { ROUTING_STRATEGIES } from "../routing/types.js";

// ─── Providers ─────────────────────────────────────────────────────────────

/** Credential classes understood by the platform (Phase 1 Rev 2 decisions). */
export const CREDENTIAL_CLASSES = ["free", "free-local", "paid"] as const;
export type CredentialClass = (typeof CREDENTIAL_CLASSES)[number];

export const providerActivationSchema = z.strictObject({
  /**
   * Every provider — free or paid — starts disabled. Enablement happens per
   * phase, after terms, authentication, model access and free-tier status are
   * verified (Phase 3 for the rollout order below). Never assume a provider
   * has a permanent free tier.
   */
  enabled: z.boolean().default(false),
  credentialClass: z.enum(CREDENTIAL_CLASSES).default("free"),
  note: z.string().optional(),
});
export type ProviderActivation = z.infer<typeof providerActivationSchema>;

/** Approved rollout order (Phase 1, approved project baseline). */
export const ROLLOUT_PROVIDER_IDS = [
  "groq",
  "gemini",
  "openrouter",
  "cerebras",
  "sambanova",
  "mistral",
  "ollama",
] as const;
export type RolloutProviderId = (typeof ROLLOUT_PROVIDER_IDS)[number];

/**
 * Default activation state: all seven rollout providers disabled, with the
 * Phase 1 provider restrictions attached as notes so they travel with the
 * configuration instead of living only in documentation.
 */
export function defaultProviderActivation(): Record<RolloutProviderId, ProviderActivation> {
  return {
    groq: {
      enabled: false,
      credentialClass: "free",
      note: "Phase 3: verify current free-tier access and organization-level quota behavior before enabling.",
    },
    gemini: {
      enabled: false,
      credentialClass: "free",
      note: "Free-tier embeddings may only process public-tier content (classification gate).",
    },
    openrouter: {
      enabled: false,
      credentialClass: "free",
      note: "Check free :free model availability and account quotas dynamically before enabling.",
    },
    cerebras: {
      enabled: false,
      credentialClass: "paid",
      note: "No permanent free tier (one-time promotional credit requires a payment method). Paid opt-in only, excluded from automatic routing.",
    },
    sambanova: {
      enabled: false,
      credentialClass: "free",
      note: "Verify actual free-tier availability and terms before enabling.",
    },
    mistral: {
      enabled: false,
      credentialClass: "paid",
      note: "No free API tier (API keys require billing activation). Paid opt-in only, excluded from automatic routing.",
    },
    ollama: {
      enabled: false,
      credentialClass: "free-local",
      note: "Optional self-hosted provider; evaluate hosting and resource requirements first.",
    },
  };
}

// ─── Feature flags ──────────────────────────────────────────────────────────

/** Features activate with their phases: 5 = memory, 6 = research, 7 = workforce, 8 = approvals, 9 = observability. */
export const FEATURES = ["memory", "research", "workforce", "approvals", "observability"] as const;
export type FeatureId = (typeof FEATURES)[number];

export const featuresSchema = z.strictObject({
  /** Phase 5 activates shared memory (the classification gate enforces the tier rules). */
  memory: z.boolean().default(true),
  /** Phase 6 activates the research infrastructure (free backends only). */
  research: z.boolean().default(true),
  /** Phase 7 activates the workforce (admission gates enforce caps and approval requirements). */
  workforce: z.boolean().default(true),
  /** Phase 8 activates the approval center (policy engine + enforcement hooks). */
  approvals: z.boolean().default(true),
  observability: z.boolean().default(false),
});
export type FeatureFlags = z.infer<typeof featuresSchema>;

export function defaultFeatures(): FeatureFlags {
  return { memory: true, research: true, workforce: true, approvals: true, observability: false };
}

// ─── Research infrastructure (Phase 6) ─────────────────────────────────────

export const researchConfigSchema = z.strictObject({
  /**
   * Self-hosted SearXNG drop-in URL (e.g. http://127.0.0.1:8888). When set,
   * it takes precedence over the Jina free backend for research runs.
   * A URL, never a secret.
   */
  searxngUrl: z.string().min(1).optional(),
  /** Total source budget per research run. */
  maxSources: z.number().int().positive().default(12),
  /** Subquery budget per run (parallel execution). */
  maxSubqueries: z.number().int().positive().default(4),
});
export type ResearchConfig = z.infer<typeof researchConfigSchema>;

export function defaultResearch(): ResearchConfig {
  return researchConfigSchema.parse({});
}

// ─── Shared memory (Phase 5) ────────────────────────────────────────────────

export const memoryConfigSchema = z.strictObject({
  /**
   * Confidential-tier content may use LOCAL (Ollama) embeddings when this
   * operator opt-in is enabled — never an external provider. Restricted-tier
   * content is never embedded at all, opt-in or not.
   */
  localEmbeddingOptIn: z.boolean().default(false),
  /** Default record lifetime in days (<= 0 disables expiry). */
  defaultTtlDays: z.number().int().default(180),
  /** Default recall result size. */
  recallK: z.number().int().positive().default(8),
});
export type MemoryConfig = z.infer<typeof memoryConfigSchema>;

export function defaultMemory(): MemoryConfig {
  return memoryConfigSchema.parse({});
}

// ─── Budget (zero-cost enforcement) ─────────────────────────────────────────

/**
 * What happens when every free credential for a capability is exhausted.
 * There is deliberately no "escalate-paid" value: automatic paid fallback is
 * unrepresentable in this schema (approved condition, Phase 1 Rev 2).
 * Free-tier exhaustion must surface, queue or fail — never escalate.
 */
export const FREE_EXHAUSTION_POLICIES = ["queue", "fail"] as const;
export type FreeExhaustionPolicy = (typeof FREE_EXHAUSTION_POLICIES)[number];

export const budgetSchema = z.strictObject({
  /**
   * Strict zero-cost by default (approved decision). Both fields are
   * single-valued literals: the configuration schema has no representable
   * state in which paid routing is enabled, so enabling paid usage can only
   * happen through a deliberate schema change with owner approval — never a
   * config flip.
   */
  zeroCostDefault: z.literal(true).default(true),
  paidRoutingEnabled: z.literal(false).default(false),
  onFreeExhaustion: z.enum(FREE_EXHAUSTION_POLICIES).default("queue"),
  requestCeilingPerTask: z.number().int().positive().optional(),
});
export type BudgetConfig = z.infer<typeof budgetSchema>;

export function defaultBudget(): BudgetConfig {
  return { zeroCostDefault: true, paidRoutingEnabled: false, onFreeExhaustion: "queue" };
}

// ─── Data classification ───────────────────────────────────────────────────

export const EXTERNAL_PROCESSING_POLICIES = ["allowed", "deferred", "never"] as const;
// ExternalProcessingPolicy is defined once, next to the policy rationales, in
// ../classification/tiers.js.

export const tierPolicySchema = z.strictObject({
  externalProcessing: z.enum(EXTERNAL_PROCESSING_POLICIES).default("never"),
  eligibleEmbeddingProviders: z.array(z.string()).default([]),
});
export type TierPolicy = z.infer<typeof tierPolicySchema>;

/**
 * Approved eligibility matrix (Phase 1 Rev 2, Section 9.1). The canonical
 * rationales live next to the policies in ../classification/tiers.js.
 */
export function defaultTierPolicies(): Record<DataTier, TierPolicy> {
  return {
    public: {
      externalProcessing: "allowed",
      eligibleEmbeddingProviders: ["gemini-free", "cloudflare-workers-ai", "openrouter-free", "jina-free"],
    },
    internal: {
      externalProcessing: "allowed",
      eligibleEmbeddingProviders: ["cloudflare-workers-ai"],
    },
    confidential: {
      externalProcessing: "deferred",
      eligibleEmbeddingProviders: [],
    },
    restricted: {
      externalProcessing: "never",
      eligibleEmbeddingProviders: [],
    },
  };
}

export const dataTierSchema = z.enum(DATA_TIERS);

export const classificationSchema = z.strictObject({
  /** Unknown content defaults to the most restrictive tier; upgrades only via human labeling or verified public provenance. */
  defaultTier: dataTierSchema.default("restricted"),
  tiers: z.record(z.string(), tierPolicySchema).default(defaultTierPolicies()),
});
export type ClassificationConfig = z.infer<typeof classificationSchema>;

export function defaultClassification(): ClassificationConfig {
  return { defaultTier: "restricted", tiers: defaultTierPolicies() };
}

// ─── Worker (hosting stays undecided until Phase 10) ────────────────────────

export const WORKER_HOSTING_MODES = ["undecided", "self-hosted", "home-server", "free-tier-cloud", "managed"] as const;
export type WorkerHostingMode = (typeof WORKER_HOSTING_MODES)[number];

export const workerSchema = z.strictObject({
  /** Hosting stays undecided until Phase 10 (approved decision); the worker design is hosting-neutral either way. */
  hosting: z.enum(WORKER_HOSTING_MODES).default("undecided"),
  /** The worker connects outbound to the control plane and never accepts inbound connections. Not configurable by design. */
  outboundOnly: z.literal(true).default(true),
  maxConcurrencyPerCredential: z.number().int().positive().default(2),
  maxConcurrencyPerAgent: z.number().int().positive().default(1),
});
export type WorkerConfig = z.infer<typeof workerSchema>;

export function defaultWorker(): WorkerConfig {
  return { hosting: "undecided", outboundOnly: true, maxConcurrencyPerCredential: 2, maxConcurrencyPerAgent: 1 };
}

// ─── Database ──────────────────────────────────────────────────────────────

/**
 * See docs/deploy/database.md: use the direct connection for migrations and
 * the pooled connection for application traffic; transaction-mode poolers do
 * not support protocol-level prepared statements.
 */
export const PREPARED_STATEMENT_MODES = ["auto", "enabled", "disabled"] as const;
export type PreparedStatementMode = (typeof PREPARED_STATEMENT_MODES)[number];

export const SSL_MODES = ["auto", "require", "disable"] as const;
export type SslMode = (typeof SSL_MODES)[number];

export const databaseSchema = z.strictObject({
  /** Pooled connection string for application traffic (e.g. Neon -pooler endpoint, port 6543). */
  pooledUrl: z.string().min(1).optional(),
  /** Direct connection string for migrations and DDL (e.g. Neon direct endpoint, port 5432). */
  directUrl: z.string().min(1).optional(),
  /** auto disables prepared statements on pooled endpoints; enabled/disabled force the setting. */
  preparedStatements: z.enum(PREPARED_STATEMENT_MODES).default("auto"),
  /** auto requires TLS for remote endpoints; require/disable force the setting. */
  ssl: z.enum(SSL_MODES).default("auto"),
});
export type DatabaseConfig = z.infer<typeof databaseSchema>;

export function defaultDatabase(): DatabaseConfig {
  return { preparedStatements: "auto", ssl: "auto" };
}

// ─── Storage ────────────────────────────────────────────────────────────────

export const storageSchema = z.strictObject({
  /**
   * Platform artifacts go through Paperclip's existing storage service
   * (local-disk or S3-compatible providers). The platform never adds a
   * second storage path, so this field only pins the upstream provider.
   */
  provider: z.literal("upstream-storage-service").default("upstream-storage-service"),
});
export type StorageConfig = z.infer<typeof storageSchema>;

export function defaultStorage(): StorageConfig {
  return { provider: "upstream-storage-service" };
}

// ─── Model overrides ──────────────────────────────────────────────────────

/**
 * Per-provider model registry overrides, applied over verified snapshots and
 * discovered models (never replacing them entirely). Configured overrides let
 * an operator pin a context window or free-tier status without a code change;
 * the verified provider definitions remain the source of truth for endpoints,
 * terms and quota scope.
 */
export const modelOverrideSchema = z.strictObject({
  modelId: z.string().min(1),
  displayName: z.string().optional(),
  contextWindow: z.number().int().positive().optional(),
  freeTier: z.enum(["free", "free-local", "paid", "unknown"]).optional(),
  toolCalling: z.boolean().optional(),
  structuredOutput: z.boolean().optional(),
  streaming: z.boolean().optional(),
  note: z.string().optional(),
});
export type ModelOverride = z.infer<typeof modelOverrideSchema>;

export const modelsSchema = z.record(z.string(), z.array(modelOverrideSchema).default([]));
export type ModelsConfig = z.infer<typeof modelsSchema>;

// ─── Credentials (Phase 4: host plugin-config ONLY) ──────────────────────────

/**
 * Credential bindings reach the platform ONLY through the operator's host
 * plugin configuration (ctx.config — secret_ref vault bindings resolved at
 * runtime via ctx.secrets). The configuration FILE cannot carry them: the
 * loader's assertNoSecretKeys guard rejects the key names by design
 * (fail-closed), and no AWP_* environment variable can express them. The
 * env-var bridge (GROQ_API_KEY etc.) remains for the CLI and tests only.
 */
export const credentialBindingSchema = z.strictObject({
  id: z.string().min(1),
  providerId: z.string().min(1),
  label: z.string().optional(),
  /**
   * Quota pool: credentials sharing a poolId share quota (multiple keys in
   * one organization/project/account NEVER multiply capacity). Different
   * pools are legitimately separate accounts/projects.
   */
  poolId: z.string().min(1).optional(),
  /** A host vault secret_ref binding (shape-validated in the registry; never a raw value). */
  secretRef: z.unknown(),
  enabled: z.boolean().optional(),
});
export type CredentialBinding = z.infer<typeof credentialBindingSchema>;

// ─── Routing (Phase 4) ─────────────────────────────────────────────────────

export const routingStrategySchema = z.enum(ROUTING_STRATEGIES);
export type RoutingStrategyConfig = z.infer<typeof routingStrategySchema>;

export const routingConfigSchema = z.strictObject({
  /** Candidate ordering strategy for automatic (free-tier-only) routing. */
  strategy: routingStrategySchema.default("free-first"),
  /** Per-provider weights (weighted strategy). */
  weights: z.record(z.string(), z.number().positive()).default({}),
  /** Per-provider priorities, lower first (priority strategy). */
  priorities: z.record(z.string(), z.number().int()).default({}),
  /** In-flight cap per credential (per-credential concurrency enforcement). */
  maxConcurrentPerCredential: z.number().int().positive().default(2),
  /** In-flight cap per quota pool (shared-quota collapse extends to concurrency). */
  maxConcurrentPerPool: z.number().int().positive().default(4),
  /** How many candidates the fallback chain may try before exhaustion. */
  maxCandidates: z.number().int().positive().default(3),
});
export type RoutingConfig = z.infer<typeof routingConfigSchema>;

export function defaultRouting(): RoutingConfig {
  return routingConfigSchema.parse({});
}

// ─── Runtime stores ─────────────────────────────────────────────────────────

export const runtimeSchema = z.strictObject({
  /** File path of the provider activation state store. Default: ~/.paperclip/awp/provider-state.json */
  providerStatePath: z.string().min(1).optional(),
  /** File path of the paid-authorization store. Default: ~/.paperclip/awp/paid-authorizations.json */
  paidAuthorizationStorePath: z.string().min(1).optional(),
  /** File path of the routing-decision journal. Default: ~/.paperclip/awp/routing-decisions.jsonl */
  routingLogPath: z.string().min(1).optional(),
  /** File path of the research-records journal. Default: ~/.paperclip/awp/research-records.jsonl */
  researchRecordPath: z.string().min(1).optional(),
  /** File path of the workforce state (profiles, tasks, admission ledger). Default: ~/.paperclip/awp/workforce-state.json */
  workforceStatePath: z.string().min(1).optional(),
  /** File path of the approval center store. Default: ~/.paperclip/awp/approvals.json */
  approvalStorePath: z.string().min(1).optional(),
  /** File path of the durable task queue log. Default: ~/.paperclip/awp/task-queue.jsonl */
  taskQueuePath: z.string().min(1).optional(),
  /** File path of the autonomous dev-workflow state. Default: ~/.paperclip/awp/dev-workflows.json */
  devWorkflowStatePath: z.string().min(1).optional(),
});
export type RuntimeConfig = z.infer<typeof runtimeSchema>;

export function defaultRuntime(): RuntimeConfig {
  return {};
}

// ─── Root schema ────────────────────────────────────────────────────────────

export const platformConfigSchema = z
  .strictObject({
    providers: z.record(z.string(), providerActivationSchema).default(defaultProviderActivation()),
    features: featuresSchema.default(defaultFeatures()),
    budget: budgetSchema.default(defaultBudget()),
    classification: classificationSchema.default(defaultClassification()),
    worker: workerSchema.default(defaultWorker()),
    database: databaseSchema.default(defaultDatabase()),
    storage: storageSchema.default(defaultStorage()),
    models: modelsSchema.default({}),
    credentials: z.array(credentialBindingSchema).default([]),
    routing: routingConfigSchema.default(defaultRouting()),
    memory: memoryConfigSchema.default(defaultMemory()),
    research: researchConfigSchema.default(defaultResearch()),
    runtime: runtimeSchema.default(defaultRuntime()),
  })
  .superRefine((config, ctx) => {
    // The four canonical tiers must always be present (the loader merges
    // defaults with user-provided tiers; this is the schema-level safety net).
    for (const tier of DATA_TIERS) {
      if (!config.classification.tiers[tier]) {
        ctx.addIssue({
          code: "custom",
          message: `classification.tiers is missing the required tier "${tier}" — provide all four tiers (public, internal, confidential, restricted) or none`,
        });
      }
    }
    // A tier that never leaves the platform must not list external providers;
    // a deferred tier stays keyword-only until an approved provider exists.
    for (const [tier, policy] of Object.entries(config.classification.tiers)) {
      if (
        (policy.externalProcessing === "never" || policy.externalProcessing === "deferred") &&
        policy.eligibleEmbeddingProviders.length > 0
      ) {
        ctx.addIssue({
          code: "custom",
          message: `classification.tiers.${tier}: externalProcessing "${policy.externalProcessing}" must not list eligible embedding providers`,
        });
      }
    }
    // Paid providers cannot be enabled through configuration — activation
    // requires the explicit owner-approval workflow (Phases 4 and 8), never a
    // config flip. This is the zero-cost enforcement at the schema level.
    for (const [provider, activation] of Object.entries(config.providers)) {
      if (activation.credentialClass === "paid" && activation.enabled) {
        ctx.addIssue({
          code: "custom",
          message: `providers.${provider}: credentialClass "paid" cannot be enabled through configuration (explicit owner approval workflow required)`,
        });
      }
    }
  });
export type PlatformConfig = z.infer<typeof platformConfigSchema>;
