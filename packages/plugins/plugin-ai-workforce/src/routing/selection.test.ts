import { describe, expect, it } from "vitest";

import { PROVIDER_DEFINITIONS, cerebrasDefinition, geminiDefinition, groqDefinition, ollamaDefinition, openrouterDefinition } from "../providers/definitions.js";
import type { ModelInfo, ProviderDefinition } from "../providers/types.js";
import { RoutingDecisionJournal } from "./analytics.js";
import { QuotaLedger } from "./ledger.js";
import { CredentialRegistry } from "./registry.js";
import {
  RoutingEngine,
  estimateTokens,
  orderCandidates,
  type EngineAccessors,
  type OrderedCandidate,
} from "./selection.js";

function freeModel(providerId: string, modelId: string, caps?: Partial<ModelInfo["capabilities"]>): ModelInfo {
  return {
    providerId,
    modelId,
    capabilities: {
      toolCalling: caps?.toolCalling ?? true,
      structuredOutput: caps?.structuredOutput ?? true,
      streaming: true,
      inputModalities: ["text"],
      outputModalities: ["text"],
    },
    freeTier: providerId === "ollama" ? "free-local" : "free",
    source: "snapshot",
  };
}

function candidate(
  definition: ProviderDefinition,
  modelId: string,
  credentialId: string | null,
  poolId: string | null,
  capabilities?: Partial<ModelInfo["capabilities"]>,
): OrderedCandidate {
  return {
    providerId: definition.providerId,
    modelId,
    credentialId,
    poolId,
    definition,
    capabilities: {
      toolCalling: capabilities?.toolCalling ?? true,
      structuredOutput: capabilities?.structuredOutput ?? true,
      streaming: true,
    },
  };
}

const STRATEGY_CONTEXT = {
  weights: {} as Record<string, number>,
  priorities: {} as Record<string, number>,
  averageLatencyMs: () => null as number | null,
  remainingQuota: () => 1,
  dayRequests: () => 0,
  rotation: 0,
};

describe("routing strategies (orderCandidates)", () => {
  const base = [
    candidate(groqDefinition, "openai/gpt-oss-120b", "groq:a", "groq:p"),
    candidate(geminiDefinition, "gemini-4-hydrogen", "gemini:a", "gemini:p"),
    candidate(openrouterDefinition, "meta-llama/llama-4-8b:free", "openrouter:a", "openrouter:p"),
    candidate(ollamaDefinition, "llama3.2:1b", null, null),
  ];

  it("explicit keeps the verified rollout order", () => {
    expect(orderCandidates("explicit", base, STRATEGY_CONTEXT).map((entry) => entry.providerId)).toEqual([
      "groq",
      "gemini",
      "openrouter",
      "ollama",
    ]);
  });

  it("round-robin rotates by call count", () => {
    const first = orderCandidates("round-robin", base, { ...STRATEGY_CONTEXT, rotation: 0 });
    const second = orderCandidates("round-robin", base, { ...STRATEGY_CONTEXT, rotation: 1 });
    expect(first[0]!.providerId).toBe("groq");
    expect(second[0]!.providerId).toBe("gemini");
    expect(second.map((entry) => entry.providerId)).toEqual(["gemini", "openrouter", "ollama", "groq"]);
  });

  it("weighted orders by configured weight (ties keep rollout order)", () => {
    const ordered = orderCandidates("weighted", base, { ...STRATEGY_CONTEXT, weights: { openrouter: 10 } });
    expect(ordered.map((entry) => entry.providerId)).toEqual(["openrouter", "groq", "gemini", "ollama"]);
  });

  it("priority orders by configured priority number (lower first)", () => {
    const ordered = orderCandidates("priority", base, { ...STRATEGY_CONTEXT, priorities: { gemini: 1, ollama: 2 } });
    expect(ordered.map((entry) => entry.providerId)).toEqual(["gemini", "ollama", "groq", "openrouter"]);
  });

  it("capability orders by capability score (tools + structured + streaming)", () => {
    const weak = { ...base, 0: candidate(groqDefinition, "openai/gpt-oss-20b", "groq:a", "groq:p", { toolCalling: false, structuredOutput: false }) };
    const ordered = orderCandidates("capability", [weak[0]!, base[1]!], STRATEGY_CONTEXT);
    expect(ordered[0]!.providerId).toBe("gemini");
  });

  it("latency orders by average latency (unknown last)", () => {
    const latencies: Record<string, number | null> = { groq: 900, gemini: 100, openrouter: null, ollama: 500 };
    const ordered = orderCandidates("latency", base, { ...STRATEGY_CONTEXT, averageLatencyMs: (id) => latencies[id] ?? null });
    expect(ordered.map((entry) => entry.providerId)).toEqual(["gemini", "ollama", "groq", "openrouter"]);
  });

  it("least-used orders by pool usage today", () => {
    const usage: Record<string, number> = { "groq:p": 30, "gemini:p": 10, "openrouter:p": 20 };
    const ordered = orderCandidates("least-used", base, { ...STRATEGY_CONTEXT, dayRequests: (pool) => usage[pool ?? ""] ?? 0 });
    expect(ordered.map((entry) => entry.providerId)).toEqual(["gemini", "openrouter", "groq", "ollama"]);
  });

  it("most-quota orders by remaining pool quota", () => {
    const remaining: Record<string, number> = { "groq:p": 0.2, "gemini:p": 0.8, "openrouter:p": 0.5 };
    const ordered = orderCandidates("most-quota", base, { ...STRATEGY_CONTEXT, remainingQuota: (pool) => remaining[pool ?? ""] ?? 1 });
    expect(ordered.map((entry) => entry.providerId)).toEqual(["gemini", "openrouter", "groq", "ollama"]);
  });

  it("free-first prefers remote free providers over local", () => {
    const ordered = orderCandidates("free-first", base, STRATEGY_CONTEXT);
    expect(ordered.map((entry) => entry.providerId)).toEqual(["groq", "gemini", "openrouter", "ollama"]);
  });

  it("local-first prefers local providers", () => {
    const ordered = orderCandidates("local-first", base, STRATEGY_CONTEXT);
    expect(ordered[0]!.providerId).toBe("ollama");
  });

  it("estimateTokens is a conservative chars/4 estimate plus output budget", () => {
    const estimate = estimateTokens({
      messages: [{ role: "user", content: "a".repeat(400) }],
      maxOutputTokens: 100,
    });
    expect(estimate).toBe(200);
  });
});

function makeEngine(options?: {
  strategy?: Parameters<RoutingEngine["route"]>[0]["strategy"];
  maxCandidates?: number;
  registry?: CredentialRegistry;
  ledger?: QuotaLedger;
}) {
  // Groq + Gemini credentials so the automatic candidate set is non-empty.
  const registry = options?.registry ?? new CredentialRegistry({
    env: { GROQ_API_KEY: "gsk_engine_probe_1111", GEMINI_API_KEY: "AIza_engine_probe_2222" },
  });
  const ledger =
    options?.ledger ??
    new QuotaLedger({ pools: registry.poolInfos().map((pool) => ({ ...pool, limits: null })) });
  ledger.bindPoolInfo(registry.poolInfos());
  const journal = new RoutingDecisionJournal({ logPath: null });
  const engine = new RoutingEngine(PROVIDER_DEFINITIONS, registry, ledger, journal, {
    strategy: "free-first",
    maxCandidates: options?.maxCandidates ?? 3,
  });
  return { engine, registry, ledger, journal };
}

function accessors(overrides?: Partial<EngineAccessors>): EngineAccessors {
  return {
    isEnabled: async () => true,
    isHealthy: () => ({ healthy: true }),
    freeTierModels: (providerId) => {
      if (providerId === "groq") return [freeModel("groq", "openai/gpt-oss-120b")];
      if (providerId === "gemini") return [freeModel("gemini", "gemini-4-hydrogen")];
      return [];
    },
    averageLatencyMs: () => null,
    ...overrides,
  };
}

const REQUEST: { messages: Array<{ role: "user"; content: string }> } = { messages: [{ role: "user", content: "hello" }] };

describe("RoutingEngine", () => {
  it("never includes paid providers in the automatic candidate set — even credentialed, enabled, authorized", () => {
    const { engine } = makeEngine();
    const registry = new CredentialRegistry({
      env: { CEREBRAS_API_KEY: "csk_paid_probe_1234" },
    });
    const paidEngine = new RoutingEngine(
      PROVIDER_DEFINITIONS,
      registry,
      new QuotaLedger({ pools: registry.poolInfos() }),
      new RoutingDecisionJournal({ logPath: null }),
    );
    const candidates = paidEngine.buildCandidates(
      { request: REQUEST, strategy: "free-first" },
      accessors({ freeTierModels: (providerId) => (providerId === "cerebras" ? [freeModel("cerebras", "gpt-oss-120b")] : []) }),
    );
    expect(candidates.some((entry) => entry.providerId === "cerebras")).toBe(false);
    void engine;
  });

  it("routes to the first viable free-tier candidate and journals the decision", async () => {
    const { engine, journal } = makeEngine();
    const executed: string[] = [];
    const outcome = await engine.route(
      { request: REQUEST, onFreeExhaustion: "queue" },
      accessors(),
      async (candidate) => {
        executed.push(`${candidate.providerId}/${candidate.modelId}`);
        return { latencyMs: 5 };
      },
    );
    expect(executed).toEqual(["groq/openai/gpt-oss-120b"]);
    expect(outcome.candidate.providerId).toBe("groq");
    const selected = journal.snapshot().decisions.find((decision) => decision.outcome === "selected");
    expect(selected).toMatchObject({ providerId: "groq", strategy: "free-first" });
  });

  it("falls back to the next candidate when the first fails (fallback chain)", async () => {
    const { engine, journal } = makeEngine();
    let calls = 0;
    const outcome = await engine.route({ request: REQUEST }, accessors(), async (candidate) => {
      calls += 1;
      if (calls === 1) throw new Error("transient provider failure");
      return { latencyMs: 5 };
    });
    expect(calls).toBe(2);
    expect(outcome.candidate.providerId).toBe("gemini");
    const fellBack = journal.snapshot().decisions.find((decision) => decision.outcome === "fell-back");
    expect(fellBack?.reason).toContain("transient provider failure");
  });

  it("skips unhealthy providers with a blocked decision (provider unavailable)", async () => {
    const { engine, journal } = makeEngine();
    const outcome = await engine.route(
      { request: REQUEST },
      accessors({ isHealthy: (providerId) => (providerId === "groq" ? { healthy: false, reason: "cooldown" } : { healthy: true }) }),
      async () => ({ latencyMs: 5 }),
    );
    expect(outcome.candidate.providerId).toBe("gemini");
    const blocked = journal.snapshot().decisions.find((decision) => decision.outcome === "blocked");
    expect(blocked?.reason).toContain("cooldown");
  });

  it("filters quota-exhausted candidates pre-request and falls back to other pools", async () => {
    const registry = new CredentialRegistry({
      env: {},
      configCredentials: [
        { id: "a", providerId: "groq", secretRef: { type: "secret_ref", secretId: "s-a" }, poolId: "groq:poolA" },
        { id: "b", providerId: "groq", secretRef: { type: "secret_ref", secretId: "s-b" }, poolId: "groq:poolB" },
      ],
    });
    const pools = registry.poolInfos().map((pool) => ({ ...pool, limits: null }));
    const ledger = new QuotaLedger({ pools });
    ledger.bindPoolInfo(pools);
    ledger.onRateLimited("groq:poolA"); // account A exhausted; account B is separate capacity
    const journal = new RoutingDecisionJournal({ logPath: null });
    const engine = new RoutingEngine(PROVIDER_DEFINITIONS, registry, ledger, journal, { strategy: "most-quota" });
    const outcome = await engine.route({ request: REQUEST }, accessors(), async (candidate) => {
      if (candidate.poolId === "groq:poolA") throw new Error("should not reach exhausted pool");
      return { latencyMs: 5 };
    });
    expect(outcome.candidate.poolId).toBe("groq:poolB");
  });

  it("throws RoutingExhaustedError with the configured policy when nothing is viable", async () => {
    const { engine } = makeEngine();
    await expect(
      engine.route({ request: REQUEST, onFreeExhaustion: "queue" }, accessors({ isEnabled: async () => false }), async () => ({ latencyMs: 1 })),
    ).rejects.toMatchObject({ name: "RoutingExhaustedError", onFreeExhaustion: "queue" });
  });

  it("throws RoutingCancelledError when the signal aborts before dispatch", async () => {
    const { engine } = makeEngine();
    const controller = new AbortController();
    controller.abort();
    await expect(
      engine.route({ request: REQUEST, signal: controller.signal }, accessors(), async () => ({ latencyMs: 1 })),
    ).rejects.toMatchObject({ name: "RoutingCancelledError" });
  });

  it("blocks candidates at per-credential concurrency caps and continues the chain", async () => {
    const registry = new CredentialRegistry({
      env: {},
      configCredentials: [
        { id: "a", providerId: "groq", secretRef: { type: "secret_ref", secretId: "s-a" } },
        { id: "b", providerId: "groq", secretRef: { type: "secret_ref", secretId: "s-b" } },
      ],
      maxConcurrentPerCredential: 1,
    });
    const pools = registry.poolInfos().map((pool) => ({ ...pool, limits: null }));
    const ledger = new QuotaLedger({ pools });
    ledger.bindPoolInfo(pools);
    const engine = new RoutingEngine(
      PROVIDER_DEFINITIONS,
      registry,
      ledger,
      new RoutingDecisionJournal({ logPath: null }),
      { strategy: "explicit", maxCandidates: 3 },
    );
    // Hold credential a busy (simulating an in-flight request).
    expect(registry.begin("groq:a")).toBe(true);
    const served: string[] = [];
    const outcome = await engine.route(
      { request: REQUEST, strategy: "explicit" },
      accessors(),
      async (candidate) => {
        served.push(candidate.credentialId ?? "none");
        return { latencyMs: 5 };
      },
    );
    // With both credentials in ONE default pool, candidate "a" is concurrency-
    // blocked and the chain continues to credential "b".
    expect(served).toEqual(["groq:b"]);
    expect(outcome.candidate.credentialId).toBe("groq:b");
    registry.end("groq:a");
  });

  it("cerebras stays excluded end-to-end (paid never automatic)", () => {
    // Sanity: the definition itself is paid-class, so buildCandidates filters it.
    expect(cerebrasDefinition.credentialClass).toBe("paid");
  });
});
