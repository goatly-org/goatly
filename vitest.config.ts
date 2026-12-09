import { defineConfig } from "vitest/config"
import { affectedTests } from "./scripts/affected-tests.mjs"

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.{ts,tsx}", "scripts/test/**/*.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    pool: "forks",
    // browser tests wait for scripts injected after hydration / when the browser is idle
    expect: { poll: { timeout: 15_000 } },
    // `--changed [since]` runs the tests that a change affects. By itself it only finds the ones
    // that import a changed file: this adds the ones that use it otherwise, like the tests that
    // run the build of a package on a fixture (scripts/affected-tests.mjs).
    experimental: { vcsProvider: affectedTests },
  },
})
