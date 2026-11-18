import { describe, expect, it } from "vitest"
import {
  mapReactSpecifier,
  redactFiles,
  redactIncompatibilityWarning,
  redactVitePlugins,
  rewriteReactImports,
  validateRedactConfig,
} from "../src/node/vite/redact"

describe("rewriteReactImports (dev SSR)", () => {
  it("rewrites React specifiers of imports, re-exports and dynamic imports", () => {
    const code = [
      `import React, { useState } from "react"`,
      `import { jsxDEV } from 'react/jsx-dev-runtime'`,
      `export { renderToString } from "react-dom/server"`,
      `export * from "scheduler"`,
      "const client = import(`react-dom/client`)",
      `import { useSyncExternalStoreWithSelector } from "use-sync-external-store/shim/with-selector"`,
    ].join("\n")
    const out = rewriteReactImports(code, "/site/src/page.js")!.code
    expect(out).toContain(`import React, { useState } from "@tanstack/redact"`)
    expect(out).toContain(`import { jsxDEV } from "@tanstack/redact/jsx-dev-runtime"`)
    expect(out).toContain(`export { renderToString } from "@tanstack/redact/server"`)
    expect(out).toContain(`export * from "@tanstack/redact/scheduler"`)
    expect(out).toContain(`const client = import("@tanstack/redact/dom-client")`)
    expect(out).toContain(`from "@tanstack/redact"\n`.trimEnd())
  })

  it("leaves other modules and non-literal imports alone", () => {
    expect(rewriteReactImports(`import x from "./react.js"`, "/a.js")).toBeNull()
    expect(
      rewriteReactImports(`import x from "react-icons"; const r = "react"`, "/a.js"),
    ).toBeNull()
    expect(rewriteReactImports(`const m = import(name) // react`, "/a.js")).toBeNull()
    expect(rewriteReactImports(`const s = "no imports"`, "/a.js")).toBeNull()
  })
})

describe("mapReactSpecifier (Node module hooks)", () => {
  it("maps React specifiers to Redact's files and nothing else", () => {
    const files = redactFiles()
    expect(mapReactSpecifier("react")).toBe(files.get("@tanstack/redact"))
    expect(mapReactSpecifier("react-dom/server")).toBe(files.get("@tanstack/redact/server"))
    expect(mapReactSpecifier("react/jsx-runtime")).toMatch(/redact.*jsx-runtime\.js$/)
    expect(mapReactSpecifier("react-icons")).toBeUndefined()
    expect(mapReactSpecifier("react/package.json")).toBeUndefined()
    expect(mapReactSpecifier("toString")).toBeUndefined()
  })
})

describe("validateRedactConfig (gatsby-config `redact`)", () => {
  it("accepts presets and boolean features", () => {
    expect(validateRedactConfig(undefined)).toEqual([])
    expect(validateRedactConfig({ preset: "nano", features: { lazy: true, memo: false } })).toEqual(
      [],
    )
  })

  it("reports wrong values instead of failing later", () => {
    expect(validateRedactConfig("nano")).toHaveLength(1)
    expect(validateRedactConfig({ preset: "tiny" })[0]).toMatch(/"full" or "nano", not "tiny"/)
    expect(validateRedactConfig({ features: { foo: true, memo: "no" } })).toEqual([
      expect.stringMatching(/unknown feature "redact.features.foo"/),
      '"redact.features.memo" must be true or false',
    ])
    expect(validateRedactConfig({ presets: "full" })).toEqual(['unknown key "redact.presets"'])
  })
})

describe("redactVitePlugins", () => {
  it("uses Redact's browser plugin without its React 18 adapter", async () => {
    const plugins = (
      await redactVitePlugins({ isBuild: true, root: process.cwd() })
    ).flat() as any[]
    const names = plugins.map((p) => p.name)
    expect(names).toContain("redact")
    expect(names).toContain("little-gatsby:redact-ssr")
    expect(names).not.toContain("redact:react18")
    expect(names).not.toContain("little-gatsby:redact-ssr-imports")
    const dev = (await redactVitePlugins({ isBuild: false, root: process.cwd() })).flat() as any[]
    const rewrite = dev.find((p) => p.name === "little-gatsby:redact-ssr-imports")
    // chosen by content: modules of other plugins (.mdx, svg?react) import the JSX runtime too
    expect(rewrite.transform.filter.code.test(`import { jsx } from "react/jsx-runtime"`)).toBe(true)
    expect(rewrite.transform.filter.id).toBeUndefined()
  })
})

describe("redactIncompatibilityWarning", () => {
  it("warns about react-helmet and gatsby-plugin-react-helmet", () => {
    expect(redactIncompatibilityWarning("/nonexistent", ["gatsby-plugin-react-helmet"])).toMatch(
      /^gatsby-plugin-react-helmet will not render anything with TanStack Redact/,
    )
    expect(
      redactIncompatibilityWarning("/nonexistent", ["gatsby-source-filesystem"]),
    ).toBeUndefined()
  })
})

describe("module hooks", () => {
  it("map require() and require.resolve() of React specifiers to Redact", async () => {
    const { registerGatsbyModuleHooks } = await import("../src/node/compat/module-hooks")
    registerGatsbyModuleHooks()
    const { createRequire } = await import("node:module")
    const req = createRequire(import.meta.url)
    expect(req.resolve("react")).toBe(redactFiles().get("react"))
    expect(req.resolve("react-dom/server")).toBe(redactFiles().get("react-dom/server"))
    expect(typeof req("react").useState).toBe("function")
  })
})
