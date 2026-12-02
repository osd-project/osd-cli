import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["e2e/**/*.e2e.ts"],
    globalSetup: ["e2e/global-setup.ts"],
    // One stack per file and real child processes: run files one at a time.
    fileParallelism: false,
    testTimeout: Number(process.env.E2E_TEST_TIMEOUT_MS ?? 60_000),
    // pack + install of the CLI under test runs in global setup.
    hookTimeout: 300_000,
  },
});
