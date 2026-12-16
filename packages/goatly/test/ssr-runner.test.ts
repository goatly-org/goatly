import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"
import {
  explainExternalLoadError,
  externalNamespace,
  interopExternalNamespace,
} from "../src/node/develop/ssr-runner"

/** What native Node's `import()` returns for a CommonJS file: default = module.exports, plus lexer-detected names. */
function nodeCjsNamespace(moduleExports: any, names: string[] = Object.keys(moduleExports)) {
  const ns: Record<PropertyKey, unknown> = Object.create(null)
  for (const n of names) ns[n] = moduleExports[n]
  ns.default = moduleExports
  Object.defineProperty(ns, Symbol.toStringTag, { value: "Module" })
  return ns
}

describe("dev SSR external interop", () => {
  it("resolves the default import of ESM-compiled CommonJS to exports.default", () => {
    // shape of styled-components 5 (dist/styled-components.cjs.js)
    const styled: any = () => {}
    styled.div = () => "div"
    const exp = { __esModule: true, default: styled, ThemeProvider: () => "tp" }
    const ns = nodeCjsNamespace(exp)
    expect((ns.default as any).div).toBeUndefined() // the bug: `styled.div is not a function`
    const out = interopExternalNamespace(ns)
    expect(out.default.div()).toBe("div")
    expect(out.ThemeProvider()).toBe("tp")
    expect(Object.prototype.toString.call(out)).toBe("[object Module]")
  })

  it("keeps exports the Node lexer could not detect reachable as named imports", () => {
    const exp = { __esModule: true, default: 1, hidden: 2 }
    expect(interopExternalNamespace(nodeCjsNamespace(exp, ["__esModule"])).hidden).toBe(2)
  })

  it("exposes re-exports the lexer misses, keeping default = module.exports without exports.default", () => {
    // shape of @apollo/client 3.5 main.cjs: `__esModule` + re-exports via require()
    const exp = { __esModule: true, ApolloProvider: () => "ap" }
    const out = interopExternalNamespace(nodeCjsNamespace(exp, ["__esModule"]))
    expect(out.ApolloProvider()).toBe("ap")
    expect(out.default).toBe(exp)
  })

  it("exposes undetected names of plain CommonJS too, without touching default", () => {
    const exp = { a: 1, b: 2 }
    const out = interopExternalNamespace(nodeCjsNamespace(exp, ["a"]))
    expect(out.b).toBe(2)
    expect(out.default).toBe(exp)
  })

  it("applies to CommonJS files only: ES module namespaces and builtins stay unchanged", () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-interop-")))
    const file = path.join(dir, "styled.cjs")
    fs.writeFileSync(
      file,
      "exports.__esModule = true; exports.default = function styled() {}; exports.default.div = () => 'div'",
    )
    // what Node's import() does for a CommonJS file: it loads it with the CommonJS loader (cached)
    const moduleExports = createRequire(import.meta.url)(file)
    const ns = nodeCjsNamespace(moduleExports, ["__esModule"])
    expect(externalNamespace(pathToFileURL(file).href, ns).default.div()).toBe("div")

    // an ES module (`export default { __esModule: true, default: fn }`, `export let count`)
    let count = 0
    const esm: any = Object.create(null)
    Object.defineProperty(esm, "count", { enumerable: true, get: () => count })
    Object.defineProperty(esm, "default", {
      enumerable: true,
      value: { __esModule: true, default: () => "fn", extra: 1 },
    })
    expect(externalNamespace(pathToFileURL(path.join(dir, "esm.mjs")).href, esm)).toBe(esm)
    const builtin = { default: { readFile() {} } }
    expect(externalNamespace("node:fs", builtin)).toBe(builtin)
    // a CommonJS namespace whose file isn't the cached module (e.g. Bun's own interop)
    const other = { default: { other: 1 } }
    expect(externalNamespace(pathToFileURL(file).href, other)).toBe(other)
  })

  it("runs getters of module.exports only when a name is used", () => {
    // CommonJS with a lazy getter for an optional dependency that isn't installed
    const exp: any = { __esModule: true, default: () => "d" }
    let evaluated = 0
    Object.defineProperty(exp, "optional", {
      enumerable: true,
      get() {
        evaluated++
        throw new Error("Cannot find module 'optional-peer'")
      },
    })
    const lazy = interopExternalNamespace(nodeCjsNamespace(exp, ["__esModule"]))
    expect(lazy.default()).toBe("d")
    expect(evaluated).toBe(0)
    expect(() => lazy.optional).toThrow("optional-peer")
    // Vite's `export * from` copies with for…in and `in` checks
    expect(Object.keys(lazy).sort()).toEqual(["__esModule", "default", "optional"])
    expect(Object.isFrozen(lazy)).toBe(true)
  })

  it("leaves fully detected CommonJS and ESM namespaces untouched", () => {
    const plain = nodeCjsNamespace({ createElement() {} })
    expect(interopExternalNamespace(plain)).toBe(plain)
    const fn = nodeCjsNamespace(function cjs() {}, [])
    expect(interopExternalNamespace(fn)).toBe(fn)
    const esm = { default: { a: 1 }, a: 1 }
    expect(interopExternalNamespace(esm)).toBe(esm)
  })
})

describe("dev SSR: errors of externals that Node can't load", () => {
  const entry = "file:///site/node_modules/react-timeago/es6/index.js"
  const nodeError = (message: string, code?: string) => Object.assign(new Error(message), { code })

  it("names the package and ssr.noExternal for code that only a bundler accepts", () => {
    const extensionless = nodeError(
      "Cannot find module '/site/node_modules/react-timeago/es6/dateParser' imported from /site/node_modules/react-timeago/es6/index.js",
      "ERR_MODULE_NOT_FOUND",
    )
    const out = explainExternalLoadError(entry, extensionless) as Error
    expect(out).toBe(extensionless)
    expect(out.message).toContain("Cannot find module")
    expect(out.message).toContain('vite: { ssr: { noExternal: ["react-timeago"] } }')

    // a required .css file, which Node reads as JavaScript
    const css = new SyntaxError("Unexpected token '.'")
    css.stack = `/site/node_modules/react-spinkit/css/base.css:1\n.sk-spinner {\n^\n\n${css.stack}`
    const scoped = "file:///site/node_modules/@acme/spinner/index.js"
    expect((explainExternalLoadError(scoped, css) as Error).message).toContain(
      'noExternal: ["@acme/spinner"]',
    )
  })

  it("leaves other errors as they are", () => {
    const missing = nodeError(
      "Cannot find package 'left-pad' imported from /site/node_modules/a/index.js",
      "ERR_MODULE_NOT_FOUND",
    )
    const thrown = new ReferenceError("window is not defined")
    for (const error of [missing, thrown]) {
      const message = error.message
      expect(explainExternalLoadError(entry, error)).toBe(error)
      expect(error.message).toBe(message)
    }
    expect(explainExternalLoadError(entry, "a string")).toBe("a string")
  })
})
