import { describe, expect, it } from "vitest"
import { rewriteReactImports } from "../src/vite"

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
    expect(out).toContain(`import React, { useState } from "preact/compat"`)
    expect(out).toContain(`import { jsxDEV } from "preact/compat/jsx-dev-runtime"`)
    expect(out).toContain(`export { renderToString } from "preact/compat/server"`)
    expect(out).toContain(`export * from "preact/compat/scheduler"`)
    expect(out).toContain(`const client = import("preact/compat/client")`)
    // (it imports react itself, which the renderer's Node hooks map)
    expect(out).toContain(`from "use-sync-external-store/shim/with-selector"`)
  })

  it("leaves other modules and non-literal imports alone", () => {
    expect(rewriteReactImports(`import x from "./react.js"`, "/a.js")).toBeNull()
    expect(
      rewriteReactImports(`import x from "react-icons"; const r = "react"`, "/a.js"),
    ).toBeNull()
    expect(rewriteReactImports("const m = import(name)\nconst react = 1", "/a.js")).toBeNull()
  })
})
