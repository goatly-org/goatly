import { pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"
import {
  matchesNullRules,
  NULL_MODULE_ID,
  nullLoaderPlugin,
  nullLoaderRules,
  nullModuleNamespace,
  type NullLoaderRules,
} from "../src/node/vite/null-loader"

const nullLoader = { loader: "/site/node_modules/null-loader/dist/cjs.js", options: {} }
const config = (...rules: unknown[]) => ({ module: { rules } })

describe("nullLoaderRules", () => {
  it("finds the rules that use the null loader, in all the ways configs write it", () => {
    const rules = nullLoaderRules(
      config(
        { test: /a/, use: nullLoader },
        { test: /b/, use: [nullLoader] },
        { test: /c/, use: "null-loader" },
        { test: /d/, loader: "null-loader" },
        { test: /e/, use: { loader: "null" } },
        { test: /f/, use: [{ loader: "null-loader" }, "null-loader"] },
      ),
    )
    expect(rules.map((r) => String(r.test))).toEqual(["/a/", "/b/", "/c/", "/d/", "/e/", "/f/"])
  })

  it("skips other loaders, rules mixing loaders, rules without conditions or with untranslated ones", () => {
    expect(
      nullLoaderRules(
        config(
          { test: /\.svg$/, use: "svg-react-loader" },
          { test: /x/, use: ["style-loader", nullLoader] },
          { use: nullLoader },
          { exclude: /y/, use: nullLoader },
          { test: /lodash/, issuer: /legacy-widget/, use: nullLoader },
          { test: /z/, resourceQuery: /raw/, use: nullLoader },
          null,
        ),
      ),
    ).toEqual([])
    expect(nullLoaderRules(undefined)).toEqual([])
    expect(nullLoaderRules({ module: {} })).toEqual([])
  })

  it("keeps test, include, exclude and resource", () => {
    const include = ["/site/src"]
    expect(nullLoaderRules(config({ include, exclude: /z/, use: nullLoader }))).toEqual([
      { test: undefined, include, exclude: /z/, resource: undefined },
    ])
  })
})

describe("matchesNullRules", () => {
  const pkg = "/site/node_modules/.pnpm/scrollreveal@4.0.9/node_modules/scrollreveal/dist/index.js"

  it("matches RegExps, path prefixes, functions and arrays against the resolved path", () => {
    expect(matchesNullRules([{ test: /scrollreveal/ }], pkg)).toBe(true)
    expect(matchesNullRules([{ test: /node_modules[\\/]scrollreveal/ }], pkg)).toBe(true)
    expect(matchesNullRules([{ test: /animejs/ }], pkg)).toBe(false)
    expect(matchesNullRules([{ include: "/site/node_modules" }], pkg)).toBe(true)
    expect(matchesNullRules([{ include: "/other" }], pkg)).toBe(false)
    expect(matchesNullRules([{ test: (p: string) => p.endsWith("index.js") }], pkg)).toBe(true)
    expect(matchesNullRules([{ test: [/nope/, /scrollreveal/] }], pkg)).toBe(true)
    expect(matchesNullRules([{ test: { and: [/scrollreveal/, /dist/] } }], pkg)).toBe(true)
    expect(matchesNullRules([{ test: { not: /scrollreveal/ } }], pkg)).toBe(false)
    expect(matchesNullRules([{ resource: { test: /scrollreveal/, exclude: /dist/ } }], pkg)).toBe(
      false,
    )
    // a single condition as `and`; objects without known keys match nothing
    expect(matchesNullRules([{ test: { and: /scrollreveal/ } }], pkg)).toBe(true)
    expect(matchesNullRules([{ resource: {} }], pkg)).toBe(false)
    expect(matchesNullRules([{ resource: { issuer: /x/ } }], pkg)).toBe(false)
  })

  it("honours exclude, file:// URLs, queries and global RegExps", () => {
    expect(matchesNullRules([{ test: /scrollreveal/, exclude: /node_modules/ }], pkg)).toBe(false)
    expect(matchesNullRules([{ test: /scrollreveal/ }], pathToFileURL(pkg).href)).toBe(true)
    expect(matchesNullRules([{ test: /index\.js$/ }], `${pkg}?v=123`)).toBe(true)
    const global = /scrollreveal/g
    expect(matchesNullRules([{ test: global }], pkg)).toBe(true)
    expect(matchesNullRules([{ test: global }], pkg)).toBe(true)
  })

  it("matches Windows paths with either separator in the rule", () => {
    const win = "C:\\site\\node_modules\\scrollreveal\\dist\\index.js"
    expect(matchesNullRules([{ test: /node_modules\/scrollreveal/ }], win)).toBe(true)
    expect(matchesNullRules([{ test: /node_modules[\\/]scrollreveal/ }], win)).toBe(true)
  })
})

describe("nullLoaderPlugin", () => {
  /** calls the plugin's resolveId in an environment, with a resolver that prefixes /resolved/ */
  function resolver(rules: NullLoaderRules) {
    const plugin = nullLoaderPlugin(rules)!
    const hook = plugin.resolveId as any
    return (consumer: "client" | "server", source: string, importer = "/site/src/page.js") =>
      hook.handler.call(
        {
          environment: { config: { consumer } },
          resolve: async (s: string) => ({ id: `/resolved/node_modules/${s}/index.js` }),
        },
        source,
        importer,
        {},
      )
  }

  it("is only created when there are rules", () => {
    expect(nullLoaderPlugin({ client: [], server: [] })).toBeNull()
  })

  it("replaces matching imports in their environment only", async () => {
    const resolve = resolver({ client: [], server: [{ test: /scrollreveal/ }] })
    expect(await resolve("server", "scrollreveal")).toBe(NULL_MODULE_ID)
    expect(await resolve("server", "react")).toEqual({
      id: "/resolved/node_modules/react/index.js",
    })
    expect(await resolve("client", "scrollreveal")).toBeNull()
  })

  it("matches the specifier, or with include/exclude only the resolved path", async () => {
    const resolve = resolver({
      client: [],
      server: [{ test: /^lib$/ }, { test: /other/, exclude: /node_modules/ }],
    })
    // the specifier matches; the resolved path would not
    expect(await resolve("server", "lib")).toBe(NULL_MODULE_ID)
    // the specifier matches the test, but the resolved path is excluded
    expect(await resolve("server", "other")).toEqual({
      id: "/resolved/node_modules/other/index.js",
    })
  })

  it("leaves Node builtins and scheme ids to their resolution", async () => {
    const resolve = resolver({ client: [], server: [{ test: /crypto|renderer/ }] })
    for (const id of ["crypto", "node:crypto", "virtual:goatly/renderer"])
      expect(await resolve("server", id)).not.toBe(NULL_MODULE_ID)
    expect(await resolve("server", "crypto-js")).toBe(NULL_MODULE_ID)
  })

  it("loads an empty CommonJS module in builds and an ES module in develop", () => {
    const plugin = nullLoaderPlugin({ client: [], server: [{ test: /x/ }] })!
    const load = (plugin.load as any).handler
    ;(plugin.configResolved as any)({ command: "build" })
    expect(load(NULL_MODULE_ID)).toContain("module.exports = {}")
    ;(plugin.configResolved as any)({ command: "serve" })
    expect(load(NULL_MODULE_ID)).toContain("export default {}")
  })
})

describe("nullModuleNamespace", () => {
  it("has an empty default export and every named import", () => {
    const ns = nullModuleNamespace()
    expect(ns.default).toEqual({})
    expect("anything" in ns).toBe(true)
    expect(ns.anything).toBeUndefined()
  })
})
