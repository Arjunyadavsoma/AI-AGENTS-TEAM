/**
 * pgvector availability checks for the shared-memory system (Phase 5).
 *
 * Neon supports pgvector on every plan ("CREATE EXTENSION IF NOT EXISTS
 * vector", enabled per database); vanilla local Postgres does not ship the
 * extension. The check distinguishes the two and never assumes availability:
 * the Phase 5 migration verifies pgvector on the actual endpoint before the
 * memory migration runs, and the keyword-search fallback keeps retrieval
 * functional wherever vectors are unavailable.
 */

/** Minimal SQL surface the checks need, satisfied by postgres.js and { rows } clients alike. */
export interface SqlExecutor {
  /**
   * Executes SQL and returns its rows. Params are positional ($1, $2, …):
   * every caller MUST parameterize user-derived values — never interpolate.
   */
  exec(sqlText: string, params?: unknown[]): Promise<Record<string, unknown>[]>;
}

/** Adapts a postgres.js `sql` object (sql.unsafe) to SqlExecutor. */
export function sqlExecutorFromPostgresJs(sql: {
  unsafe(text: string, params?: unknown[]): Promise<unknown>;
}): SqlExecutor {
  return {
    async exec(text, params) {
      const result = await sql.unsafe(text, params);
      if (Array.isArray(result)) return result as Record<string, unknown>[];
      const rows = (result as { rows?: unknown }).rows;
      return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
    },
  };
}

export interface ExtensionStatus {
  extension: string;
  /** The extension can be installed on this server (pg_available_extensions). */
  available: boolean;
  /** The extension is already installed in this database (pg_extension). */
  installed: boolean;
  availableVersion: string | null;
  installedVersion: string | null;
}

export class ExtensionUnavailableError extends Error {
  constructor(public readonly extension: string, public readonly hints: string[]) {
    super(`PostgreSQL extension "${extension}" is not available on this server. ${hints.join(" ")}`);
    this.name = "ExtensionUnavailableError";
  }
}

const EXTENSION_NAME_PATTERN = /^[a-z_][a-z0-9_]*$/;

function assertValidExtensionName(extension: string): void {
  if (!EXTENSION_NAME_PATTERN.test(extension)) {
    throw new Error(`Invalid extension name "${extension}" (expected [a-z_][a-z0-9_]*)`);
  }
}

export async function checkExtensionStatus(executor: SqlExecutor, extension: string): Promise<ExtensionStatus> {
  assertValidExtensionName(extension);
  const availableRows = await executor.exec(
    `SELECT name, default_version, installed_version FROM pg_available_extensions WHERE name = '${extension}'`,
  );
  const installedRows = await executor.exec(`SELECT extversion FROM pg_extension WHERE extname = '${extension}'`);
  const available = availableRows.length > 0;
  const installed = installedRows.length > 0 || availableRows[0]?.installed_version != null;
  return {
    extension,
    available,
    installed,
    availableVersion: ((availableRows[0]?.default_version as string | undefined) ?? null),
    installedVersion:
      ((installedRows[0]?.extversion as string | undefined) ??
        ((availableRows[0]?.installed_version as string | undefined) ?? null)),
  };
}

export async function ensureExtension(
  executor: SqlExecutor,
  extension: string,
): Promise<{ created: boolean; installedVersion: string | null }> {
  assertValidExtensionName(extension);
  const before = await checkExtensionStatus(executor, extension);
  if (!before.available) throw unavailableError(extension);
  if (before.installed) return { created: false, installedVersion: before.installedVersion };
  await executor.exec(`CREATE EXTENSION IF NOT EXISTS "${extension}"`);
  const after = await checkExtensionStatus(executor, extension);
  return { created: after.installed, installedVersion: after.installedVersion };
}

/** pgvector availability for the memory system (Phase 5 gate input). */
export function checkPgVector(executor: SqlExecutor): Promise<ExtensionStatus> {
  return checkExtensionStatus(executor, "vector");
}

/** Installs pgvector when available; never silently continues when it is not. */
export function ensurePgVector(executor: SqlExecutor): Promise<{ created: boolean; installedVersion: string | null }> {
  return ensureExtension(executor, "vector");
}

function unavailableError(extension: string): ExtensionUnavailableError {
  if (extension === "vector") {
    return new ExtensionUnavailableError(extension, [
      "Neon supports pgvector on every plan: connect to the direct endpoint and run CREATE EXTENSION vector in the database that will store vectors (enabled per database, not per project).",
      "For local development, use a Postgres build that ships the vector extension — the embedded Postgres used by tests does not include it, which the availability check reports honestly.",
    ]);
  }
  return new ExtensionUnavailableError(extension, [
    "Install the extension server-side, or use a Postgres build that ships it.",
  ]);
}
