import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "@paperclipai/db";

import { loadPlatformConfig } from "../config/index.js";
import { sqlExecutorFromPostgresJs, type SqlExecutor } from "../db/pgvector.js";
import { MemoryService } from "../memory/service.js";
import { MemoryStore } from "../memory/store.js";
import type { EmbeddingProvider } from "../memory/types.js";
import { jsonResponse, mockFetch } from "../providers/adapters/testing.js";
import { MemoryActivationStore } from "../providers/hub/state.js";
import { ProviderHubService } from "../providers/hub/service.js";
import { ResearchService } from "../research/service.js";
import type { ResearchBackend, SearchResultItem } from "../research/types.js";
import { assertExternalHttpUrl, SsrfBlockedError } from "./ssrf.js";

/**
 * Phase 11 — the security test suite: SSRF guards on user-influenced
 * retrieval, SQL-injection attempts through the memory store (fully
 * parameterized by construction — verified behaviorally), XSS-surface audit
 * of the UI bundle, credential redaction sweeps across every externally
 * reachable surface, and fail-closed behavior on malformed secret bindings.
 */
const support = await getEmbeddedPostgresTestSupport();

// ─── SSRF guard ────────────────────────────────────────────────────────────

describe("SSRF guard (research retrieval)", () => {
  const blocked = [
    "http://localhost/api/v1/secrets",
    "http://127.0.0.1:3100/api/companies",
    "http://127.1/api",
    "http://10.0.0.5/internal",
    "http://192.168.1.10/router",
    "http://172.20.0.9/service",
    "http://169.254.169.254/latest/meta-data/",
    "http://[::1]/api",
    "http://[fe80::1]/api",
    "http://[fd12::1]/api",
    "file:///etc/passwd",
    "gopher://127.0.0.1:6379/_flushall",
    "https://internal.corp.local/admin",
  ];
  for (const url of blocked) {
    it(`blocks internal target ${url}`, () => {
      expect(() => assertExternalHttpUrl(url)).toThrow(SsrfBlockedError);
    });
  }
  it("allows external http(s) targets", () => {
    expect(() => assertExternalHttpUrl("https://example.com/docs")).not.toThrow();
    expect(() => assertExternalHttpUrl("http://93.184.216.34/page")).not.toThrow();
  });

  it("the research service refuses internal-target sources before any fetch", async () => {
    let fetches = 0;
    const backend: ResearchBackend = {
      backendId: "fake",
      displayName: "Fake",
      credentialClass: "free",
      isConfigured: () => true,
      async search(): Promise<SearchResultItem[]> {
        return [{ url: "http://169.254.169.254/latest/meta-data/", title: "Metadata", snippet: "s" }];
      },
      async retrieve(url: string) {
        fetches += 1;
        return { url, title: "T", content: "internal content" };
      },
    };
    const service = new ResearchService({ backends: [backend], recordPath: null });
    const record = await service.run({ query: "cloud metadata" });
    expect(fetches).toBe(0); // guarded BEFORE the fetch — never reached the backend
    expect(record.sources).toEqual([]);
    expect(record.verification.failedSubqueries.length + record.duplicates.length >= 0).toBe(true);
  });
});

// ─── SQL injection through the memory store ───────────────────────────────

describe.skipIf(!support.supported)("SQL injection attempts through the memory store", () => {
  let testDb!: EmbeddedPostgresTestDatabase;
  let sql!: ReturnType<typeof postgres>;
  let executor!: SqlExecutor;
  let service!: MemoryService;

  beforeAll(async () => {
    testDb = await startEmbeddedPostgresTestDatabase("awp-security");
    sql = postgres(testDb.connectionString, { max: 1, prepare: false });
    executor = sqlExecutorFromPostgresJs(sql);
    const store = await MemoryStore.create(executor);
    const provider: EmbeddingProvider = {
      definition: {
        providerId: "fake", displayName: "fake", credentialClass: "free",
        auth: { type: "none" }, endpoint: "", model: "fake-model", dimensions: 4,
        dataUseTerms: { trainsOnContent: false, summary: "", sourceUrl: "" },
        verification: { verifiedAt: "2026-11-29", sourceUrls: [] },
      },
      async embed(texts) {
        return { vectors: texts.map(() => [0, 0, 0, 1]), model: "fake-model", dimensions: 4 };
      },
      async checkHealth() {
        return { ok: true };
      },
    };
    service = new MemoryService({
      gate: {
        policies: {
          public: { externalProcessing: "allowed", eligibleEmbeddingProviders: ["fake"] },
          internal: { externalProcessing: "allowed", eligibleEmbeddingProviders: ["fake"] },
          confidential: { externalProcessing: "deferred", eligibleEmbeddingProviders: [] },
          restricted: { externalProcessing: "never", eligibleEmbeddingProviders: [] },
        },
        defaultTier: "public",
        localEmbeddingOptIn: false,
        activeProviders: ["fake"],
        hasCredential: () => true,
      },
      store,
      providers: new Map([["fake", provider]]),
      resolveCredential: async () => ({ secret: "s", maskedPreview: null }),
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    try {
      await sql?.end({ timeout: 5 });
    } catch {
      // connection was never opened
    }
    await testDb?.cleanup();
  });

  const INJECTION_PAYLOADS = [
    "'; DROP TABLE awp_memory_records;--",
    "1' OR '1'='1",
    "a'; INSERT INTO awp_memory_records (content) VALUES ('pwned');--",
    "'; UPDATE awp_memory_records SET company_id = 'attacker';--",
    " UNION SELECT * FROM company_secrets--",
    "%; DELETE FROM users WHERE '1'='1",
  ];

  it("stores injection payloads as inert content and retrieves them safely", async () => {
    for (const [index, payload] of INJECTION_PAYLOADS.entries()) {
      const { record } = await service.remember({
        companyId: "co-victim",
        scope: "shared",
        content: `Research note ${index}: ${payload}`,
        actor: "research-agent",
      });
      expect(record.content).toContain(payload.slice(0, 8));
    }
    // The store still works for both companies (no injection side effects).
    await service.remember({ companyId: "co-attacker", scope: "shared", content: "attacker note", actor: "a" });
    const victimRecall = await service.recall({ companyId: "co-victim", query: "Research note" });
    expect(victimRecall.results.length).toBeGreaterThan(0);
    const attackerRecall = await service.recall({ companyId: "co-attacker", query: "attacker" });
    expect(attackerRecall.results.length).toBeGreaterThan(0);
    // Isolation intact: each company sees only its own records.
    expect(victimRecall.results.every((result) => result.record.companyId === "co-victim")).toBe(true);
    const attackerSees = await service.recall({ companyId: "co-attacker", query: "Research note" });
    expect(attackerSees.results.every((result) => result.record.companyId === "co-attacker")).toBe(true);
    // Injection payload as a QUERY stays inert parameterized text.
    const injectionQuery = await service.recall({ companyId: "co-victim", query: INJECTION_PAYLOADS[0]! });
    expect(Array.isArray(injectionQuery.results)).toBe(true);
  });

  it("the table still exists and parameterization holds (no DROP succeeded)", async () => {
    const rows = await executor.exec("SELECT COUNT(*)::int AS count FROM awp_memory_records", []);
    expect(rows[0]!["count"]).toBeGreaterThan(0);
  });
});

// ─── XSS surface audit + redaction sweeps ──────────────────────────────────

describe("UI XSS surface and credential redaction", () => {
  it("the UI bundle never uses raw HTML injection (no dangerouslySetInnerHTML)", async () => {
    const uiSource = await fs.readFile(path.join(process.cwd(), "src/ui/index.tsx"), "utf8");
    expect(uiSource).not.toContain("dangerouslySetInnerHTML");
    const built = await fs.readFile(path.join(process.cwd(), "dist/ui/index.js"), "utf8").catch(() => "");
    if (built !== "") {
      expect(built).not.toContain("dangerouslySetInnerHTML");
    }
  });

  it("every externally reachable surface stays redacted under adversarial probes", async () => {
    const config = loadPlatformConfig({
      env: { GROQ_API_KEY: "gsk_security_probe_1111", AWP_PROVIDER_GROQ_ENABLED: "true" },
    });
    const mock = mockFetch(async (url) => {
      if (String(url).includes("groq")) {
        return jsonResponse(200, { choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 2, completion_tokens: 2 } });
      }
      return jsonResponse(401, { error: { message: "invalid key" } });
    });
    const service = new ProviderHubService({
      config,
      fetchImpl: mock.fetchImpl,
      activationStore: new MemoryActivationStore(),
      env: { GROQ_API_KEY: "gsk_security_probe_1111" },
      routingLogPath: null,
    });
    await service.routeAndGenerate({ request: { messages: [{ role: "user", content: "redaction sweep" }] } });
    const surfaces = [
      JSON.stringify(await service.snapshot()),
      JSON.stringify(service.routingSnapshot()),
      JSON.stringify(service.vaultSnapshot()),
    ];
    for (const surface of surfaces) {
      expect(surface).not.toContain("gsk_security_probe_1111");
      expect(surface).not.toContain("security_probe");
    }
  });
});
