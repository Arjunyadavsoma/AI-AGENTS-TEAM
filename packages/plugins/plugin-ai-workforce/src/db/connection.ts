/**
 * Database connection foundation for Neon PostgreSQL compatibility.
 *
 * Codifies the guidance in docs/deploy/database.md — use the direct
 * connection for migrations and the pooled connection for application
 * traffic, and disable protocol-level prepared statements behind
 * transaction-mode poolers — and adds endpoint detection so callers get the
 * right connection for the right purpose without guessing from hostnames.
 */

export interface DatabaseEndpointInfo {
  host: string;
  port: number;
  /** localhost / loopback / embedded Postgres. */
  isLocal: boolean;
  /** *.neon.tech / *.neon.build endpoints. */
  isNeon: boolean;
  /** Neon -pooler host, port 6543, or an explicit pgbouncer=true parameter. */
  isPooled: boolean;
  /** Remote endpoints require TLS; an explicit sslmode=disable wins over this. */
  sslRequired: boolean;
}

export class InvalidDatabaseUrlError extends Error {
  constructor(public readonly url: string, reason: string) {
    super(`Invalid database URL "${url}": ${reason}`);
    this.name = "InvalidDatabaseUrlError";
  }
}

export class PooledMigrationUrlError extends Error {
  constructor(public readonly url: string) {
    super(
      `Migrations and DDL must run over a direct (non-pooled) connection, but a transaction-mode pooler endpoint was provided ("${url}"). ` +
        "Provide database.directUrl (AWP_DATABASE_DIRECT_URL) — for Neon, the direct endpoint on port 5432 — and keep the pooled endpoint for application traffic. " +
        "See docs/deploy/database.md.",
    );
    this.name = "PooledMigrationUrlError";
  }
}

export function classifyDatabaseUrl(url: string): DatabaseEndpointInfo {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new InvalidDatabaseUrlError(url, "not a valid URL");
  }
  const protocol = parsed.protocol.replace(":", "");
  if (protocol !== "postgres" && protocol !== "postgresql") {
    throw new InvalidDatabaseUrlError(url, `expected postgres:// or postgresql://, got ${parsed.protocol || "(none)"}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!host) throw new InvalidDatabaseUrlError(url, "missing host");

  const sslmode = parsed.searchParams.get("sslmode") ?? parsed.searchParams.get("ssl");
  const explicitDisable = sslmode === "disable" || sslmode === "false";
  const isLocal =
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host.endsWith(".localhost");
  const isNeon = host.endsWith(".neon.tech") || host.endsWith(".neon.build");
  const isPooled =
    host.includes("-pooler") ||
    parsed.port === "6543" ||
    parsed.searchParams.get("pgbouncer") === "true";

  return {
    host,
    port: parsed.port ? Number(parsed.port) : 5432,
    isLocal,
    isNeon,
    isPooled,
    sslRequired: !isLocal && !explicitDisable,
  };
}

export interface ApplicationConnectionOptions {
  preparedStatements?: "auto" | "enabled" | "disabled";
  ssl?: "auto" | "require" | "disable";
}

export interface ApplicationConnection {
  /** Connection string, with TLS ensured for remote Neon endpoints that omit it. */
  url: string;
  /** Recommended postgres.js `prepare` value: false behind transaction-mode poolers. */
  preparedStatements: boolean;
  ssl: boolean;
}

/**
 * Resolves the connection application traffic should use. Pooled endpoints
 * get prepared statements disabled (unless explicitly forced), and remote
 * endpoints get TLS enforced (unless explicitly disabled).
 */
export function resolveApplicationConnection(
  url: string,
  options: ApplicationConnectionOptions = {},
): ApplicationConnection {
  const info = classifyDatabaseUrl(url);
  const ssl = options.ssl === "disable" ? false : options.ssl === "require" ? true : info.sslRequired;
  const preparedStatements =
    options.preparedStatements === "enabled"
      ? true
      : options.preparedStatements === "disabled"
        ? false
        : !info.isPooled;
  let normalized = url;
  if (ssl && info.isNeon && !hasSslParameter(url)) {
    normalized = appendParameter(url, "sslmode", "require");
  }
  return { url: normalized, preparedStatements, ssl };
}

export interface MigrationConnection {
  url: string;
  ssl: boolean;
}

export type MigrationConnectionInput = string | { pooledUrl?: string; directUrl?: string };

/**
 * Migrations and DDL must run over a direct (non-pooled) connection:
 * transaction-mode poolers do not support every migration pattern. Prefers
 * directUrl when both are given and throws with actionable guidance when only
 * a pooled URL is available.
 */
export function resolveMigrationConnection(input: MigrationConnectionInput): MigrationConnection {
  const direct = typeof input === "string" ? input : input.directUrl;
  if (direct) {
    return migrationConnectionFor(direct);
  }
  const pooled = typeof input === "string" ? undefined : input.pooledUrl;
  if (pooled) {
    return migrationConnectionFor(pooled);
  }
  throw new Error("No database URL provided for migrations: set AWP_DATABASE_DIRECT_URL (or pass a URL).");
}

function migrationConnectionFor(url: string): MigrationConnection {
  const info = classifyDatabaseUrl(url);
  if (info.isPooled) throw new PooledMigrationUrlError(url);
  return { url, ssl: info.sslRequired };
}

function hasSslParameter(url: string): boolean {
  const parsed = new URL(url);
  return parsed.searchParams.has("sslmode") || parsed.searchParams.has("ssl");
}

function appendParameter(url: string, key: string, value: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set(key, value);
  return parsed.toString();
}
