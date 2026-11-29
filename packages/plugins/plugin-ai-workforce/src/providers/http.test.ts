import { describe, expect, it } from "vitest";

import { ProviderError } from "./errors.js";
import { ProviderHttpClient, parseRetryAfter } from "./http.js";

function jsonResponse(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

type Handler = (url: string, init: RequestInit | undefined) => Promise<Response>;

function makeClient(handler: Handler, options: Record<string, unknown> = {}) {
  let calls = 0;
  const seen: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    calls += 1;
    seen.push({ url: String(input), init });
    return handler(String(input), init);
  };
  return {
    client: new ProviderHttpClient({ providerId: "groq", fetchImpl, retryBaseDelayMs: 1, ...options }),
    calls: () => calls,
    seen,
  };
}

const CHAT_URL = "https://api.groq.com/openai/v1/chat/completions";

describe("ProviderHttpClient.request", () => {
  it("returns status, lowercased headers, and a lazily parsed JSON body", async () => {
    const { client } = makeClient(async () => jsonResponse(200, { ok: true }, { "X-RateLimit-Remaining": "29" }));
    const response = await client.request({ url: CHAT_URL, method: "POST", headers: {} });
    expect(response.status).toBe(200);
    expect(response.headers["x-ratelimit-remaining"]).toBe("29");
    expect(response.json()).toEqual({ ok: true });
  });

  it("maps 401 to a non-retryable auth error with a single attempt", async () => {
    const { client, calls } = makeClient(async () => jsonResponse(401, { error: { message: "Invalid API Key" } }));
    const error = await client.request({ url: CHAT_URL, method: "POST", headers: {} }).then(
      () => undefined,
      (e) => e,
    );
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ category: "auth", retryable: false, status: 401, providerMessage: "Invalid API Key" });
    expect(calls()).toBe(1);
  });

  it("maps 402 to a quota error (credits exhausted) without retrying", async () => {
    const { client, calls } = makeClient(async () => jsonResponse(402, { error: { message: "insufficient credits" } }));
    const error = await client.request({ url: CHAT_URL, method: "POST", headers: {} }).then(
      () => undefined,
      (e) => e,
    );
    expect(error).toMatchObject({ category: "quota", retryable: false, status: 402 });
    expect(calls()).toBe(1);
  });

  it("retries 429 once honoring Retry-After, then succeeds", async () => {
    const retries: Array<{ attempt: number; category: string; retryAfterMs?: number }> = [];
    let first = true;
    const { client, calls } = makeClient(
      async () => {
        if (first) {
          first = false;
          return jsonResponse(429, { error: { message: "rate limited" } }, { "retry-after": "1" });
        }
        return jsonResponse(200, { ok: true });
      },
      { onRetry: (info: { attempt: number; category: string; retryAfterMs?: number }) => retries.push(info) },
    );
    const response = await client.request({ url: CHAT_URL, method: "POST", headers: {} });
    expect(response.status).toBe(200);
    expect(calls()).toBe(2);
    expect(retries).toEqual([{ attempt: 1, category: "rate_limit", retryAfterMs: 1000 }]);
  });

  it("retries 5xx up to maxRetries and succeeds on the third attempt", async () => {
    let failuresLeft = 2;
    const { client, calls } = makeClient(async () => {
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        return jsonResponse(500, { error: { message: "upstream" } });
      }
      return jsonResponse(200, { ok: true });
    });
    const response = await client.request({ url: CHAT_URL, method: "POST", headers: {} });
    expect(response.status).toBe(200);
    expect(calls()).toBe(3);
  });

  it("stops retrying after maxRetries and surfaces a non-retryable server error", async () => {
    const { client, calls } = makeClient(async () => jsonResponse(503, { error: { message: "down" } }));
    const error = await client.request({ url: CHAT_URL, method: "POST", headers: {} }).then(
      () => undefined,
      (e) => e,
    );
    expect(error).toMatchObject({ category: "server", retryable: false, status: 503 });
    expect(calls()).toBe(3); // initial + 2 retries
  });

  it("retries network errors with backoff, then succeeds", async () => {
    let failures = 0;
    const { client, calls } = makeClient(async () => {
      if (failures < 1) {
        failures += 1;
        throw new TypeError("fetch failed");
      }
      return jsonResponse(200, { ok: true });
    });
    const response = await client.request({ url: CHAT_URL, method: "POST", headers: {} });
    expect(response.status).toBe(200);
    expect(calls()).toBe(2);
  });

  it("does NOT retry timeouts (a possibly-executed request must not double-spend)", async () => {
    const handler: Handler = (url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("The operation was aborted")));
      });
    const { client, calls } = makeClient(handler);
    const error = await client
      .request({ url: CHAT_URL, method: "POST", headers: {}, timeoutMs: 30 })
      .then(
        () => undefined,
        (e) => e,
      );
    expect(error).toMatchObject({ category: "timeout", retryable: false });
    expect(calls()).toBe(1);
  });

  it("never leaks credentials into error messages", async () => {
    const apiKey = "gsk_super_secret_value_1234";
    const { client, seen } = makeClient(async () => jsonResponse(401, { error: { message: "Invalid API Key" } }));
    const error = await client
      .request({ url: CHAT_URL, method: "POST", headers: { authorization: `Bearer ${apiKey}` } })
      .then(
        () => undefined,
        (e) => e,
      );
    expect(String(error?.message ?? "")).not.toContain(apiKey);
    expect(String(error?.providerMessage ?? "")).not.toContain(apiKey);
    // The credential was sent in the request, and only there.
    expect(seen[0]?.init?.headers).toMatchObject({ authorization: `Bearer ${apiKey}` });
  });
});

describe("ProviderHttpClient.iterateSseData", () => {
  it("parses SSE events across chunk boundaries, skipping non-data events", async () => {
    const response = sseResponse([
      'data: {"a":1}\n\n',
      'data: {"b"',
      ':2}\n\n',
      ': keep-alive comment\n\n',
      "data: [DONE]\n\n",
    ]);
    const received: string[] = [];
    for await (const data of ProviderHttpClient.iterateSseData(response)) {
      received.push(data);
    }
    expect(received).toEqual(['{"a":1}', '{"b":2}', "[DONE]"]);
  });

  it("supports CRLF event separators and multi-line data fields", async () => {
    const response = sseResponse(["data: first\r\ndata: second\r\n\r\n", "data: [DONE]\r\n\r\n"]);
    const received: string[] = [];
    for await (const data of ProviderHttpClient.iterateSseData(response)) {
      received.push(data);
    }
    expect(received).toEqual(["first\nsecond", "[DONE]"]);
  });
});

describe("parseRetryAfter", () => {
  it("parses seconds, caps at 30s, parses HTTP-dates, and rejects garbage", () => {
    expect(parseRetryAfter("1")).toBe(1000);
    expect(parseRetryAfter("0")).toBe(0);
    expect(parseRetryAfter("120")).toBe(30_000); // capped
    const dateDelay = parseRetryAfter(new Date(Date.now() + 5_000).toUTCString());
    expect(dateDelay).toBeDefined();
    // toUTCString truncates to whole seconds, so the parsed delay is in (4s, 5s].
    expect(dateDelay!).toBeGreaterThan(4_000);
    expect(dateDelay!).toBeLessThanOrEqual(5_000);
    expect(parseRetryAfter("soon")).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
  });
});
