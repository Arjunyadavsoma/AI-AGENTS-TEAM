import { describe, expect, it } from "vitest";

import { loadPlatformConfig } from "../../config/index.js";
import { PaidAuthorizer } from "../../paid-authorization/authorizer.js";
import { MemoryAuthorizationStore } from "../../paid-authorization/store.js";
import { jsonResponse, mockFetch } from "../adapters/testing.js";
import { MemoryActivationStore } from "./state.js";
import { ProviderHubService } from "./service.js";

/**
 * Phase 3.1 section 3: end-to-end proof through the guarded service entry that
 * zero-cost and paid-authorization guarantees hold, and that failed
 * authorization never leaks an external request.
 */

const ENV = {
  GROQ_API_KEY: "gsk_zero_cost_secret_1111",
  CEREBRAS_API_KEY: "csk_zero_cost_secret_2222",
};

function makeService() {
  // Any request that escapes to a provider endpoint in these tests is a
  // failure: the mock answers 200 so a leak would be observable.
  const mock = mockFetch(async () =>
    jsonResponse(200, { choices: [{ message: { content: "should-not-be-reachable" } }] }),
  );
  const authorizer = new PaidAuthorizer(new MemoryAuthorizationStore(), { signingSecret: "zero-cost-secret" });
  const service = new ProviderHubService({
    config: loadPlatformConfig({ env: ENV }),
    fetchImpl: mock.fetchImpl,
    activationStore: new MemoryActivationStore(),
    authorizer,
    env: ENV,
  });
  return { service, mock, authorizer };
}

describe("zero-cost enforcement through the guarded entry", () => {
  it("never sends an external paid request when authorization is missing (fail closed BEFORE any network call)", async () => {
    const { service, mock } = makeService();
    await service.setProviderEnabled("cerebras", true, "operator@example");
    await expect(
      service.generate({
        providerId: "cerebras",
        explicitProvider: true,
        request: { model: "gpt-oss-120b", messages: [{ role: "user", content: "hi" }] },
      }),
    ).rejects.toThrow(/paid execution on "cerebras" is blocked|no authorization record/i);
    expect(mock.requests).toHaveLength(0);
  });

  it("never sends an external paid request when the authorization is revoked", async () => {
    const { service, mock, authorizer } = makeService();
    await service.setProviderEnabled("cerebras", true, "operator@example");
    const record = await authorizer.grant({ providerId: "cerebras", principal: "owner", purpose: "p" });
    await authorizer.revoke({ recordId: record.id, by: "owner" });
    await expect(
      service.generate({
        providerId: "cerebras",
        explicitProvider: true,
        request: { model: "gpt-oss-120b", messages: [{ role: "user", content: "hi" }] },
      }),
    ).rejects.toThrow(/revoked/);
    expect(mock.requests).toHaveLength(0);
  });

  it("keeps paid providers out of automatic/fallback selection even when authorized and free quota is exhausted", async () => {
    // Free-quota exhaustion mode (queue) is the only budget behavior; there is
    // no paid escalation. Even with a VALID authorization, a fallback-style
    // (non-explicit) paid request must be blocked with zero requests sent.
    const config = loadPlatformConfig({ env: { ...ENV, AWP_BUDGET_ON_FREE_EXHAUSTION: "queue" } });
    expect(config.budget.onFreeExhaustion).toBe("queue");
    const authorizer = new PaidAuthorizer(new MemoryAuthorizationStore(), { signingSecret: "zero-cost-secret" });
    const mock = mockFetch(async () => jsonResponse(200, { choices: [{ message: { content: "x" } }] }));
    const service = new ProviderHubService({
      config,
      fetchImpl: mock.fetchImpl,
      activationStore: new MemoryActivationStore(),
      authorizer,
      env: ENV,
    });
    await service.setProviderEnabled("groq", true, "operator@example");
    await service.setProviderEnabled("cerebras", true, "operator@example");
    await authorizer.grant({ providerId: "cerebras", principal: "owner", purpose: "approved" });

    await expect(
      service.generate({
        providerId: "cerebras",
        explicitProvider: false, // the only path a fallback could take
        request: { model: "gpt-oss-120b", messages: [{ role: "user", content: "hi" }] },
      }),
    ).rejects.toThrow(/automatic selection/);
    expect(mock.requests.filter((request) => request.url.includes("cerebras"))).toHaveLength(0);
  });

  it("enforces model-level authorization scope: a scoped grant cannot be escaped through the guarded entry", async () => {
    const { service, mock, authorizer } = makeService();
    await service.setProviderEnabled("cerebras", true, "operator@example");
    await authorizer.grant({
      providerId: "cerebras",
      principal: "owner",
      purpose: "only the flagship model",
      allowedModels: ["gpt-oss-120b"],
    });
    // An explicitly selected, authorized model works (scope respected)…
    await expect(
      service.generate({
        providerId: "cerebras",
        explicitProvider: true,
        request: { model: "gpt-oss-120b", messages: [{ role: "user", content: "hi" }] },
      }),
    ).resolves.toMatchObject({ content: "should-not-be-reachable" });
    expect(mock.requests.filter((request) => request.url.includes("cerebras"))).toHaveLength(1);
    // …but a model OUTSIDE the granted scope is denied before any request.
    await expect(
      service.generate({
        providerId: "cerebras",
        explicitProvider: true,
        request: { model: "qwen-3.8-27b", messages: [{ role: "user", content: "hi" }] },
      }),
    ).rejects.toThrow(/model-not-in-scope/);
    expect(mock.requests.filter((request) => request.url.includes("cerebras"))).toHaveLength(1);
  });
});
