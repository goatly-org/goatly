import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { resolveConfig, type Plugin } from "vite"
import { store } from "../src/node/redux"
import { normalizeConfig } from "../src/node/config"
import { getDefines } from "../src/node/vite/config"
import { dropAliasedHeadMode, headModeAliasPlugin } from "../src/node/vite/build-flags"
import { BROWSER_APIS } from "../src/node/plugins/api-list"
import { useRenderer } from "../src/node/renderer"
import type { FlattenedPlugin } from "../src/node/types"
import { freshState } from "./helpers"

const pkgDir = path.resolve(import.meta.dirname, "..")
const react18Fixture = path.join(import.meta.dirname, "fixtures/react18")

function setup(
  plugins: Partial<FlattenedPlugin>[] = [],
  {
    config = {},
    directory = pkgDir,
  }: { config?: Record<string, unknown>; directory?: string } = {},
) {
  freshState(plugins)
  store.dispatch({ type: "SET_SITE_CONFIG", payload: normalizeConfig(config) })
  store.dispatch({ type: "SET_PROGRAM", payload: { directory } })
}

function addPage(pagePath: string, extra: Record<string, unknown> = {}) {
  store.dispatch({
    type: "CREATE_PAGE",
    payload: {
      path: pagePath,
      component: "/site/src/page.js",
      componentPath: "/site/src/page.js",
      componentChunkName: "component---src-page-js",
      internalComponentName: "ComponentPage",
      context: {},
      updatedAt: 0,
      pluginCreator___NODE: "",
      ...extra,
    },
  })
}

/** the little-gatsby build flags among the defines */
const flags = (stage: Parameters<typeof getDefines>[0]) =>
  Object.fromEntries(Object.entries(getDefines(stage)).filter(([k]) => k.startsWith("__LG_")))

describe("build flags (defines that leave unused runtime code out of builds)", () => {
  afterEach(() => useRenderer(undefined, pkgDir))

  it("turns off what a site without browser plugins, client-only routes, redirects and section 404 pages does not use", () => {
    setup([{ name: "no-browser-file" }])
    addPage("/")
    addPage("/404.html")
    store.dispatch({
      type: "CREATE_REDIRECT",
      payload: { fromPath: "/old/", toPath: "/", redirectInBrowser: false },
    })
    const defines = flags("build-javascript")
    for (const api of BROWSER_APIS) expect(defines[`__LG_API_${api}__`], api).toBe("false")
    expect(defines).toMatchObject({
      __LG_ANY_BROWSER_API__: "false",
      __LG_MATCH_PATHS__: "false",
      __LG_BROWSER_REDIRECTS__: "false",
      __LG_NOT_FOUND_SECTIONS__: "false",
      __LG_BROWSER__: "true",
      // the package's own react-dom 19
      __LG_HEAD_MODE__: '"hoist"',
    })
  })

  it("keeps the call sites of the browser APIs plugins and the site implement", () => {
    setup([
      { name: "a", gatsbyBrowserPath: "/a/gatsby-browser.js", browserAPIs: ["onRouteUpdate"] },
      {
        name: "default-site-plugin",
        gatsbyBrowserPath: "/site/gatsby-browser.js",
        browserAPIs: ["wrapPageElement", "onRouteUpdate"],
      },
    ])
    const defines = flags("build-javascript")
    const on = BROWSER_APIS.filter((api) => defines[`__LG_API_${api}__`] === "true")
    expect(on.sort()).toEqual(["onRouteUpdate", "wrapPageElement"])
    expect(defines.__LG_ANY_BROWSER_API__).toBe("true")
  })

  it("keeps every browser API for a gatsby-browser file whose exports are unknown", () => {
    setup([
      {
        name: "reexports",
        gatsbyBrowserPath: "/r/gatsby-browser.js",
        browserAPIs: [],
        browserExportsUnknown: true,
      },
    ])
    const defines = flags("build-javascript")
    for (const api of BROWSER_APIS) expect(defines[`__LG_API_${api}__`], api).toBe("true")
  })

  it("keeps client-only routes (also a 404 page's matchPath), browser redirects and section 404 pages when used", () => {
    setup([], { config: { notFoundPages: ["/de"] } })
    addPage("/de/404/", { matchPath: "/de/*" })
    store.dispatch({
      type: "CREATE_REDIRECT",
      payload: { fromPath: "/a/", toPath: "/b/", redirectInBrowser: true },
    })
    expect(flags("build-javascript")).toMatchObject({
      __LG_MATCH_PATHS__: "true",
      __LG_BROWSER_REDIRECTS__: "true",
      __LG_NOT_FOUND_SECTIONS__: "true",
    })

    setup()
    addPage("/app/", { matchPath: "/app/*" })
    expect(flags("build-javascript").__LG_MATCH_PATHS__).toBe("true")
  })

  it("defines every flag the runtime reads", () => {
    setup()
    const defines = flags("build-javascript")
    const source = fs.readFileSync(path.join(pkgDir, "src/runtime/build-flags.ts"), "utf8")
    const read = new Set(source.match(/__LG_\w+__/g))
    expect(read.size).toBeGreaterThan(15)
    for (const name of read) expect(defines, name).toHaveProperty([name])
  })

  it("turns everything on where the defines are missing (develop, SSR bundle, outside Vite)", async () => {
    const runtime = await import("../src/runtime/build-flags")
    const { BROWSER_BUNDLE, ...rest } = runtime
    expect(BROWSER_BUNDLE).toBe(false)
    expect(Object.values(rest).every((on) => on === true)).toBe(true)
  })

  it("keeps every part of the runtime in the SSR bundle, and gives develop no flags", () => {
    setup()
    const { __LG_BROWSER__, __LG_HEAD_MODE__, ...parts } = flags("build-html")
    expect(__LG_BROWSER__).toBe("false")
    expect(__LG_HEAD_MODE__).toBe('"hoist"')
    expect(Object.keys(parts)).toHaveLength(BROWSER_APIS.length + 4)
    expect(Object.values(parts).every((v) => v === "true")).toBe(true)
    expect(flags("develop")).toEqual({})
    expect(flags("develop-html")).toEqual({})
  })

  it("keeps the whole runtime in builds with LITTLE_GATSBY_FULL_RUNTIME=true", () => {
    setup()
    process.env.LITTLE_GATSBY_FULL_RUNTIME = "true"
    try {
      const { __LG_BROWSER__, ...parts } = flags("build-javascript")
      expect(__LG_BROWSER__).toBe("true")
      expect(Object.keys(parts)).toHaveLength(BROWSER_APIS.length + 4)
      expect(Object.values(parts).every((v) => v === "true")).toBe(true)
      // (no __LG_HEAD_MODE__: decided at runtime)
      expect(flags("build-html")).not.toHaveProperty("__LG_HEAD_MODE__")
    } finally {
      delete process.env.LITTLE_GATSBY_FULL_RUNTIME
    }
  })

  it("leaves the head mode to the runtime when an alias replaces react-dom (e.g. preact/compat)", () => {
    const config = (alias: unknown) => ({
      define: { __LG_HEAD_MODE__: '"hoist"' },
      resolve: { alias } as any,
    })
    for (const alias of [
      [{ find: /^@reach\/router$/, replacement: "/router.js" }],
      { gatsby: "/runtime.js", "react-dom-extra": "/x.js" },
      undefined,
    ]) {
      const kept = config(alias)
      dropAliasedHeadMode(kept)
      expect(kept.define).toHaveProperty("__LG_HEAD_MODE__")
    }
    for (const alias of [
      [{ find: "react-dom", replacement: "preact/compat" }],
      [{ find: /^react-dom$/, replacement: "preact/compat" }],
      { "react-dom": "preact/compat" },
    ]) {
      const dropped = config(alias)
      dropAliasedHeadMode(dropped)
      expect(dropped.define).not.toHaveProperty("__LG_HEAD_MODE__")
    }
  })

  it("also sees a react-dom alias that a Vite plugin adds in its config hook (e.g. @preact/preset-vite)", async () => {
    const resolved = async (plugins: Plugin[]) =>
      (
        await resolveConfig(
          {
            configFile: false,
            root: pkgDir,
            logLevel: "silent",
            define: { __LG_HEAD_MODE__: '"hoist"', __LG_BROWSER__: "true" },
            plugins: [headModeAliasPlugin(), ...plugins],
          },
          "build",
        )
      ).define
    const preact: Plugin = {
      name: "preact-like",
      config: () => ({ resolve: { alias: [{ find: "react-dom", replacement: "preact/compat" }] } }),
    }
    const other: Plugin = { name: "other", config: () => ({ resolve: { alias: { x: "/x.js" } } }) }
    expect(await resolved([preact])).toEqual({ __LG_BROWSER__: "true" })
    expect(await resolved([other])).toEqual({ __LG_HEAD_MODE__: '"hoist"', __LG_BROWSER__: "true" })
  })

  it("takes the head mode from the site's react-dom, or from a renderer that declares it", async () => {
    setup([], { directory: react18Fixture })
    expect(flags("build-javascript").__LG_HEAD_MODE__).toBe('"portal"')

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-renderer-"))
    try {
      const factory = (headMode?: string) =>
        `export default () => ({ name: "custom", runtime: { shared: "/s.js", server: "/v.js", client: "/c.js" }${headMode ? `, headMode: "${headMode}"` : ""} })\n`
      fs.writeFileSync(path.join(dir, "portal.mjs"), factory("portal"))
      fs.writeFileSync(path.join(dir, "undeclared.mjs"), factory())
      setup([], { directory: pkgDir })
      await useRenderer({ name: "custom", module: path.join(dir, "portal.mjs") }, dir)
      expect(flags("build-html").__LG_HEAD_MODE__).toBe('"portal"')
      await useRenderer({ name: "custom", module: path.join(dir, "undeclared.mjs") }, dir)
      expect(flags("build-html").__LG_HEAD_MODE__).toBeUndefined()
      // a value the runtime does not know is an error, not a silent switch to the other mode
      fs.writeFileSync(path.join(dir, "typo.mjs"), factory("Portal"))
      await expect(
        useRenderer({ name: "custom", module: path.join(dir, "typo.mjs") }, dir),
      ).rejects.toThrow('returned headMode "Portal": it must be "portal", "hoist" or left out')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
