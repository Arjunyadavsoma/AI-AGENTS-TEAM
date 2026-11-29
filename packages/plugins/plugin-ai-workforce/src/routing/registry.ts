import { maskSecret } from "../providers/credentials.js";
import {
  PROVIDER_CREDENTIAL_ENV_VARS,
  PROVIDER_DEFINITIONS,
  providerDefinitionById,
} from "../providers/definitions.js";
import type { AdapterSecret } from "../providers/types.js";
import type {
  CredentialRecord,
  CredentialStatus,
  QuotaPoolInfo,
  SecretsClient,
  SecretRefBinding,
} from "./types.js";
import { isSecretRefBinding } from "./types.js";

/**
 * Credential registry (Phase 4): multiple authorized provider credentials,
 * grouped into quota pools. Raw credential values are NEVER stored — records
 * carry references (secret_ref bindings or env-var names) and masked
 * previews only; values resolve server-side per call through the host's
 * secrets client (ctx.secrets) for host-config credentials, or the env
 * bridge for CLI/tests.
 *
 * Quota-pool rule (executable): credentials sharing a poolId share quota.
 * Two keys from one organization/project/account go in ONE pool — they never
 * multiply capacity. Two pools (legitimately separate accounts/projects)
 * are separate capacity.
 */

export interface ConfigCredentialInput {
  id: string;
  providerId: string;
  label?: string;
  poolId?: string;
  secretRef: unknown;
  enabled?: boolean;
  /** Index in the host config's credentials array — sets the binding configPath (credentials.{index}.secretRef). */
  configIndex?: number;
}

export interface CredentialRegistryOptions {
  /** Env bridge (CLI/tests/local runs). Under the host this yields nothing — by host design. */
  env?: Record<string, string | undefined>;
  /** Credential bindings from the operator's plugin configuration (host vault). */
  configCredentials?: ConfigCredentialInput[];
  /** The host's ctx.secrets (narrow interface). */
  secretsClient?: SecretsClient;
  companyId?: string;
  maxConcurrentPerCredential?: number;
  maxConcurrentPerPool?: number;
}

export interface ResolvedAdapterSecret extends AdapterSecret {
  credentialId: string | null;
}

const DEFAULT_MAX_CONCURRENT_PER_CREDENTIAL = 2;
const DEFAULT_MAX_CONCURRENT_PER_POOL = 4;

export class CredentialRegistry {
  private readonly records = new Map<string, CredentialRecord>();
  private readonly pools = new Map<string, QuotaPoolInfo>();
  private readonly env: Record<string, string | undefined>;
  private readonly secretsClient: SecretsClient | undefined;
  private readonly companyId: string | undefined;
  private readonly maxPerCredential: number;
  private readonly maxPerPool: number;
  private readonly inFlight = new Map<string, number>();
  private readonly poolInFlight = new Map<string, number>();

  constructor(options: CredentialRegistryOptions = {}) {
    this.env = options.env ?? {};
    this.secretsClient = options.secretsClient;
    this.companyId = options.companyId;
    this.maxPerCredential = options.maxConcurrentPerCredential ?? DEFAULT_MAX_CONCURRENT_PER_CREDENTIAL;
    this.maxPerPool = options.maxConcurrentPerPool ?? DEFAULT_MAX_CONCURRENT_PER_POOL;
    this.registerLocalCredentials();
    this.registerEnvCredentials();
    this.registerConfigCredentials(options.configCredentials ?? []);
    this.rebuildPools();
  }

  // ─── Registration ────────────────────────────────────────────────────────

  /** Local providers (auth type "none", e.g. Ollama) get a synthetic local record. */
  private registerLocalCredentials(): void {
    const now = new Date().toISOString();
    for (const definition of PROVIDER_DEFINITIONS) {
      if (definition.auth.type !== "none") continue;
      const id = `${definition.providerId}:local`;
      this.records.set(id, {
        id,
        providerId: definition.providerId,
        label: "Local (no credential)",
        source: "auth-none",
        poolId: `${definition.providerId}:local`,
        enabled: true,
        status: "valid",
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  private registerEnvCredentials(): void {
    const now = new Date().toISOString();
    for (const [providerId, envVar] of Object.entries(PROVIDER_CREDENTIAL_ENV_VARS)) {
      if (!envVar) continue;
      const value = this.env[envVar];
      if (!value || value.trim() === "") continue;
      const id = `${providerId}:env`;
      this.records.set(id, {
        id,
        providerId,
        label: `Environment (${envVar})`,
        source: "env",
        envVar,
        poolId: `${providerId}:env`,
        enabled: true,
        status: "unknown",
        maskedPreview: maskSecret(value),
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  private registerConfigCredentials(inputs: ConfigCredentialInput[]): void {
    const now = new Date().toISOString();
    for (const input of inputs) {
      if (!input?.id || !input.providerId) continue;
      if (!providerDefinitionById(input.providerId)) continue;
      if (!isSecretRefBinding(input.secretRef)) continue; // fail closed: malformed bindings are ignored
      const id = `${input.providerId}:${input.id}`;
      if (this.records.has(id)) continue;
      this.records.set(id, {
        id,
        providerId: input.providerId,
        label: input.label?.trim() || `Credential ${input.id}`,
        source: "host-config",
        secretRef: input.secretRef,
        // Same pool unless the operator explicitly separates accounts/projects.
        poolId: input.poolId?.trim() || `${input.providerId}:default`,
        // The host writes binding rows at the config-array index path; the
        // registry must resolve with that exact path (binding_missing otherwise).
        configPath:
          input.configIndex !== undefined
            ? `credentials.${input.configIndex}.secretRef`
            : `credentials.${input.id}.secretRef`,
        enabled: input.enabled !== false,
        status: "unknown",
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  private rebuildPools(): void {
    this.pools.clear();
    for (const record of this.records.values()) {
      const definition = providerDefinitionById(record.providerId);
      if (!definition) continue;
      let pool = this.pools.get(record.poolId);
      if (!pool) {
        pool = {
          poolId: record.poolId,
          providerId: record.providerId,
          scopeLevel: definition.quotaScope.level,
          credentialIds: [],
          limits: definition.quotaLimits ?? null,
        };
        this.pools.set(record.poolId, pool);
      }
      pool.credentialIds.push(record.id);
    }
  }

  // ─── Queries ────────────────────────────────────────────────────────────

  list(providerId?: string): CredentialRecord[] {
    const all = [...this.records.values()];
    return providerId ? all.filter((record) => record.providerId === providerId) : all;
  }

  get(credentialId: string): CredentialRecord | undefined {
    return this.records.get(credentialId);
  }

  poolInfos(): QuotaPoolInfo[] {
    return [...this.pools.values()];
  }

  /** Credentials that can serve a provider right now (enabled only). */
  usableRecords(providerId: string): CredentialRecord[] {
    return this.list(providerId).filter((record) => record.enabled);
  }

  hasCredential(providerId: string): boolean {
    return this.usableRecords(providerId).length > 0 || providerDefinitionById(providerId)?.auth.type === "none";
  }

  // ─── Resolution (values never persisted) ────────────────────────────────

  /**
   * Resolves the execution-time secret for a provider, preferring an explicit
   * credential, then validated ones, then unknown ones. The raw value exists
   * only inside the returned AdapterSecret for the adapter call. Resolution
   * failures are fail-closed: secret stays undefined and the credential is
   * marked unresolvable.
   */
  async resolveAdapterSecret(providerId: string, credentialId?: string): Promise<ResolvedAdapterSecret> {
    const definition = providerDefinitionById(providerId);
    if (!definition) throw new Error(`Unknown provider "${providerId}"`);
    if (definition.auth.type === "none") {
      return { providerId, reference: "local (no credential)", maskedPreview: null, credentialId: null };
    }
    const candidates = this.usableRecords(providerId);
    const chosen =
      (credentialId ? candidates.find((record) => record.id === credentialId) : undefined) ??
      candidates.find((record) => record.status === "valid") ??
      candidates.find((record) => record.status === "unknown") ??
      candidates[0];
    if (!chosen) {
      // No usable credential: the same fail-closed shape Phase 3 used (configured=false).
      const envVar = PROVIDER_CREDENTIAL_ENV_VARS[providerId];
      return { providerId, reference: envVar ? `env:${envVar}` : "unresolved", maskedPreview: null, credentialId: null };
    }
    if (chosen.source === "env") {
      const value = this.env[chosen.envVar!];
      if (!value || value.trim() === "") {
        this.setStatus(chosen.id, "unresolvable", "environment variable is no longer set");
        return { providerId, reference: `env:${chosen.envVar}`, maskedPreview: null, credentialId: null };
      }
      return {
        providerId,
        reference: `env:${chosen.envVar}`,
        maskedPreview: maskSecret(value),
        secret: value,
        credentialId: chosen.id,
      };
    }
    // host-config: resolve through the host vault, per call (rotation-safe).
    if (!this.secretsClient) {
      this.setStatus(chosen.id, "unresolvable", "no secrets client configured (the host must provide ctx.secrets)");
      return { providerId, reference: `secret:${chosen.secretRef!.secretId}`, maskedPreview: null, credentialId: null };
    }
    try {
      const value = await this.secretsClient.resolve(chosen.secretRef! as SecretRefBinding, {
        companyId: this.companyId,
        configPath: chosen.configPath,
      });
      if (!value || value.trim() === "") {
        throw new Error("resolved secret is empty");
      }
      this.setStatus(chosen.id, "valid");
      this.records.get(chosen.id)!.maskedPreview = maskSecret(value);
      return {
        providerId,
        reference: `secret:${chosen.secretRef!.secretId}`,
        maskedPreview: maskSecret(value),
        secret: value,
        credentialId: chosen.id,
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.setStatus(chosen.id, "unresolvable", detail);
      return { providerId, reference: `secret:${chosen.secretRef!.secretId}`, maskedPreview: null, credentialId: null };
    }
  }

  recordValidation(credentialId: string, ok: boolean, detail?: string): void {
    this.setStatus(credentialId, ok ? "valid" : "invalid", ok ? undefined : detail);
  }

  setEnabled(credentialId: string, enabled: boolean): CredentialRecord | undefined {
    const record = this.records.get(credentialId);
    if (record) {
      record.enabled = enabled;
      record.updatedAt = new Date().toISOString();
    }
    return record;
  }

  private setStatus(credentialId: string, status: CredentialStatus, detail?: string): void {
    const record = this.records.get(credentialId);
    if (!record) return;
    record.status = status;
    record.lastValidatedAt = new Date().toISOString();
    record.updatedAt = record.lastValidatedAt;
    if (status === "valid") record.lastError = undefined;
    if (detail) record.lastError = detail;
  }

  // ─── In-flight admission (per credential and per pool) ────────────────────

  /** Returns false when the credential's or its pool's concurrency cap is reached. */
  begin(credentialId: string | null): boolean {
    if (!credentialId) return true; // local/no-credential execution is unthrottled
    const record = this.records.get(credentialId);
    if (!record) return false;
    const credentialCount = this.inFlight.get(credentialId) ?? 0;
    if (credentialCount >= this.maxPerCredential) return false;
    const poolCount = this.poolInFlight.get(record.poolId) ?? 0;
    if (poolCount >= this.maxPerPool) return false;
    this.inFlight.set(credentialId, credentialCount + 1);
    this.poolInFlight.set(record.poolId, poolCount + 1);
    return true;
  }

  end(credentialId: string | null): void {
    if (!credentialId) return;
    const record = this.records.get(credentialId);
    const next = (this.inFlight.get(credentialId) ?? 1) - 1;
    if (next <= 0) this.inFlight.delete(credentialId);
    else this.inFlight.set(credentialId, next);
    if (record) {
      const poolNext = (this.poolInFlight.get(record.poolId) ?? 1) - 1;
      if (poolNext <= 0) this.poolInFlight.delete(record.poolId);
      else this.poolInFlight.set(record.poolId, poolNext);
    }
  }

  inFlightSnapshot(): Array<{ credentialId: string; inFlight: number; poolId: string; poolInFlight: number }> {
    return [...this.inFlight.entries()].map(([credentialId, count]) => {
      const record = this.records.get(credentialId);
      return {
        credentialId,
        inFlight: count,
        poolId: record?.poolId ?? "unknown",
        poolInFlight: this.poolInFlight.get(record?.poolId ?? "unknown") ?? 0,
      };
    });
  }
}
