import { describe, expect, it } from "vitest";

import {
  ExtensionUnavailableError,
  checkExtensionStatus,
  checkPgVector,
  ensureExtension,
  ensurePgVector,
  sqlExecutorFromPostgresJs,
  type SqlExecutor,
} from "./pgvector.js";

/**
 * Stateful fake of the Postgres catalog: mirrors the statements the
 * implementation issues (pg_available_extensions, pg_extension, CREATE
 * EXTENSION) so an installed CREATE is visible to the follow-up status check.
 * The same SQL runs against a real cluster in pgvector.embedded.test.ts.
 */
function catalogExecutor(available: Record<string, string>, installed: string[] = []): SqlExecutor & {
  issued: string[];
} {
  const state = { installed: [...installed] };
  const issued: string[] = [];
  return {
    issued,
    async exec(sql) {
      issued.push(sql);
      if (sql.includes("pg_available_extensions")) {
        const name = sql.match(/name = '([a-z0-9_]+)'$/)?.[1];
        if (name && available[name]) {
          return [
            {
              name,
              default_version: available[name],
              installed_version: state.installed.includes(name) ? available[name] : null,
            },
          ];
        }
        return [];
      }
      if (sql.includes("pg_extension")) {
        const name = sql.match(/extname = '([a-z0-9_]+)'$/)?.[1];
        if (name && state.installed.includes(name)) return [{ extversion: available[name] }];
        return [];
      }
      if (sql.startsWith("CREATE EXTENSION")) {
        const name = sql.match(/"([a-z0-9_]+)"/)?.[1];
        if (name && available[name] && !state.installed.includes(name)) state.installed.push(name);
        return [];
      }
      throw new Error(`unexpected sql: ${sql}`);
    },
  };
}

describe("checkExtensionStatus", () => {
  it("reports an available-but-not-installed extension", async () => {
    const status = await checkExtensionStatus(catalogExecutor({ vector: "0.8.0" }), "vector");
    expect(status).toMatchObject({
      extension: "vector",
      available: true,
      installed: false,
      availableVersion: "0.8.0",
      installedVersion: null,
    });
  });

  it("reports an installed extension with its installed version", async () => {
    const status = await checkExtensionStatus(catalogExecutor({ vector: "0.8.0" }, ["vector"]), "vector");
    expect(status.installed).toBe(true);
    expect(status.installedVersion).toBe("0.8.0");
  });

  it("reports an unavailable extension honestly (vanilla local Postgres case)", async () => {
    const status = await checkPgVector(catalogExecutor({ pg_trgm: "1.6" }));
    expect(status).toMatchObject({ extension: "vector", available: false, installed: false });
  });

  it("rejects invalid extension names (injection guard)", async () => {
    await expect(checkExtensionStatus(catalogExecutor({}), "vector; DROP TABLE x")).rejects.toThrow(
      /Invalid extension name/,
    );
  });
});

describe("ensureExtension", () => {
  it("installs an available extension and reports it as created", async () => {
    const executor = catalogExecutor({ vector: "0.8.0" });
    const result = await ensureExtension(executor, "vector");
    expect(result.created).toBe(true);
    expect(result.installedVersion).toBe("0.8.0");
    expect(executor.issued.some((sql) => sql === 'CREATE EXTENSION IF NOT EXISTS "vector"')).toBe(true);
  });

  it("does not re-issue CREATE EXTENSION when already installed", async () => {
    const executor = catalogExecutor({ vector: "0.8.0" }, ["vector"]);
    const result = await ensureExtension(executor, "vector");
    expect(result.created).toBe(false);
    expect(result.installedVersion).toBe("0.8.0");
    expect(executor.issued.some((sql) => sql.startsWith("CREATE EXTENSION"))).toBe(false);
  });

  it("never silently continues when the extension is unavailable", async () => {
    const executor = catalogExecutor({});
    await expect(ensurePgVector(executor)).rejects.toBeInstanceOf(ExtensionUnavailableError);
    expect(executor.issued.some((sql) => sql.startsWith("CREATE EXTENSION"))).toBe(false);
  });

  it("pgvector hints point at Neon enablement and local builds", async () => {
    await expect(ensurePgVector(catalogExecutor({}))).rejects.toThrow(/Neon supports pgvector on every plan/);
  });
});

describe("sqlExecutorFromPostgresJs", () => {
  it("adapts postgres.js array results and { rows } client shapes", async () => {
    const pgArray = sqlExecutorFromPostgresJs({ unsafe: async () => [{ a: 1 }] });
    await expect(pgArray.exec("SELECT 1")).resolves.toEqual([{ a: 1 }]);
    const pgRows = sqlExecutorFromPostgresJs({ unsafe: async () => ({ rows: [{ a: 2 }] }) });
    await expect(pgRows.exec("SELECT 2")).resolves.toEqual([{ a: 2 }]);
  });
});
