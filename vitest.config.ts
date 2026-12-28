import { configDefaults, defineConfig } from "vitest/config"
import { affectedTests } from "./scripts/affected-tests.mjs"

const e2eFiles = "packages/*/test/**/*.e2e.test.{ts,tsx}"

export default defineConfig({
  test: {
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
    // unit and end-to-end tests, by the name of the file ("Development setup" in CONTRIBUTING.md)
    projects: [
      {
        extends: true,
        // The runtime's virtual modules, which tests mock: Vite resolves the ones that a module
        // names in `import.meta.hot.accept()` (runtime/loader.ts) before a mock applies
        plugins: [
          {
            name: "goatly-virtual-modules",
            resolveId: (id) => (id.startsWith("virtual:goatly/") ? `\0${id}` : undefined),
          },
        ],
        test: {
          name: "unit",
          include: ["packages/*/test/**/*.test.{ts,tsx}", "scripts/test/**/*.test.ts"],
          exclude: [...configDefaults.exclude, e2eFiles],
          // a unit test that takes longer hangs. One that is slow by design sets its own timeout.
          testTimeout: 20_000,
          hookTimeout: 20_000,
        },
      },
      { extends: true, test: { name: "e2e", include: [e2eFiles] } },
    ],
  },
})
