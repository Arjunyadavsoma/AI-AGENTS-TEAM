import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { loadPlatformConfig } from "../config/index.js";
import { jsonResponse, mockFetch } from "../providers/adapters/testing.js";
import { MemoryActivationStore } from "../providers/hub/state.js";
import { ProviderHubService } from "../providers/hub/service.js";
import { ResearchService } from "../research/service.js";
import type { ResearchBackend, SearchResultItem } from "../research/types.js";
import { WorkforceService } from "../workforce/service.js";
import { ApprovalService } from "../approvals/service.js";
import { buildOperationsSnapshot } from "./snapshot.js";

/**
 * Phase 9b acceptance: the operations snapshot assembles REAL service state
 * (routing journal, quota ledger, workforce records, research records,
 * approval audit) — every number traces to a live service, unavailable
 * surfaces render as explicitly unavailable, and nothing is fabricated.
 */
const ENV = { GROQ_API_KEY: "gsk_operations_probe_1111" };

function fakeBackend(documents: Record<string, { title: string; content: string }>): ResearchBackend {
  return {
    backendId: "fake",
    displayName: "Fake",
    credentialClass: "free",
    isConfigured: () => true,
    async search(query: string): Promise<SearchResultItem[]> {
      if (query === "broken") throw new Error("search failed");
      return [{ url: "https://a.example/one", title: "A", snippet: "s" }];
    },
    async retrieve(url: string) {
      const document = documents[url];
      if (!document) throw new Error("retrieval failed");
      return { url, ...document };
    },
  };
}

describe("operations snapshot (Phase 9b)", () => {
  let dir: string;
  let hubService: ProviderHubService;
  let mock: ReturnType<typeof mockFetch>;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "awp-operations-"));
    const config = loadPlatformConfig({
      env: { ...ENV, AWP_PROVIDER_GROQ_ENABLED: "true", AWP_PROVIDER_OPENROUTER_ENABLED: "true" },
      file: {
        models: {
          openrouter: [{ modelId: "meta-llama/llama-4-8b:free", freeTier: "free", toolCalling: true, structuredOutput: true, streaming: true }],
        },
      },
    });
    mock = mockFetch(async (url) =>
      jsonResponse(200, {
        choices: [{ message: { content: "ok" } }],
        usage: { prompt_tokens: 5, completion_tokens: 3 },
      }),
    );
    hubService = new ProviderHubService({
      config,
      fetchImpl: mock.fetchImpl,
      activationStore: new MemoryActivationStore(),
      env: ENV,
      routingLogPath: null,
    });
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("assembles real provider, credential and routing state from live services", async () => {
    // Real activity: one routed generation through the free-tier engine.
    await hubService.routeAndGenerate({ request: { messages: [{ role: "user", content: "hello operations" }] } });
    const snapshot = await buildOperationsSnapshot({ hubService }, "co-ops");
    expect(snapshot.providers.total).toBe(7);
    expect(snapshot.providers.enabled).toBe(2);
    expect(snapshot.providers.paid).toBe(2); // cerebras + mistral, never automatic
    expect(snapshot.credentials.total).toBeGreaterThan(0); // the env-bridge groq key
    expect(snapshot.routing.totalRequests).toBe(1);
    expect(snapshot.routing.decisionCounts["selected"]).toBe(1);
    expect(snapshot.routing.topModels.length).toBe(1);
    expect(snapshot.routing.pools.length).toBeGreaterThan(0);
    // Unconfigured surfaces render EXPLICITLY unavailable — never zero-filled lies.
    expect(snapshot.workforce.available).toBe(false);
    expect(snapshot.research.available).toBe(false);
    expect(snapshot.approvals.available).toBe(false);
  });

  it("includes real workforce, research and approval state when configured", async () => {
    const workforce = new WorkforceService({ statePath: path.join(dir, "wf.json"), log: () => undefined });
    await workforce.load();
    await workforce.instantiate("co-ops");
    const task = await workforce.createTask("co-ops", "co-ops:coordination:task-coordinator", "ops task", "d");
    await workforce.admit("co-ops", "co-ops:coordination:task-coordinator", task.taskId, "step-1", "generation");
    await workforce.completeTask("co-ops", task.taskId, "done");

    const research = new ResearchService({
      backends: [fakeBackend({ "https://a.example/one": { title: "Doc", content: "Operations content with 42 real data points across systems." } })],
      recordPath: null,
    });
    await research.run({ query: "topic", subqueries: ["topic"] });

    const approvals = new ApprovalService({ storePath: path.join(dir, "approvals.json"), signingSecret: "ops-secret" });
    await approvals.load();
    await approvals.createRequest({ companyId: "co-ops", actionClass: "public-publishing", description: "publish report", requestedBy: "agent" });

    const snapshot = await buildOperationsSnapshot(
      { hubService, workforceService: workforce, researchService: research, approvalService: approvals },
      "co-ops",
    );
    expect(snapshot.workforce.available).toBe(true);
    expect(snapshot.workforce.profiles).toBe(24);
    expect(snapshot.workforce.tasksByStatus["completed"]).toBe(1);
    expect(snapshot.workforce.admissions).toBe(1);
    expect(snapshot.research.available).toBe(true);
    expect(snapshot.research.recentRecords).toBe(1);
    expect(snapshot.research.totalSources).toBe(1);
    expect(snapshot.research.citationsVerified).toBe(true);
    expect(snapshot.approvals.available).toBe(true);
    expect(snapshot.approvals.byStatus["pending"]).toBe(1);
    expect(snapshot.approvals.auditChainValid).toBe(true);
    expect(snapshot.approvals.auditEntries).toBe(1);
    // No credential material ever leaks into the dashboard DTO.
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("gsk_operations_probe_1111");
    expect(serialized).not.toContain("ops-secret");
  });
});
