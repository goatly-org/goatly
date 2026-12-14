import { defineConfig } from "vitest/config"
import { affectedTests } from "./scripts/affected-tests.mjs"

// Two projects, by the name of the test file (`pnpm test:unit`, `pnpm test:e2e`, `pnpm test` runs
// both):
//
//   e2e   *.e2e.test.ts(x): runs goatly or a tool of a package as a user does, as a process (the
//         CLI on a fixture, an example or a site it writes: build, develop, serve), or drives a
//         browser. Seconds to minutes per test.
//   unit  the other test files: the modules in the test's process, also when it starts worker
//         threads or a short process of its own (`node -e` to load a module in a fresh process,
//         tsc on the type declarations). Milliseconds to seconds per test.
const testFiles = "packages/*/test/**/*.test.{ts,tsx}"
const e2eFiles = "packages/*/test/**/*.e2e.test.{ts,tsx}"

export default defineConfig({
  test: {
    // child processes for both projects: the unit tests share process-wide state with the code
    // they test (worker threads that load the built modules, node:sqlite and native addons), and
    // hundreds of them fail in Vitest's worker threads (pool: "threads")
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
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: [testFiles, "scripts/test/**/*.test.ts"],
          exclude: [e2eFiles, "**/node_modules/**"],
          // a unit test that takes longer hangs: fail it well before an e2e test's timeout. A test
          // that is slow by design says so with a timeout of its own.
          testTimeout: 20_000,
          hookTimeout: 20_000,
        },
      },
      {
        extends: true,
        test: {
          name: "e2e",
          include: [e2eFiles],
          // builds of the fixtures and examples, develop servers, browsers and other runtimes
          testTimeout: 120_000,
          hookTimeout: 120_000,
        },
      },
    ],
  },
})
