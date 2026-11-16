import { describe, expect, it } from "vitest"
import { interopExternalNamespace } from "../src/node/develop/ssr-runner"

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

  it("keeps live bindings and runs getters of module.exports only when a name is used", () => {
    // an ES module whose default export has extra keys: `export let count`, `export default { a }`
    let count = 0
    const esm: any = Object.create(null)
    Object.defineProperty(esm, "count", { enumerable: true, get: () => count })
    Object.defineProperty(esm, "default", { enumerable: true, value: { a: 1 } })
    const out = interopExternalNamespace(esm)
    count = 5
    expect(out.count).toBe(5)
    expect(out.a).toBe(1)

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
