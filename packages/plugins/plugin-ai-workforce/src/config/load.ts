import { z } from "zod";

import {
  FEATURES,
  ROLLOUT_PROVIDER_IDS,
  defaultProviderActivation,
  defaultTierPolicies,
  platformConfigSchema,
  type FeatureId,
  type PlatformConfig,
  type RolloutProviderId,
} from "./schema.js";

/**
 * Platform configuration loader.
 *
 * Sources, in precedence order (later wins):
 *   1. Built-in defaults (the approved Phase 1 Rev 2 decisions).
 *   2. Configuration file contents (non-secret values only — enforced).
 *   3. AWP_* environment variables (a fixed allowlist — enforced).
 *
 * Secrets never enter this configuration: there is no field for a provider
 * credential, key-looking fields are rejected outright, and provider
 * credentials live only in Paperclip's encrypted secrets store via
 * connections. The loader fails loudly on typos in both sources.
 */

export class SecretInConfigError extends Error {
  constructor(public readonly keyPath: string) {
    super(
      `Platform configuration must not contain secrets (found "${keyPath}"). ` +
        "Provider credentials belong in Paperclip's encrypted secrets store via connections — never in configuration files or AWP_* environment variables.",
    );
    this.name = "SecretInConfigError";
  }
}

export class UnknownEnvVarError extends Error {
  constructor(public readonly name: string, knownVariables: string[]) {
    super(
      `Unknown AWP_* environment variable "${name}". Known variables: ${knownVariables.join(", ")}. ` +
        "Fix the typo or update the platform loader when adding a new variable.",
    );
    this.name = "UnknownEnvVarError";
  }
}

export class InvalidEnvValueError extends Error {
  constructor(public readonly name: string, public readonly value: string, accepted: string) {
    super(`Invalid value for ${name}: "${value}" (accepted: ${accepted})`);
    this.name = "InvalidEnvValueError";
  }
}

const SECRET_KEY_PATTERN = /(secret|password|passphrase|api[-_]?key|token|credential|private[-_]?key)/i;

/** Rejects any key that looks like a secret, at any depth of the configuration file. */
export function assertNoSecretKeys(value: unknown, path = ""): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const keyPath = path ? `${path}.${key}` : key;
    if (SECRET_KEY_PATTERN.test(key)) throw new SecretInConfigError(keyPath);
    assertNoSecretKeys(child, keyPath);
  }
}

const PROVIDER_ENV_VARS: Record<RolloutProviderId, string> = {
  groq: "AWP_PROVIDER_GROQ_ENABLED",
  gemini: "AWP_PROVIDER_GEMINI_ENABLED",
  openrouter: "AWP_PROVIDER_OPENROUTER_ENABLED",
  cerebras: "AWP_PROVIDER_CEREBRAS_ENABLED",
  sambanova: "AWP_PROVIDER_SAMBANOVA_ENABLED",
  mistral: "AWP_PROVIDER_MISTRAL_ENABLED",
  ollama: "AWP_PROVIDER_OLLAMA_ENABLED",
};

const FEATURE_ENV_VARS: Record<FeatureId, string> = {
  memory: "AWP_FEATURE_MEMORY",
  research: "AWP_FEATURE_RESEARCH",
  workforce: "AWP_FEATURE_WORKFORCE",
  approvals: "AWP_FEATURE_APPROVALS",
  observability: "AWP_FEATURE_OBSERVABILITY",
};

/** The complete allowlist of environment variables this loader accepts. */
export const KNOWN_AWP_ENV_VARS: readonly string[] = [
  ...Object.values(PROVIDER_ENV_VARS),
  ...Object.values(FEATURE_ENV_VARS),
  "AWP_DATABASE_POOLED_URL",
  "AWP_DATABASE_DIRECT_URL",
  "AWP_DATABASE_PREPARED_STATEMENTS",
  "AWP_DATABASE_SSL",
  "AWP_CLASSIFICATION_DEFAULT_TIER",
  "AWP_WORKER_HOSTING",
  "AWP_BUDGET_ON_FREE_EXHAUSTION",
  "AWP_PROVIDER_STATE_PATH",
  "AWP_PAID_AUTHORIZATION_STORE_PATH",
  /**
   * Allowlisted but deliberately NEVER mapped into the configuration: the
   * paid-authorization signing secret is an instance secret read directly by
   * the authorization CLI/authorizer (env-at-instance-level, the same pattern
   * as upstream's PAPERCLIP_TOOL_ACTION_SIGNING_SECRET). It must never appear
   * in a parsed config object, a configuration file, or a log line.
   */
  "AWP_PAID_AUTH_SIGNING_SECRET",
].sort();

export interface LoadPlatformConfigOptions {
  /** Raw parsed configuration document (e.g. contents of awp.config.json). Must contain no secrets — enforced. */
  file?: unknown;
  /** Environment overrides; defaults to process.env. Only the AWP_* allowlist is read. */
  env?: Record<string, string | undefined>;
  /**
   * The operator's host plugin configuration (ctx.config.get()). The ONLY
   * source for credential bindings (secret_ref vault references) and the
   * authoritative routing section. Never contains raw secret values — the
   * host replaces bound fields with vault references.
   */
  hostConfig?: Record<string, unknown>;
}

export function loadPlatformConfig(options: LoadPlatformConfigOptions = {}): PlatformConfig {
  const env = options.env ?? process.env;

  // Fail loudly on unrecognized AWP_* variables so typos never pass silently.
  for (const name of Object.keys(env)) {
    if (name.startsWith("AWP_") && !KNOWN_AWP_ENV_VARS.includes(name)) {
      throw new UnknownEnvVarError(name, [...KNOWN_AWP_ENV_VARS]);
    }
  }

  if (options.file !== undefined) assertNoSecretKeys(options.file);

  const merged = mergeFileWithDefaults(options.file);
  applyHostConfig(merged, options.hostConfig);
  applyEnvOverrides(merged, env);

  const result = platformConfigSchema.safeParse(merged);
  if (!result.success) {
    throw new Error(`Invalid platform configuration:\n${z.prettifyError(result.error)}`);
  }
  return deepFreeze(result.data);
}

/**
 * Merges the recognized host-plugin-config sections (credentials, routing).
 * The file source cannot provide credentials — assertNoSecretKeys rejects
 * credential-shaped keys by design — so secret_ref bindings enter here only.
 */
function applyHostConfig(target: Record<string, unknown>, hostConfig: Record<string, unknown> | undefined): void {
  if (!hostConfig) return;
  if (Array.isArray(hostConfig.credentials)) {
    target.credentials = hostConfig.credentials;
  }
  if (isPlainObject(hostConfig.routing)) {
    const existing = isPlainObject(target.routing) ? target.routing : {};
    target.routing = { ...existing, ...hostConfig.routing };
  }
  if (isPlainObject(hostConfig.research)) {
    const existing = isPlainObject(target.research) ? target.research : {};
    target.research = { ...existing, ...hostConfig.research };
  }
}

/**
 * Merges the file document over the defaults for maps the schema cannot merge
 * by itself. Providers and classification.tiers are ALWAYS seeded with the
 * approved defaults first — including when no file is given — so partial files
 * and env-only configuration can never drop the default entries. This is
 * security-relevant: a paid provider's default credential class must survive
 * any configuration path, because the schema-level paid-enablement check
 * relies on it (an env override enabling such a provider must hit the check,
 * not fabricate a fresh "free"-class entry).
 */
function mergeFileWithDefaults(file: unknown): Record<string, unknown> {
  if (file === null || typeof file !== "object" || Array.isArray(file)) {
    return { providers: defaultProviderActivation(), classification: { tiers: defaultTierPolicies() } };
  }
  const raw = file as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...raw };

  if (raw.providers === undefined) {
    merged.providers = defaultProviderActivation();
  } else if (isPlainObject(raw.providers)) {
    merged.providers = { ...defaultProviderActivation(), ...raw.providers };
  } // else: leave the invalid value in place so the schema rejects it

  const classification = raw.classification;
  if (classification === undefined) {
    merged.classification = { tiers: defaultTierPolicies() };
  } else if (isPlainObject(classification)) {
    const tiers = (classification as Record<string, unknown>).tiers;
    merged.classification = {
      ...classification,
      tiers:
        tiers === undefined
          ? defaultTierPolicies()
          : isPlainObject(tiers)
            ? { ...defaultTierPolicies(), ...tiers }
            : tiers, // invalid value: schema rejects it
    };
  } // else: leave the invalid value in place so the schema rejects it

  return merged;
}

function applyEnvOverrides(target: Record<string, unknown>, env: Record<string, string | undefined>): void {
  for (const feature of FEATURES) {
    const name = FEATURE_ENV_VARS[feature];
    const value = parseBool(name, env[name]);
    if (value !== undefined) setPath(target, ["features", feature], value);
  }
  for (const provider of ROLLOUT_PROVIDER_IDS) {
    const name = PROVIDER_ENV_VARS[provider];
    const value = parseBool(name, env[name]);
    if (value !== undefined) setPath(target, ["providers", provider, "enabled"], value);
  }
  const { AWP_DATABASE_POOLED_URL: pooledUrl, AWP_DATABASE_DIRECT_URL: directUrl } = env;
  if (pooledUrl !== undefined && pooledUrl !== "") setPath(target, ["database", "pooledUrl"], pooledUrl);
  if (directUrl !== undefined && directUrl !== "") setPath(target, ["database", "directUrl"], directUrl);
  const prepared = env.AWP_DATABASE_PREPARED_STATEMENTS;
  if (prepared !== undefined && prepared !== "") setPath(target, ["database", "preparedStatements"], prepared);
  const ssl = env.AWP_DATABASE_SSL;
  if (ssl !== undefined && ssl !== "") setPath(target, ["database", "ssl"], ssl);
  const defaultTier = env.AWP_CLASSIFICATION_DEFAULT_TIER;
  if (defaultTier !== undefined && defaultTier !== "") setPath(target, ["classification", "defaultTier"], defaultTier);
  const hosting = env.AWP_WORKER_HOSTING;
  if (hosting !== undefined && hosting !== "") setPath(target, ["worker", "hosting"], hosting);
  const exhaustion = env.AWP_BUDGET_ON_FREE_EXHAUSTION;
  if (exhaustion !== undefined && exhaustion !== "") setPath(target, ["budget", "onFreeExhaustion"], exhaustion);
  const providerStatePath = env.AWP_PROVIDER_STATE_PATH;
  if (providerStatePath !== undefined && providerStatePath !== "") {
    setPath(target, ["runtime", "providerStatePath"], providerStatePath);
  }
  const paidAuthorizationStorePath = env.AWP_PAID_AUTHORIZATION_STORE_PATH;
  if (paidAuthorizationStorePath !== undefined && paidAuthorizationStorePath !== "") {
    setPath(target, ["runtime", "paidAuthorizationStorePath"], paidAuthorizationStorePath);
  }
  // AWP_PAID_AUTH_SIGNING_SECRET is allowlisted but intentionally never mapped
  // (see KNOWN_AWP_ENV_VARS): it is an instance secret, not configuration.
}

function parseBool(name: string, raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new InvalidEnvValueError(name, raw, "true|1|false|0");
}

function setPath(target: Record<string, unknown>, path: string[], value: unknown): void {
  let node: Record<string, unknown> = target;
  for (let i = 0; i < path.length - 1; i++) {
    const key = path[i];
    const existing = node[key];
    if (existing === null || typeof existing !== "object" || Array.isArray(existing)) {
      const next: Record<string, unknown> = {};
      node[key] = next;
      node = next;
    } else {
      node = existing as Record<string, unknown>;
    }
  }
  node[path[path.length - 1]] = value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}
