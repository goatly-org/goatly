import { defineConfig } from "vitest/config"

// unit tests render runtime components: with TanStack Redact, like the sites do
const redact = (find: string, replacement: string) => ({
  find: new RegExp(`^${find.replace(/[/.]/g, "\\$&")}$`),
  replacement,
})

export default defineConfig({
  resolve: {
    alias: [
      redact("react", "@tanstack/redact"),
      redact("react/jsx-runtime", "@tanstack/redact/jsx-runtime"),
      redact("react/jsx-dev-runtime", "@tanstack/redact/jsx-dev-runtime"),
      redact("react-dom", "@tanstack/redact/dom"),
      redact("react-dom/client", "@tanstack/redact/dom-client"),
      redact("react-dom/server", "@tanstack/redact/server"),
    ],
  },
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    pool: "forks",
    // browser tests wait for scripts injected after hydration / when the browser is idle
    expect: { poll: { timeout: 15_000 } },
  },
})
