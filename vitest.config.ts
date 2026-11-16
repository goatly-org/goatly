import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    pool: "forks",
    // browser tests wait for Partytown (service worker install, sandbox, web worker)
    expect: { poll: { timeout: 15_000 } },
  },
})
