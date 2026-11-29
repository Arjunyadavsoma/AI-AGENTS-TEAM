import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // The pgvector integration test starts an embedded Postgres cluster, which
    // can take tens of seconds on a cold cache (see EMBEDDED_POSTGRES_TEST_TIMEOUT_MS).
    hookTimeout: 120_000,
    testTimeout: 120_000,
  },
});
