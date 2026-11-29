import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";

import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "@paperclipai/db";

import { checkExtensionStatus, checkPgVector, ensurePgVector, sqlExecutorFromPostgresJs, type SqlExecutor } from "./pgvector.js";

/**
 * Real-Postgres verification of the extension checks: the SQL runs against an
 * actual embedded Postgres cluster. Expectations are honest about what that
 * cluster contains: bundled contrib extensions (pg_trgm) are available, while
 * the pgvector extension is not (vanilla Postgres does not ship it — Neon
 * does, on every plan). The suite skips with the support reason when no
 * embedded Postgres can run in this environment.
 */
const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("pgvector checks against a real embedded Postgres", () => {
  let testDb!: EmbeddedPostgresTestDatabase;
  let sql!: ReturnType<typeof postgres>;
  let executor!: SqlExecutor;

  beforeAll(async () => {
    testDb = await startEmbeddedPostgresTestDatabase("awp-pgvector");
    sql = postgres(testDb.connectionString, { max: 1, prepare: false });
    executor = sqlExecutorFromPostgresJs(sql);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    try {
      await sql?.end({ timeout: 5 });
    } catch {
      // connection was never opened
    }
    await testDb?.cleanup();
  });

  it("detects a built-in extension (plpgsql) as the positive control for the installed path", async () => {
    // The embedded Postgres build ships no contrib extensions (pg_trgm is
    // absent — verified in the first run of this test), so the positive
    // control uses plpgsql, which every Postgres database reports as
    // available AND already installed by default — exercising both catalog
    // queries (pg_available_extensions and pg_extension) against a real DB.
    const status = await checkExtensionStatus(executor, "plpgsql");
    expect(status.available).toBe(true);
    expect(status.installed).toBe(true);
    expect(status.installedVersion).toBeTruthy();
  });

  it("reports vector as unavailable on vanilla embedded Postgres and refuses to enable it", async () => {
    const status = await checkPgVector(executor);
    expect(status.available).toBe(false);
    expect(status.installed).toBe(false);
    await expect(ensurePgVector(executor)).rejects.toThrow(/Neon supports pgvector on every plan/);
  });
});
