import type { FetchLike } from "../http.js";

/** Test-only mock fetch: records requests, routes to a handler, never touches the network. */
export function mockFetch(handler: (url: string, init: RequestInit | undefined) => Promise<Response>): {
  fetchImpl: FetchLike;
  requests: Array<{ url: string; init: RequestInit | undefined }>;
} {
  const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const url = String(input);
    requests.push({ url, init });
    return handler(url, init);
  };
  return { fetchImpl, requests };
}

export function jsonBody(init: RequestInit | undefined): Record<string, unknown> {
  return JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
}

export function jsonResponse(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

export function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

export const TEST_SECRET = {
  providerId: "groq",
  reference: "env:GROQ_API_KEY",
  maskedPreview: "gsk_••••••••9876",
  secret: "gsk_test_secret_value_9876",
};
