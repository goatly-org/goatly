import { defineConfig } from "vitest/config"
import { affectedTests } from "./scripts/affected-tests.mjs"

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.{ts,tsx}", "scripts/test/**/*.test.ts"],
    // a compile cache of Node for the run: the builds that the tests start load the same modules
    // hundreds of times
    globalSetup: ["./scripts/vitest-global-setup.mjs"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    pool: "forks",
    // Console output of a test is shown only when the test fails: most of it is what a test
    // provokes on purpose (the errors of a build that has to fail, warnings), and would bury what
    // matters in the output of every run. `pnpm test --silent=false` shows all of it, also that of
    // a test that never ended (its worker crashed, or the run was stopped while it hung).
    silent: "passed-only",
    // the tests that build or serve a site take seconds by design: list only those well above that
    slowTestThreshold: 5_000,
    // browser tests wait for scripts injected after hydration / when the browser is idle
    expect: { poll: { timeout: 15_000 } },
    // `--changed [since]` runs the tests that a change affects. By itself it only finds the ones
    // that import a changed file: this adds the ones that use it otherwise, like the tests that
    // run the build of a package on a fixture (scripts/affected-tests.mjs).
    experimental: { vcsProvider: affectedTests },
  },
})
