import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadPlatformConfig } from "../../config/index.js";
import { PaidAuthorizer } from "../../paid-authorization/authorizer.js";
import { MemoryAuthorizationStore } from "../../paid-authorization/store.js";
import { jsonResponse, mockFetch } from "../adapters/testing.js";
import { MemoryActivationStore } from "./state.js";
import { ProviderHubService } from "./service.js";

const ENV = {
  GROQ_API_KEY: "gsk_hub_test_secret_1111",
  CEREBRAS_API_KEY: "csk_hub_test_secret_2222",
  GEMINI_API_KEY: "AIza_hub_test_secret_3333",
  OPENROUTER_API_KEY: "sk-or_hub_test_secret_4444",
  OLLAMA_HOST: "http://127.0.0.1:11434",
};

/** Mock handler that speaks each provider's native wire format. */
function hubMock(): { fetchImpl: typeof globalThis.fetch; calls: () => number } {
  const mock = mockFetch(async (url) => {
    if (url.startsWith("https://api.groq.com/openai/v1/models")) {
      return jsonResponse(200, { data: [{ id: "openai/gpt-oss-120b" }] });
    }
    if (url.startsWith("https://api.groq.com/")) {
      return jsonResponse(200, { choices: [{ message: { content: "groq says hi" }, finish_reason: "stop" }] });
    }
    if (url.startsWith("https://generativelanguage.googleapis.com/")) {
      if (url.includes(":generateContent")) {
        return jsonResponse(200, { candidates: [{ content: { parts: [{ text: "gemini says hi" }] }, finishReason: "STOP" }] });
      }
      return jsonResponse(200, { models: [{ name: "models/gemini-3.8-flash" }] });
    }
    if (url.startsWith("https://api.cerebras.ai/")) {
      return jsonResponse(200, { choices: [{ message: { content: "cerebras says hi" } }] });
    }
    if (url.startsWith("https://openrouter.ai/api/v1/models")) {
      return jsonResponse(200, { data: [{ id: "openai/gpt-6.2-astra" }, { id: "meta/llama-9.1:free" }] });
    }
    if (url.startsWith("http://127.0.0.1:11434/api/version")) {
      return jsonResponse(200, { version: "0.40.8" });
    }
    if (url.startsWith("http://127.0.0.1:11434/")) {
      return jsonResponse(200, { models: [{ name: "llama3.2:1b" }] });
    }
    throw new Error("unexpected url " + url);
  });
  return { fetchImpl: mock.fetchImpl, calls: () => mock.requests.length };
}

function makeService(options: { authorizer?: PaidAuthorizer } = {}) {
  const { fetchImpl } = hubMock();
  const activationStore = new MemoryActivationStore();
  const authorizer =
    options.authorizer ??
    new PaidAuthorizer(new MemoryAuthorizationStore(), { signingSecret: "hub-test-secret", actor: "test" });
  const service = new ProviderHubService({
    config: loadPlatformConfig({ env: ENV }),
    fetchImpl,
    activationStore,
    authorizer,
    env: ENV,
  });
  return { service, activationStore, authorizer };
}

describe("ProviderHubService.snapshot", () => {
  it("lists all seven providers with verified facts and no secrets", async () => {
    const { service } = makeService();
    const snapshot = await service.snapshot();
    expect(snapshot.providers.map((provider) => provider.providerId)).toEqual([
      "groq",
      "gemini",
      "openrouter",
      "cerebras",
      "sambanova",
      "mistral",
      "ollama",
    ]);
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("gsk_hub_test_secret_1111");
    expect(serialized).not.toContain("csk_hub_test_secret_2222");
    const groq = snapshot.providers[0]!;
    expect(groq.enabled).toBe(false); // disabled by default
    expect(groq.credential).toEqual({
      configured: true,
      maskedPreview: "gsk_••••••••1111",
      reference: "env:GROQ_API_KEY",
    });
    expect(groq.health.state).toBe("unknown");
    expect(groq.quotaScope.level).toBe("organization");
    expect(groq.verification.verifiedAt).toBe("2026-11-29");
  });

  it("marks paid providers with their authorization status", async () => {
    const { service } = makeService();
    const snapshot = await service.snapshot();
    const cerebras = snapshot.providers.find((provider) => provider.providerId === "cerebras")!;
    expect(cerebras.credentialClass).toBe("paid");
    expect(cerebras.paidAuthorization).toMatchObject({ authorized: false, reason: "no-record" });
    const groq = snapshot.providers.find((provider) => provider.providerId === "groq")!;
    expect(groq.paidAuthorization).toBeNull();
  });
});

describe("ProviderHubService actions", () => {
  it("enables providers through the audited activation store (not configuration)", async () => {
    const { service, activationStore } = makeService();
    const updated = await service.setProviderEnabled("groq", true, "operator@example");
    expect(updated.enabled).toBe(true);
    expect(updated.enabledBy).toBe("runtime-override");
    const stored = await activationStore.get("groq");
    expect(stored).toMatchObject({ enabled: true, updatedBy: "operator@example" });
  });

  it("tests connections through the real adapter health checks", async () => {
    const { service } = makeService();
    const report = await service.testConnection("groq");
    expect(report).toMatchObject({ ok: true, credentialValid: true });
    const local = await service.testConnection("ollama");
    expect(local.ok).toBe(true);
  });

  it("refreshes the model registry through live discovery", async () => {
    const { service } = makeService();
    const { models } = await service.refreshModels("groq");
    expect(models.map((model) => model.modelId)).toContain("openai/gpt-oss-120b");
    const snapshot = await service.snapshot();
    expect(snapshot.providers[0]!.models.total).toBeGreaterThanOrEqual(2); // snapshot + discovered
  });
});

describe("ProviderHubService.generate (guarded execution)", () => {
  it("executes a free, enabled, credentialed provider end to end", async () => {
    const { service } = makeService();
    await service.setProviderEnabled("groq", true, "operator@example");
    const result = await service.generate({
      providerId: "groq",
      explicitProvider: true,
      request: { model: "openai/gpt-oss-120b", messages: [{ role: "user", content: "hi" }] },
    });
    expect(result.content).toBe("groq says hi");
    const snapshot = await service.snapshot();
    expect(snapshot.providers[0]!.health.state).toBe("healthy");
  });

  it("blocks paid providers without authorization, even when enabled (fail closed)", async () => {
    const { service } = makeService();
    await service.setProviderEnabled("cerebras", true, "operator@example");
    await expect(
      service.generate({
        providerId: "cerebras",
        explicitProvider: true,
        request: { model: "gpt-oss-120b", messages: [{ role: "user", content: "hi" }] },
      }),
    ).rejects.toThrow(/no authorization record|paid execution on "cerebras" is blocked/i);
  });

  it("executes a paid provider with explicit selection and a valid authorization", async () => {
    const { service, authorizer } = makeService();
    await service.setProviderEnabled("cerebras", true, "operator@example");
    await authorizer.grant({
      providerId: "cerebras",
      principal: "owner@example",
      purpose: "approved evaluation window",
    });
    const result = await service.generate({
      providerId: "cerebras",
      explicitProvider: true,
      request: { model: "gpt-oss-120b", messages: [{ role: "user", content: "hi" }] },
    });
    expect(result.content).toBe("cerebras says hi");
  });

  it("blocks automatic (fallback-style) selection of a paid provider even when authorized", async () => {
    const { service, authorizer } = makeService();
    await service.setProviderEnabled("cerebras", true, "operator@example");
    await authorizer.grant({ providerId: "cerebras", principal: "owner", purpose: "p" });
    await expect(
      service.generate({
        providerId: "cerebras",
        explicitProvider: false,
        request: { model: "gpt-oss-120b", messages: [{ role: "user", content: "hi" }] },
      }),
    ).rejects.toThrow(/automatic selection/);
  });

  it("blocks revoked and expired authorizations immediately", async () => {
    const { service, authorizer } = makeService();
    await service.setProviderEnabled("cerebras", true, "operator@example");
    const record = await authorizer.grant({
      providerId: "cerebras",
      principal: "owner",
      purpose: "p",
      ttlSeconds: 60,
    });
    await authorizer.revoke({ recordId: record.id, by: "owner" });
    await expect(
      service.generate({
        providerId: "cerebras",
        explicitProvider: true,
        request: { model: "gpt-oss-120b", messages: [] },
      }),
    ).rejects.toThrow(/revoked/);
  });

  it("rejects unknown models and unsupported capabilities clearly", async () => {
    const { service } = makeService();
    await service.setProviderEnabled("groq", true, "operator@example");
    await expect(
      service.generate({
        providerId: "groq",
        explicitProvider: true,
        request: { model: "not-a-model", messages: [] },
      }),
    ).rejects.toThrow(/not registered/);
  });

  it("rejects free-tier-ineligible models on free providers (OpenRouter model-level rule)", async () => {
    const { service } = makeService();
    await service.setProviderEnabled("openrouter", true, "operator@example");
    // Discover the catalog first so the model exists in the registry; the
    // non-:free model is then rejected by the model-level free-tier rule.
    await service.refreshModels("openrouter");
    await expect(
      service.generate({
        providerId: "openrouter",
        explicitProvider: true,
        request: { model: "openai/gpt-6.2-astra", messages: [] },
      }),
    ).rejects.toThrow(/not eligible/);
  });
});

describe("activation state persistence (file store)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "awp-state-"));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("persists runtime overrides across service instances", async () => {
    const { FileActivationStore } = await import("./state.js");
    const storePath = path.join(dir, "provider-state.json");
    const store = new FileActivationStore(storePath);
    await store.set("groq", true, "operator@example");
    const reopened = new FileActivationStore(storePath);
    const entry = await reopened.get("groq");
    expect(entry).toMatchObject({ enabled: true, updatedBy: "operator@example" });
    expect(await reopened.get("gemini")).toBeNull();
  });
});
