import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { transformCjsImportsInEsm, type CjsExports } from "../src/node/vite/transforms"
import { goatlyVitePlugin } from "../src/node/vite/plugin"
import { freshState } from "./helpers"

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

  it("gives re-exports the same, e.g. a barrel module of gatsby-plugin-react-i18next", async () => {
    const barrel = `export { a, b, b as c, "string" as str, default as d } from "${converted}"
export * as ns from "${converted}"`
    const result = (await run(barrel, plain))!
    // the static name and a plain module's default stay re-exports
    expect(result.code).toContain(`export { a, default as d } from`)
    const exported = await import(dataUrl(result.code))
    expect([exported.a, exported.b, exported.c, exported.str, exported.d.b]).toEqual([
      1,
      2,
      2,
      "s",
      2,
    ])
    expect([exported.ns.string, exported.ns.default.a]).toEqual(["s", 1])
    // exports.default of a module compiled from ESM
    const compiled = await run(`export { default as fn } from "${transpiled}"`, esModule)
    expect((await import(dataUrl(compiled!.code))).fn()).toBe("fn")
    // nothing to do: static names, a plain module's default, `export *`, types
    for (const code of [
      `export { a, default as d } from "${converted}"`,
      `export * from "${converted}"`,
      `export type { b } from "${converted}"`,
    ])
      expect(await run(code, plain)).toBeNull()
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

describe("imports of CommonJS modules in the site's modules (develop)", () => {
  // a Babel-compiled CommonJS module (`exports.__esModule`, e.g. styled-components 5)
  const compiled = `"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });\nexports.default = () => "ok";\n`

  it("rewrites imports of plugin packages, not of the dependencies dev SSR externalizes", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-cjs-imports-")))
    try {
      const slash = (p: string) => p.split(path.sep).join("/")
      const dep = path.join(root, "node_modules/esm-cjs/index.js")
      const pluginDir = path.join(root, "node_modules/gatsby-plugin-x")
      for (const file of [dep, path.join(pluginDir, "index.js")]) {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, compiled)
      }
      freshState([{ name: "gatsby-plugin-x", resolve: pluginDir }])
      const plugin: any = goatlyVitePlugin({
        command: "develop",
        buildHash: "x",
        devSSR: true,
        getStaticQueryResult: () => null,
      })
      plugin.configResolved({ command: "serve" })
      const ids: Record<string, string> = {
        "esm-cjs": slash(dep),
        "gatsby-plugin-x": slash(path.join(pluginDir, "index.js")),
      }
      const code = `import dep from "esm-cjs"\nimport x from "gatsby-plugin-x"\nexport default [dep, x]\n`
      const run = async (consumer: string) => {
        const context = {
          environment: { config: { consumer } },
          resolve: async (spec: string) => (ids[spec] ? { id: ids[spec] } : null),
          error(e: Error) {
            throw e
          },
        }
        const out = await plugin.transform.handler.call(
          context,
          code,
          slash(path.join(root, "src/pages/index.js")),
        )
        return out.code as string
      }
      // dev SSR: Node loads esm-cjs, and the module runner already unwraps exports.default
      const ssr = await run("server")
      expect(ssr).toContain(`import dep from "esm-cjs"`)
      expect(ssr).toMatch(/const x = __goatly_cjs_\d+\.default/)
      // the browser: the dependency would be pre-bundled; served unbundled, it is converted
      const client = await run("client")
      expect(client).toMatch(/const dep = __goatly_cjs_\d+\.default/)
      expect(client).toMatch(/const x = __goatly_cjs_\d+\.default/)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
