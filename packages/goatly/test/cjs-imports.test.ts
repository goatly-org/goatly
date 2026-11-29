import { describe, expect, it } from "vitest"
import { transformCjsImportsInEsm, type CjsExports } from "../src/node/vite/transforms"

const dataUrl = (code: string) => `data:text/javascript,${encodeURIComponent(code)}`
const run = async (code: string, cjs: Record<string, CjsExports>) => {
  const result = await transformCjsImportsInEsm(
    code,
    "/n/node_modules/x/index.js",
    async (spec) => cjs[spec] ?? null,
  )
  return result && { code: result.code, out: (await import(dataUrl(result.code))).out }
}

/** CommonJS modules as the dev server converts them: `module.exports` as default, static names */
const converted = dataUrl(
  `const exports = { string: "s", a: 1, b: 2 }; export default exports; export const a = exports.a;`,
)
const plain = { [converted]: { names: ["a"], esModule: false } }
// e.g. gatsby-plugin-manifest's ESM gatsby-browser.js imports its Babel-compiled
// get-manifest-pathname.js with `import getManifestForPathname from "./get-manifest-pathname"`
const transpiled = dataUrl(
  `const exports = { __esModule: true, default: () => "fn", named: 1 }; export default exports;`,
)
const esModule = { [transpiled]: { names: ["named"], esModule: true } }

describe("imports of converted CommonJS modules in ES modules (develop)", () => {
  it("gives a namespace import module.exports' properties and default, like webpack", async () => {
    const code = `import * as PropTypes from "${converted}"
import def, { a, b as c, "string" as str, default as d } from "${converted}"
export const out = [PropTypes.string, PropTypes.a, PropTypes.default.b, def.b, a, c, str, d.b]`
    const result = (await run(code, plain))!
    expect(result.out).toEqual(["s", 1, 2, 2, 1, 2, "s", 2])
    // on the import's own lines
    expect(result.code.split("\n")[2]).toBe(code.split("\n")[2])
  })

  it("keeps the default import of a plain CommonJS module an import binding", async () => {
    // (a constant would be uninitialized for modules of an import cycle that run first)
    const code = `import def, { b } from "${converted}"\nexport const out = [def.a, b]`
    const result = (await run(code, plain))!
    expect(result.code).toMatch(/^import def from /)
    expect(result.out).toEqual([1, 2])
    expect(await run(`import def from "${converted}"\nexport const out = def`, plain)).toBeNull()
  })

  it("gives the default import of a module compiled from ESM exports.default, like webpack", async () => {
    const code = `import fn, { default as fn2 } from "${transpiled}"
import * as ns from "${transpiled}"
export const out = [fn(), fn2(), ns.default(), ns.named]`
    expect((await run(code, esModule))!.out).toEqual(["fn", "fn", "fn", 1])
  })

  it("includes a class instance's methods in a namespace import, like Rolldown", async () => {
    const instance = dataUrl(
      `class Cache { get(k) { return "got " + k } }; export default new Cache();`,
    )
    const code = `import * as cache from "${instance}"\nexport const out = cache.get("x")`
    const result = await run(code, { [instance]: { names: [], esModule: false } })
    expect(result!.out).toBe("got x")
  })

  it("keeps imports of ES modules and static CommonJS exports as they are", async () => {
    const esm = `import * as React from "react"\nimport { a } from "${converted}"\nexport { React, a }`
    expect(await run(esm, plain)).toBeNull()
    const types = `import type * as T from "${converted}"\nimport { type b } from "${converted}"`
    expect(
      await transformCjsImportsInEsm(
        types,
        "/n/node_modules/x/index.ts",
        async () => plain[converted]!,
      ),
    ).toBeNull()
  })
})
