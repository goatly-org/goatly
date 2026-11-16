import { describe, expect, it } from "vitest"
import { mapReactSpecifier, redactFiles, rewriteReactImports } from "../src/node/vite/redact"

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
