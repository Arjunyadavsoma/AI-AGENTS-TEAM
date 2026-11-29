import { describe, expect, it } from "vitest";

import { loadPlatformConfig } from "../../config/index.js";
import { PaidAuthorizer } from "../../paid-authorization/authorizer.js";
import { MemoryAuthorizationStore } from "../../paid-authorization/store.js";
import type { RoutingRequest } from "../../routing/selection.js";
import { jsonResponse, mockFetch } from "../adapters/testing.js";
import { MemoryActivationStore } from "./state.js";
import { ProviderHubService } from "./service.js";

/**
 * Phase 4 end-to-end (roadmap Table 19 acceptance): quota-aware routing
 * through the real guarded service — shared-quota collapse, multi-account
 * legitimacy, free-tier-only automatic routing (paid never automatic, even
 * enabled and authorized), pre-request enforcement, runtime 429 handling,
 * per-credential dispatch and secret redaction.
 */

const ENV = { GROQ_API_KEY: "gsk_hub_probe_1111" };

function makeService(options: {
  credentials?: Array<{ id: string; providerId: string; poolId?: string; secretId: string; secret: string }>;
  authorizerSecret?: string;
  enablePaid?: boolean;
}) {
  const mock = mockFetch(async (url) => {
    if (url.includes("cerebras")) return jsonResponse(200, { choices: [{ message: { content: "paid" } }] });
    return jsonResponse(200, {
      choices: [{ message: { content: `ok:${url.includes("groq") ? "groq" : "openrouter"}` } }],
      usage: { prompt_tokens: 5, completion_tokens: 3 },
    });
  });
  const config = loadPlatformConfig({
    env: {
      ...ENV,
      AWP_PROVIDER_GROQ_ENABLED: "true",
      AWP_PROVIDER_OPENROUTER_ENABLED: "true",
    },
    // OpenRouter is discovery-driven (no default models): pin one :free model
    // for deterministic tests via a config override (a documented operator path).
    file: {
      models: {
        openrouter: [
          { modelId: "meta-llama/llama-4-8b:free", freeTier: "free", toolCalling: true, structuredOutput: true, streaming: true },
        ],
      },
    },
  });
  const authorizer = new PaidAuthorizer(new MemoryAuthorizationStore(), {
    signingSecret: options.authorizerSecret ?? "routing-test-secret",
  });
  const secretsValues: Record<string, string> = {};
  for (const credential of options.credentials ?? []) {
    secretsValues[credential.secretId] = credential.secret;
  }
  const service = new ProviderHubService({
    config,
    fetchImpl: mock.fetchImpl,
    activationStore: new MemoryActivationStore(),
    authorizer,
    env: ENV,
    credentials: (options.credentials ?? []).map((credential, index) => ({
      id: credential.id,
      providerId: credential.providerId,
      poolId: credential.poolId,
      secretRef: { type: "secret_ref" as const, secretId: credential.secretId },
      configIndex: index, // the worker passes the host config array index
    })),
    secretsClient: {
      async resolve(ref) {
        const secretId = typeof ref === "string" ? ref : ref.secretId;
        const value = secretsValues[secretId];
        if (value === undefined) throw new Error("binding_missing");
        return value;
      },
    },
    routingLogPath: null,
  });
  return { service, mock, authorizer };
}

const REQUEST: RoutingRequest = { messages: [{ role: "user", content: "hello routing" }] };

describe("ProviderHubService routing (Phase 4)", () => {
  it("routes automatically to the first free-tier provider, journaling the decision and usage", async () => {
    const { service, mock } = makeService({});
    const outcome = await service.routeAndGenerate({ request: REQUEST });
    expect(outcome.candidate).toMatchObject({ providerId: "groq", modelId: "openai/gpt-oss-120b" });
    expect(mock.requests).toHaveLength(1);
    const routing = service.routingSnapshot();
    expect(routing.decisions.some((decision) => decision.outcome === "selected" && decision.providerId === "groq")).toBe(true);
    expect(routing.usage.some((entry) => entry.providerId === "groq" && entry.requests === 1)).toBe(true);
    expect(routing.pools.some((pool) => pool.poolId === "groq:env" && pool.day.requests === 1)).toBe(true);
  });

  it("collapses shared quota: two credentials in ONE pool hit the pool limit together, then fall back to another provider", async () => {
    const { service, mock } = makeService({
      credentials: [
        { id: "a", providerId: "openrouter", poolId: "openrouter:org1", secretId: "sec-a", secret: "sk-or-shared-pool-aaaa1111" },
        { id: "b", providerId: "openrouter", poolId: "openrouter:org1", secretId: "sec-b", secret: "sk-or-shared-pool-bbbb2222" },
      ],
    });
    // OpenRouter's PUBLISHED limits: 20 requests/min without credits.
    for (let index = 0; index < 20; index += 1) {
      const outcome = await service.routeAndGenerate({ request: REQUEST, allowedProviders: ["openrouter"] });
      expect(outcome.candidate.providerId).toBe("openrouter");
    }
    expect(mock.requests.filter((entry) => entry.url.includes("openrouter"))).toHaveLength(20);
    // 21st request: the shared pool is spent for BOTH credentials — groq (a
    // different pool) serves it. No paid escalation, no key multiplication.
    const outcome = await service.routeAndGenerate({
      request: REQUEST,
      allowedProviders: ["openrouter", "groq"],
    });
    expect(outcome.candidate.providerId).toBe("groq");
    const blocked = service
      .routingSnapshot()
      .decisions.filter((decision) => decision.outcome === "blocked" && decision.reason.includes("RPM"));
    expect(blocked.length).toBeGreaterThanOrEqual(2); // both credentials blocked at the pool level
    expect(mock.requests.filter((entry) => entry.url.includes("openrouter"))).toHaveLength(20);
  });

  it("treats separate pools as separate capacity (legitimate multiple accounts)", async () => {
    const { service, mock } = makeService({
      credentials: [
        { id: "a", providerId: "openrouter", poolId: "openrouter:acctA", secretId: "sec-a", secret: "sk-or-account-a-aaaa1111" },
        { id: "b", providerId: "openrouter", poolId: "openrouter:acctB", secretId: "sec-b", secret: "sk-or-account-b-bbbb2222" },
      ],
    });
    for (let index = 0; index < 20; index += 1) {
      await service.routeAndGenerate({ request: REQUEST, allowedProviders: ["openrouter"] });
    }
    // Account A's pool is spent; account B is SEPARATE capacity and serves.
    const outcome = await service.routeAndGenerate({ request: REQUEST, allowedProviders: ["openrouter"] });
    expect(outcome.candidate.providerId).toBe("openrouter");
    expect(outcome.candidate.credentialId).toBe("openrouter:b");
    const last = mock.requests[mock.requests.length - 1]!;
    const headers = (last.init?.headers ?? {}) as Record<string, string>;
    expect(headers["authorization"]).toBe("Bearer sk-or-account-b-bbbb2222");
    expect(mock.requests.filter((entry) => entry.url.includes("openrouter"))).toHaveLength(21);
  });

  it("never routes to a paid provider automatically — even enabled, credentialed and authorized", async () => {
    const { service, mock, authorizer } = makeService({
      credentials: [{ id: "paid", providerId: "cerebras", secretId: "sec-paid", secret: "csk_paid_probe_9999" }],
    });
    await service.setProviderEnabled("cerebras", true, "routing-test");
    await service.setProviderEnabled("groq", true, "routing-test");
    // Grant a VALID signed authorization for cerebras (the service's own authorizer).
    await authorizer.grant({ providerId: "cerebras", principal: "owner", purpose: "paid-routing-test" });
    // The explicit, authorized path still works (Phase 3 invariant intact).
    await service.generate({
      providerId: "cerebras",
      explicitProvider: true,
      request: { model: "gpt-oss-120b", messages: REQUEST.messages },
    });
    // Automatic routing with cerebras allowed: still must NEVER pick it.
    const outcome = await service.routeAndGenerate({
      request: REQUEST,
      allowedProviders: ["cerebras", "groq"],
    });
    expect(outcome.candidate.providerId).toBe("groq");
    // Even when ONLY the paid provider is allowed: exhaustion, never escalation.
    await expect(
      service.routeAndGenerate({ request: REQUEST, allowedProviders: ["cerebras"] }),
    ).rejects.toMatchObject({ name: "RoutingExhaustedError" });
    const cerebrasCalls = mock.requests.filter((entry) => entry.url.includes("cerebras"));
    // Exactly one cerebras request exists: the EXPLICIT generate above — never an automatic one.
    expect(cerebrasCalls).toHaveLength(1);
  });

  it("dispatches an explicit request through a specific credential", async () => {
    const { service, mock } = makeService({
      credentials: [
        { id: "a", providerId: "openrouter", poolId: "openrouter:acctA", secretId: "sec-a", secret: "sk-or-explicit-aaaa1111" },
        { id: "b", providerId: "openrouter", poolId: "openrouter:acctB", secretId: "sec-b", secret: "sk-or-explicit-bbbb2222" },
      ],
    });
    await service.setProviderEnabled("openrouter", true, "routing-test");
    const result = await service.generate({
      providerId: "openrouter",
      explicitProvider: true,
      credentialId: "openrouter:b",
      request: { model: "meta-llama/llama-4-8b:free", messages: REQUEST.messages },
    });
    expect(result.content).toBe("ok:openrouter");
    const headers = (mock.requests[0]!.init?.headers ?? {}) as Record<string, string>;
    expect(headers["authorization"]).toBe("Bearer sk-or-explicit-bbbb2222");
  });

  it("marks a pool exhausted after a runtime 429 and blocks the next request pre-dispatch", async () => {
    const mock = mockFetch(async (url) => {
      if (url.includes("openrouter")) {
        return jsonResponse(429, { error: { message: "Rate limit exceeded" } }, { "retry-after": "1" });
      }
      return jsonResponse(200, { choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
    });
    const config = loadPlatformConfig({
      env: {
        ...ENV,
        GROQ_API_KEY: "gsk_hub_probe_1111",
        OPENROUTER_API_KEY: "sk-or_hub_probe_2222",
        AWP_PROVIDER_GROQ_ENABLED: "true",
        AWP_PROVIDER_OPENROUTER_ENABLED: "true",
      },
      file: {
        models: {
          openrouter: [
            { modelId: "meta-llama/llama-4-8b:free", freeTier: "free", toolCalling: true, structuredOutput: true, streaming: true },
          ],
        },
      },
    });
    const service = new ProviderHubService({
      config,
      fetchImpl: mock.fetchImpl,
      activationStore: new MemoryActivationStore(),
      env: { ...ENV, OPENROUTER_API_KEY: "sk-or_hub_probe_2222" },
      routingLogPath: null,
    });
    await expect(
      service.generate({
        providerId: "openrouter",
        explicitProvider: true,
        request: { model: "meta-llama/llama-4-8b:free", messages: REQUEST.messages },
      }),
    ).rejects.toMatchObject({ category: "rate_limit" });
    // One attempt plus the two bounded 429 retries (Retry-After honored).
    expect(mock.requests).toHaveLength(3);
    // The next request is blocked pre-dispatch — by the quota exhaustion mark
    // and/or the Phase 3 health cooldown (both guards fire fail-closed).
    await expect(
      service.generate({
        providerId: "openrouter",
        explicitProvider: true,
        request: { model: "meta-llama/llama-4-8b:free", messages: REQUEST.messages },
      }),
    ).rejects.toThrow(/exhausted for the current minute|RPM|unhealthy \(cooldown\)/);
    expect(mock.requests).toHaveLength(3); // no additional network call
  });

  it("API Key Vault view: masked records with lifecycle metadata and no raw material", async () => {
    const { service } = makeService({
      credentials: [
        { id: "a", providerId: "openrouter", poolId: "openrouter:acctA", secretId: "sec-a", secret: "sk-or_vault_probe_aaaa1111" },
      ],
    });
    await service.setProviderEnabled("openrouter", true, "vault-test");
    await service.routeAndGenerate({ request: REQUEST, allowedProviders: ["openrouter"] });
    const vault = service.vaultSnapshot();
    const raw = JSON.stringify(vault);
    // Two records: the vault-bound OpenRouter credential + the env-bridge
    // Groq key from makeService's env (marked by its source).
    const vaultBound = vault.credentials.filter((credential) => credential.source === "host-config");
    expect(vaultBound.length).toBe(1);
    expect(vaultBound[0]).toMatchObject({
      providerId: "openrouter",
      providerDisplayName: "OpenRouter",
      quotaScopeLevel: "account",
      maskedPreview: "sk-o••••••••1111",
    });
    expect(vaultBound[0]!.secretId).toBe("sec-a"); // reference only
    expect(vaultBound[0]!.configPath).toBe("credentials.0.secretRef");
    expect(vault.credentials[0]!.createdAt).toBeTruthy();
    expect(raw).not.toContain("sk-or_vault_probe_aaaa1111");
    expect(raw).toContain("AES-256-GCM"); // storage note present
  });

  it("redacts every credential surface: snapshots, decisions and usage contain no raw values", async () => {
    const { service } = makeService({
      credentials: [
        { id: "a", providerId: "openrouter", poolId: "openrouter:acctA", secretId: "sec-a", secret: "sk-or-redaction-probe-aaaa1111" },
      ],
    });
    await service.setProviderEnabled("openrouter", true, "routing-test");
    await service.routeAndGenerate({ request: REQUEST, allowedProviders: ["openrouter"] });
    const providers = JSON.stringify(await service.snapshot());
    const routing = JSON.stringify(service.routingSnapshot());
    expect(providers).not.toContain("sk-or-redaction-probe-aaaa1111");
    expect(routing).not.toContain("sk-or-redaction-probe-aaaa1111");
    expect(providers).toContain("sk-o••••••••1111"); // masked preview only
  });
});
