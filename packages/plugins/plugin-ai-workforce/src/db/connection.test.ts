import { describe, expect, it } from "vitest";

import {
  InvalidDatabaseUrlError,
  PooledMigrationUrlError,
  classifyDatabaseUrl,
  resolveApplicationConnection,
  resolveMigrationConnection,
} from "./connection.js";

const NEON_DIRECT = "postgres://user:pass@ep-quiet-math-123456.us-east-2.aws.neon.tech/neondb?sslmode=require";
const NEON_POOLED = "postgres://user:pass@ep-quiet-math-123456-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require";

describe("classifyDatabaseUrl", () => {
  it("classifies a local connection", () => {
    const info = classifyDatabaseUrl("postgres://paperclip:paperclip@localhost:5432/paperclip");
    expect(info).toMatchObject({ host: "localhost", port: 5432, isLocal: true, isNeon: false, isPooled: false, sslRequired: false });
  });

  it("classifies a Neon direct endpoint", () => {
    const info = classifyDatabaseUrl(NEON_DIRECT);
    expect(info).toMatchObject({ isNeon: true, isPooled: false, isLocal: false, sslRequired: true });
  });

  it("classifies a Neon pooled endpoint (-pooler host)", () => {
    const info = classifyDatabaseUrl(NEON_POOLED);
    expect(info.isNeon).toBe(true);
    expect(info.isPooled).toBe(true);
  });

  it("treats port 6543 and pgbouncer=true as pooled (non-Neon PgBouncer)", () => {
    expect(classifyDatabaseUrl("postgres://u:p@db.internal:6543/app").isPooled).toBe(true);
    expect(classifyDatabaseUrl("postgres://u:p@db.internal:5432/app?pgbouncer=true").isPooled).toBe(true);
  });

  it("rejects non-postgres URLs and garbage", () => {
    expect(() => classifyDatabaseUrl("not a url")).toThrow(InvalidDatabaseUrlError);
    expect(() => classifyDatabaseUrl("http://example.com")).toThrow(InvalidDatabaseUrlError);
  });
});

describe("resolveApplicationConnection", () => {
  it("keeps prepared statements on a direct local connection", () => {
    const conn = resolveApplicationConnection("postgres://paperclip:paperclip@localhost:5432/paperclip");
    expect(conn.preparedStatements).toBe(true);
    expect(conn.ssl).toBe(false);
    expect(conn.url).toBe("postgres://paperclip:paperclip@localhost:5432/paperclip");
  });

  it("disables prepared statements behind a pooled endpoint and ensures TLS for Neon", () => {
    const conn = resolveApplicationConnection(
      "postgres://user:pass@ep-x-123456-pooler.us-east-2.aws.neon.tech/neondb",
    );
    expect(conn.preparedStatements).toBe(false);
    expect(conn.ssl).toBe(true);
    expect(conn.url).toContain("sslmode=require");
  });

  it("respects an explicit sslmode already present (no duplicate parameter)", () => {
    const conn = resolveApplicationConnection("postgres://user:pass@ep-x-123456.us-east-2.aws.neon.tech/db?sslmode=require");
    expect((conn.url.match(/sslmode/g) ?? []).length).toBe(1);
  });

  it("honors forced prepared-statement and ssl modes", () => {
    const forced = resolveApplicationConnection("postgres://u:p@db-pooler.internal:6543/app", {
      preparedStatements: "enabled",
    });
    expect(forced.preparedStatements).toBe(true);
    const disabled = resolveApplicationConnection("postgres://u:p@db.internal:5432/app", {
      ssl: "disable",
    });
    expect(disabled.ssl).toBe(false);
  });
});

describe("resolveMigrationConnection", () => {
  it("prefers the direct URL when both are provided", () => {
    const conn = resolveMigrationConnection({ pooledUrl: NEON_POOLED, directUrl: NEON_DIRECT });
    expect(conn.url).toBe(NEON_DIRECT);
    expect(conn.ssl).toBe(true);
  });

  it("rejects a pooled-only setup with actionable guidance", () => {
    expect(() => resolveMigrationConnection({ pooledUrl: NEON_POOLED })).toThrow(PooledMigrationUrlError);
  });

  it("accepts a single non-pooled URL (local dev)", () => {
    const conn = resolveMigrationConnection("postgres://paperclip:paperclip@localhost:5432/paperclip");
    expect(conn.ssl).toBe(false);
  });

  it("rejects a single pooled URL for migrations", () => {
    expect(() => resolveMigrationConnection(NEON_POOLED)).toThrow(/direct/);
  });

  it("fails clearly when no URL is provided", () => {
    expect(() => resolveMigrationConnection({})).toThrow(/No database URL/);
  });
});
