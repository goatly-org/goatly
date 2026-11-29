import { describe, expect, it } from "vitest"
import { transformCjsImportsInEsm } from "../src/node/vite/transforms"

const dataUrl = (code: string) => `data:text/javascript,${encodeURIComponent(code)}`
/** a CommonJS module as the dev server converts it: `module.exports` as default, `a` found statically */
const converted = dataUrl(
  `const exports = { string: "s", a: 1, b: 2 }; export default exports; export const a = exports.a;`,
)
const statics = async (spec: string) => (spec === converted ? ["a"] : null)

describe("imports of converted CommonJS modules in ES modules (develop)", () => {
  it("gives a namespace import module.exports' properties and default, like webpack", async () => {
    const code = `import * as PropTypes from "${converted}"
import def, { a, b as c, "string" as str } from "${converted}"
export const out = [PropTypes.string, PropTypes.a, PropTypes.default.b, def.b, a, c, str]`
    const result = (await transformCjsImportsInEsm(code, "/n/node_modules/x/index.js", statics))!
    // on the import's own lines
    expect(result.code.split("\n")[2]).toBe(code.split("\n")[2])
    const mod = await import(dataUrl(result.code))
    expect(mod.out).toEqual(["s", 1, 2, 2, 1, 2, "s"])
  })

  it("keeps imports of ES modules and static CommonJS exports as they are", async () => {
    const esm = `import * as React from "react"\nimport { a } from "${converted}"\nexport { React, a }`
    expect(await transformCjsImportsInEsm(esm, "/n/node_modules/x/index.js", statics)).toBeNull()
    const types = `import type * as T from "${converted}"\nimport { type b } from "${converted}"`
    expect(await transformCjsImportsInEsm(types, "/n/node_modules/x/index.ts", statics)).toBeNull()
  })
})

describe("default imports of converted transpiled ES modules (__esModule)", () => {
  // e.g. gatsby-plugin-manifest's ESM gatsby-browser.js imports its Babel-compiled
  // get-manifest-pathname.js with `import getManifestForPathname from "./get-manifest-pathname"`
  const esModule = dataUrl(
    `const exports = { __esModule: true, default: () => "fn", named: 1 }; export default exports;`,
  )
  const statics2 = async (spec: string) => (spec === esModule ? ["named"] : null)
  it("gives exports.default, like webpack and Rolldown", async () => {
    const code = `import fn from "${esModule}"
import * as ns from "${esModule}"
export const out = [fn(), ns.default(), ns.named]`
    const result = (await transformCjsImportsInEsm(code, "/n/node_modules/x/index.js", statics2))!
    const mod = await import(dataUrl(result.code))
    expect(mod.out).toEqual(["fn", "fn", 1])
  })
})
