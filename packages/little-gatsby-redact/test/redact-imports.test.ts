import path from "node:path"
import { execFileSync } from "node:child_process"
import { describe, expect, it, vi } from "vitest"
import createRedactRenderer from "../src/renderer"
import { validateRedactOptions } from "../src/options"
import { redactFiles } from "../src/specifiers"
import { redactVitePlugins, rewriteReactImports } from "../src/vite"
import { fixture, useRedactScript } from "./e2e-helpers"

const context = {
  root: fixture,
  reporter: { info() {}, warn() {}, error() {}, verbose() {} },
}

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

describe("nodeHooks.resolve of the renderer (Node module hooks)", () => {
  it("maps React specifiers to Redact's files and nothing else", async () => {
    const files = redactFiles(fixture)
    const { resolve } = (await createRedactRenderer(undefined, context)).nodeHooks!
    expect(resolve!("react")).toBe(files.get("@tanstack/redact"))
    expect(resolve!("react-dom/server")).toBe(files.get("@tanstack/redact/server"))
    expect(resolve!("react/jsx-runtime")).toMatch(/redact.*jsx-runtime\.js$/)
    expect(resolve!("react-icons")).toBeUndefined()
    expect(resolve!("react/package.json")).toBeUndefined()
    expect(resolve!("toString")).toBeUndefined()
  })
})

describe("the renderer factory", () => {
  it("throws a clear error for invalid options", () => {
    expect(() =>
      createRedactRenderer({ preset: "tiny", features: { memo: "no" } }, context),
    ).toThrow(
      'Invalid options of the renderer "redact" (gatsby-config "renderer"):\n- "redact.preset" must be "full" or "nano", not "tiny"\n- "redact.features.memo" must be true or false',
    )
  })

  it("dedupes Redact and owns the React specifiers in the Vite config", async () => {
    const renderer = await createRedactRenderer({}, context)
    const vite = await renderer.vite!({ stage: "build-javascript", isBuild: true, root: fixture })
    expect(vite.dedupe).toEqual(["@tanstack/redact"])
    expect(vite.ownedSpecifiers).toContain("react")
    expect(vite.ownedSpecifiers).toContain("react-dom/server")
  })
})

describe("redact() options", () => {
  it("accepts presets and boolean features", () => {
    expect(validateRedactOptions(undefined)).toEqual([])
    expect(
      validateRedactOptions({ preset: "nano", features: { lazy: true, memo: false } }),
    ).toEqual([])
  })

  it("reports wrong values instead of failing later", () => {
    expect(validateRedactOptions("nano")).toHaveLength(1)
    expect(validateRedactOptions({ preset: "tiny" })[0]).toMatch(/"full" or "nano", not "tiny"/)
    expect(validateRedactOptions({ features: { foo: true, memo: "no" } })).toEqual([
      expect.stringMatching(/unknown feature "redact.features.foo"/),
      '"redact.features.memo" must be true or false',
    ])
    expect(validateRedactOptions({ presets: "full" })).toEqual(['unknown key "redact.presets"'])
  })
})

describe("redactVitePlugins", () => {
  it("uses Redact's browser plugin without its React 18 adapter", async () => {
    const files = redactFiles(fixture)
    const plugins = (
      await redactVitePlugins({ isBuild: true, root: fixture, files, warn: vi.fn() })
    ).flat() as any[]
    const names = plugins.map((p) => p.name)
    expect(names).toContain("redact")
    expect(names).toContain("little-gatsby:redact-ssr")
    expect(names).not.toContain("redact:react18")
    expect(names).not.toContain("little-gatsby:redact-ssr-imports")
    const dev = (
      await redactVitePlugins({ isBuild: false, root: fixture, files, warn: vi.fn() })
    ).flat() as any[]
    const rewrite = dev.find((p) => p.name === "little-gatsby:redact-ssr-imports")
    // chosen by content: modules of other plugins (.mdx, svg?react) import the JSX runtime too
    expect(rewrite.transform.filter.code.test(`import { jsx } from "react/jsx-runtime"`)).toBe(true)
    expect(rewrite.transform.filter.id).toBeUndefined()
  })
})

describe("module hooks", () => {
  it("map require() and require.resolve() of React specifiers to Redact", () => {
    // the renderer's Node hooks, registered like little-gatsby does at bootstrap
    const script = `${useRedactScript(fixture)}
const { createRequire } = await import("node:module")
const req = createRequire(${JSON.stringify(path.join(fixture, "package.json"))})
console.log(JSON.stringify({
  react: req.resolve("react"),
  server: req.resolve("react-dom/server"),
  useState: typeof req("react").useState,
}))
`
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: fixture,
      encoding: "utf8",
    })
    const result = JSON.parse(out.trim().split("\n").at(-1)!)
    expect(result.react).toBe(redactFiles(fixture).get("react"))
    expect(result.server).toBe(redactFiles(fixture).get("react-dom/server"))
    expect(result.useState).toBe("function")
  })
})
