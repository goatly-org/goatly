import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { actionsFor, freshState } from "./helpers"
import { normalizeConfig, proxyToVite, reportIgnoredConfig } from "../src/node/config"
import { loadPlugins } from "../src/node/plugins/load-plugins"
import { compileFiles } from "../src/node/query/compile"
import { buildSchema } from "../src/node/schema"
import { reporter } from "../src/node/reporter"
import { store } from "../src/node/redux"
import { slash } from "../src/node/utils/paths"

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "goatly-unsupported-"))
}

const loadSitePlugins = (rootDir: string, plugins: any[], siteMetadata = {}) =>
  loadPlugins({
    rootDir,
    plugins,
    siteMetadata,
    internalPluginsBefore: [],
    createPageCreator: (options) => ({
      name: "page-creator",
      resolve: rootDir,
      module: {},
      options,
    }),
  })

afterEach(() => vi.restoreAllMocks())

/** Gatsby features goatly doesn't implement fail or warn instead of being silently ignored */
describe("unsupported Gatsby features", () => {
  it("warns about headers, adapter and graphqlTypegen, which have no effect", () => {
    const warn = vi.spyOn(reporter, "warn").mockImplementation(() => {})
    reportIgnoredConfig(normalizeConfig({}))
    reportIgnoredConfig(normalizeConfig({ headers: [] }))
    expect(warn).not.toHaveBeenCalled()

    reportIgnoredConfig(
      normalizeConfig({
        headers: [{ source: "/*", headers: [{ key: "X-Frame-Options", value: "DENY" }] }],
        adapter: { name: "gatsby-adapter-netlify" },
        graphqlTypegen: true,
      }),
    )
    const messages = warn.mock.calls.map((c) => String(c[0]))
    expect(messages).toHaveLength(3)
    expect(messages[0]).toMatch(/"headers" option in gatsby-config is ignored.*_headers/)
    expect(messages[1]).toMatch(/"adapter" option in gatsby-config is ignored/)
    expect(messages[2]).toMatch(
      /"graphqlTypegen" option.*"src\/gatsby-types\.d\.ts".*graphql-codegen/,
    )
  })

  it("accepts the goatly option notFoundPages, and fails on invalid values", () => {
    freshState()
    const warn = vi.spyOn(reporter, "warn").mockImplementation(() => {})
    const error = vi.spyOn(reporter, "error").mockImplementation(() => {})
    expect(normalizeConfig({}).notFoundPages).toBeUndefined()
    expect(normalizeConfig({ notFoundPages: [] }).notFoundPages).toEqual([])
    expect(normalizeConfig({ notFoundPages: ["/de"] }).notFoundPages).toEqual([
      { prefix: "/de", page: "/de/404/", explicit: false },
    ])
    expect(
      normalizeConfig({ notFoundPages: { "/fr": "/fr/introuvable" }, trailingSlash: "never" })
        .notFoundPages,
    ).toEqual([{ prefix: "/fr", page: "/fr/introuvable", explicit: true }])
    expect(warn).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()

    expect(() => normalizeConfig({ notFoundPages: ["de", "/de/*"] })).toThrow(
      /^Invalid "notFoundPages" option in gatsby-config:\n- "de": .*\(did you mean "\/de"\?\)\n- "\/de\/\*": only plain path prefixes.*\n- Example: notFoundPages: /,
    )
    expect(() => normalizeConfig({ notFoundPages: "/de" })).toThrow(
      /Invalid "notFoundPages" option in gatsby-config:\n- it must be a list of sections/,
    )
    expect(error).toHaveBeenCalledTimes(2)
    expect(warn).not.toHaveBeenCalled()

    // sections are site paths, without pathPrefix
    const config = normalizeConfig({ pathPrefix: "/blog", notFoundPages: ["/blog/de"] })
    expect(config.notFoundPages?.map((s) => s.prefix)).toEqual(["/blog/de"])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]![0])).toMatch(
      /^notFoundPages: the section "\/blog\/de" starts with the pathPrefix "\/blog"/,
    )
    // and it is no ignored option either
    warn.mockClear()
    reportIgnoredConfig(normalizeConfig({ notFoundPages: ["/de"] }))
    expect(warn).not.toHaveBeenCalled()
  })

  it("translates Gatsby's proxy option to Vite's server.proxy", () => {
    expect(proxyToVite(undefined)).toBeUndefined()
    const single = proxyToVite({ prefix: "/api", url: "http://localhost:3000/" })!
    expect(single).toEqual({
      "^/api/": { target: "http://localhost:3000", changeOrigin: true },
    })
    const many = proxyToVite([
      { prefix: "/a.b/", url: "http://a" },
      { prefix: "/c", url: "http://c" },
    ])!
    expect(Object.keys(many)).toEqual(["^/a\\.b/", "^/c/"])
    // Vite treats keys starting with "^" as regular expressions
    const matches = (key: string, url: string) => new RegExp(key).test(url)
    expect(matches("^/a\\.b/", "/a.b/x")).toBe(true)
    expect(matches("^/a\\.b/", "/aXb/x")).toBe(false)
    expect(matches("^/c/", "/cc/x")).toBe(false)

    freshState()
    expect(() => proxyToVite({ prefix: "api", url: "http://a" })).toThrow(/Invalid "proxy"/)
    expect(() => proxyToVite([{ prefix: "/api" }])).toThrow(/needs a "prefix".*and a "url"/)
    // "/" would proxy every request, including the pages and Vite's own modules
    expect(() => proxyToVite({ prefix: "/", url: "http://a" })).toThrow(/other than "\/" itself/)
  })

  it("fails page components that export getServerData (SSR)", async () => {
    freshState()
    await buildSchema()
    const dir = tmp()
    const ssr = path.join(dir, "ssr.tsx")
    const reexport = path.join(dir, "reexport.js")
    // the usual Gatsby page: JSX in a .js file, CommonJS or ESM
    const jsxPage = path.join(dir, "jsx-page.js")
    const cjsPage = path.join(dir, "cjs-page.js")
    const ok = path.join(dir, "ok.tsx")
    const notAPage = path.join(dir, "helper.ts")
    fs.writeFileSync(
      ssr,
      `export default function Page({ serverData }) { return <p>{serverData.x}</p> }\nexport async function getServerData() { return { props: { x: 1 } } }`,
    )
    fs.writeFileSync(
      reexport,
      `const getServerData = async () => ({ props: {} })\nexport { getServerData }\nexport default () => null`,
    )
    fs.writeFileSync(
      jsxPage,
      `import * as React from "react"\nexport default function Page({ serverData }) { return <p>{serverData.x}</p> }\nexport const getServerData = async () => ({ props: { x: 1 } })`,
    )
    fs.writeFileSync(
      cjsPage,
      `const React = require("react")\nmodule.exports = () => <p />\nexports.getServerData = async () => ({ props: {} })`,
    )
    // mentions getServerData without exporting it
    fs.writeFileSync(ok, `// no getServerData here\nexport default function Page() { return null }`)
    fs.writeFileSync(notAPage, `export async function getServerData() { return {} }`)

    const error = vi.spyOn(reporter, "error").mockImplementation(() => {})
    const pages = [ssr, reexport, jsxPage, cjsPage, ok]
    const result = await compileFiles([...pages, notAPage], pages)
    expect(result.errors).toBe(4)
    const messages = error.mock.calls.map((c) => reporter.formatError(c[0], c[1]))
    expect(messages).toHaveLength(4)
    expect(messages[0]).toContain(`"${ssr}" exports getServerData`)
    expect(messages[0]).toMatch(/server-side rendering \(SSR\) is not supported/)
    expect(messages[0]).toMatch(/sourceNodes.*useEffect/s)
    expect(messages[1]).toContain(`"${reexport}" exports getServerData`)
    expect(messages[2]).toContain(`"${jsxPage}" exports getServerData`)
    expect(messages[3]).toContain(`"${cjsPage}" exports getServerData`)
  })

  it("fails with migration steps for gatsby-plugin-offline", async () => {
    freshState()
    const dir = tmp()
    await expect(loadSitePlugins(dir, ["gatsby-plugin-offline"])).rejects.toThrow(
      /"gatsby-plugin-offline" is not supported.*webpack\.stats\.json[\s\S]*gatsby-plugin-remove-serviceworker[\s\S]*registerServiceWorker/,
    )
    await expect(
      loadSitePlugins(dir, [{ resolve: "gatsby-plugin-offline", options: {} }]),
    ).rejects.toThrow(/"gatsby-plugin-offline" is not supported/)
  })

  it("loads @goatly/compat-mdx in place of gatsby-plugin-mdx, also in a theme, or warns", async () => {
    const { dir, write } = siteDir()
    write(`node_modules/gatsby-plugin-mdx/package.json`, `{ "name": "gatsby-plugin-mdx" }`)
    write(`node_modules/gatsby-plugin-mdx/gatsby-node.js`, `exports.onPreInit = () => {}`)
    const theme = "node_modules/gatsby-theme-blog"
    write(`${theme}/package.json`, `{ "name": "gatsby-theme-blog" }`)
    write(
      `${theme}/gatsby-config.js`,
      `module.exports = { plugins: [{ resolve: "gatsby-plugin-mdx", options: { extensions: [".mdx", ".md"] } }] }`,
    )
    const names = (plugins: { name: string }[]) => plugins.map((p) => p.name)

    // not installed: the original, with a warning that names the package
    freshState()
    const warn = vi.spyOn(reporter, "warn").mockImplementation(() => {})
    expect(names(await loadSitePlugins(dir, ["gatsby-plugin-mdx"]))).toContain("gatsby-plugin-mdx")
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/"gatsby-plugin-mdx" needs "@goatly\/compat-mdx".*webpack loaders/),
    )

    // installed in the site: in its place, with the options (here from the theme's gatsby-config)
    write(`node_modules/@goatly/compat-mdx/package.json`, `{ "name": "@goatly/compat-mdx" }`)
    write(`node_modules/@goatly/compat-mdx/gatsby-node.js`, `exports.onPreInit = () => {}`)
    freshState()
    const plugins = await loadSitePlugins(dir, ["gatsby-theme-blog"])
    expect(names(plugins)).not.toContain("gatsby-plugin-mdx")
    const compat = plugins.find((p) => p.name === "@goatly/compat-mdx")!
    expect(compat.pluginOptions).toMatchObject({ extensions: [".mdx", ".md"] })
  })

  function siteDir() {
    const dir = tmp()
    const write = (file: string, content = "") => {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
      fs.writeFileSync(path.join(dir, file), content)
    }
    return { dir, write }
  }

  it("runs themes: their plugins and siteMetadata, and their pages", async () => {
    freshState()
    const { dir, write } = siteDir()
    const theme = "node_modules/@scope/gatsby-theme-x"
    write(`${theme}/package.json`, `{ "name": "@scope/gatsby-theme-x", "version": "1.0.0" }`)
    write(
      `${theme}/gatsby-config.js`,
      `module.exports = (options) => ({ siteMetadata: { title: "theme", lang: options.lang }, plugins: ["helper"], pathPrefix: "/theme" })`,
    )
    write(`${theme}/src/pages/from-theme.js`, `export default () => null`)
    // a dependency of the theme, only installed for it (as with pnpm)
    write(`${theme}/node_modules/helper/package.json`, `{ "name": "helper" }`)
    write(`${theme}/node_modules/helper/gatsby-node.js`, `exports.onPreInit = () => {}`)

    const warn = vi.spyOn(reporter, "warn").mockImplementation(() => {})
    const siteMetadata: Record<string, unknown> = { title: "site" }
    const plugins = await loadSitePlugins(
      dir,
      [{ resolve: "@scope/gatsby-theme-x", options: { lang: "de" } }],
      siteMetadata,
    )
    const names = plugins.map((p) => p.name)
    // the theme's plugins run before the theme
    expect(names.indexOf("helper")).toBeLessThan(names.indexOf("@scope/gatsby-theme-x"))
    expect(plugins.find((p) => p.name === "helper")!.resolve).toBe(
      slash(fs.realpathSync(path.join(dir, theme, "node_modules/helper"))),
    )
    expect(plugins.find((p) => p.name === "@scope/gatsby-theme-x")!.isTheme).toBe(true)
    expect(siteMetadata).toEqual({ title: "site", lang: "de" })
    expect(String(warn.mock.calls[0]![0])).toMatch(
      /theme "@scope\/gatsby-theme-x" sets "pathPrefix", which goatly ignores/,
    )
    // page creators for the theme's src/pages, then the site's
    expect(
      plugins.filter((p) => p.name === "page-creator").map((p) => p.pluginOptions.path),
    ).toEqual([
      path.join(fs.realpathSync(path.join(dir, theme)), "src/pages"),
      path.join(dir, "src/pages"),
    ])
  })

  it("runs page creators of the same directory and options once, the configured ones instead of the automatic one", async () => {
    freshState()
    const { dir, write } = siteDir()
    const theme = "node_modules/gatsby-theme-y"
    const themeDir = path.join(dir, theme)
    write(`${theme}/package.json`, `{ "name": "gatsby-theme-y", "version": "1.0.0" }`)
    // a theme listing a page creator for its own src/pages (common in Gatsby themes)
    write(
      `${theme}/gatsby-config.js`,
      `const path = require("path")
module.exports = { plugins: [{ resolve: "gatsby-plugin-page-creator", options: { path: path.join(__dirname, "src/pages"), ignore: ["drafts/**"] } }] }`,
    )
    write(`${theme}/src/pages/from-theme.js`, `export default () => null`)
    write("src/pages/index.js", `export default () => null`)
    write("content/pages/extra.js", `export default () => null`)

    const pageCreators = async (plugins: any[]) =>
      (await loadSitePlugins(dir, plugins))
        .filter((p) => p.name === "page-creator")
        .map((p) => ({ path: p.pluginOptions.path, ignore: p.pluginOptions.ignore }))
    expect(
      await pageCreators([
        "gatsby-theme-y",
        // another directory twice (absolute and relative): the same page creator
        {
          resolve: "gatsby-plugin-page-creator",
          options: { path: path.join(dir, "content/pages") },
        },
        { resolve: "gatsby-plugin-page-creator", options: { path: "content/pages/" } },
        // the site's own src/pages
        { resolve: "gatsby-plugin-page-creator", options: { path: "src/pages", ignore: ["a/**"] } },
      ]),
    ).toEqual([
      { path: path.join(dir, "content/pages"), ignore: undefined },
      { path: path.join(fs.realpathSync(themeDir), "src/pages"), ignore: ["drafts/**"] },
      { path: "src/pages", ignore: ["a/**"] },
    ])
    // other options for the same directory: both run (as in Gatsby)
    freshState()
    expect(
      await pageCreators([
        { resolve: "gatsby-plugin-page-creator", options: { path: "src/pages", ignore: ["a/**"] } },
        {
          resolve: "gatsby-plugin-page-creator",
          options: { path: path.join(dir, "src/pages"), ignore: ["b/**"] },
        },
      ]),
    ).toEqual([
      { path: "src/pages", ignore: ["a/**"] },
      { path: path.join(dir, "src/pages"), ignore: ["b/**"] },
    ])
  })

  it("fails with migration steps when files shadow a theme (component shadowing)", async () => {
    freshState()
    const { dir, write } = siteDir()
    write("node_modules/@scope/gatsby-theme-x/package.json", `{ "name": "@scope/gatsby-theme-x" }`)
    write("node_modules/@scope/gatsby-theme-x/gatsby-config.mjs", `export default () => ({})`)
    write("plugins/local-theme/package.json", `{ "name": "local-theme" }`)
    write("plugins/local-theme/gatsby-config.js", `module.exports = { plugins: [] }`)
    write("plugins/other-theme/package.json", `{ "name": "other-theme" }`)
    write("plugins/other-theme/gatsby-config.js", `module.exports = {}`)
    write("plugins/plain/package.json", `{ "name": "plain" }`)
    write("plugins/plain/gatsby-node.js", `exports.onPreInit = () => {}`)
    const failure = async (plugins: any[]) => {
      try {
        await loadSitePlugins(dir, plugins)
      } catch (e) {
        return String((e as Error).message)
      }
      throw new Error("expected loadPlugins to fail")
    }

    // a theme in node_modules: copy it to plugins/ and point imports of the package to the copy
    write("src/@scope/gatsby-theme-x/components/header.js", `export default () => null`)
    const installed = await failure([{ resolve: "@scope/gatsby-theme-x", options: { a: 1 } }])
    expect(installed).toMatch(
      /^"@scope\/gatsby-theme-x" is a Gatsby theme, and src\/@scope\/gatsby-theme-x\/ shadows its files: goatly doesn't support component shadowing\./,
    )
    expect(installed).toContain(`1. Copy the theme's package to plugins/@scope/gatsby-theme-x/`)
    expect(installed).toContain(`2. Move the "plugins" and "siteMetadata" of its gatsby-config`)
    expect(installed).toContain(
      "(such as `${__dirname}/src/...`) must point into plugins/@scope/gatsby-theme-x/",
    )
    expect(installed).toContain(
      `3. If the theme has a src/pages directory, add { resolve: "gatsby-plugin-page-creator", options: { path: path.resolve("plugins/@scope/gatsby-theme-x/src/pages") } }`,
    )
    expect(installed).toContain(
      `4. Point the imports of "@scope/gatsby-theme-x" and "@scope/gatsby-theme-x/..." in your site to the copy, e.g. with vite: { resolve: { alias: { "@scope/gatsby-theme-x": path.resolve("plugins/@scope/gatsby-theme-x") } } }`,
    )
    expect(installed).toContain(
      `5. Apply the files you shadowed in src/@scope/gatsby-theme-x/ to the copy, then delete src/@scope/gatsby-theme-x/.`,
    )

    // a theme that is already local is converted where it is
    write("src/local-theme/x.js")
    const local = await failure(["plain", "local-theme"])
    expect(local).toMatch(
      /^"local-theme" is a Gatsby theme, and src\/local-theme\/ shadows its files/,
    )
    expect(local).not.toContain("Copy the theme's package")
    expect(local).not.toContain("Point the imports")
    expect(local).toContain(`1. Move the "plugins" and "siteMetadata"`)
    expect(local).toContain(`path.resolve("plugins/local-theme/src/pages")`)
    expect(local).toContain(
      `3. Apply the files you shadowed in src/local-theme/ to plugins/local-theme/`,
    )

    // themes can shadow other themes
    fs.rmSync(path.join(dir, "src/local-theme"), { recursive: true })
    write("plugins/other-theme/src/local-theme/x.js")
    expect(await failure(["local-theme", "other-theme"])).toMatch(
      /^"local-theme" is a Gatsby theme, and plugins\/other-theme\/src\/local-theme\/ shadows its files/,
    )

    // without shadowing, themes and plugins load
    fs.rmSync(path.join(dir, "plugins/other-theme/src"), { recursive: true })
    const plugins = await loadSitePlugins(dir, ["plain", "plain", "local-theme"])
    expect(plugins.filter((p) => p.name === "plain")).toHaveLength(1)
    expect(plugins.find((p) => p.name === "plain")!.nodeAPIs).toEqual(["onPreInit"])
    expect(plugins.find((p) => p.name === "local-theme")!.isTheme).toBe(true)

    // a plugin installed elsewhere (e.g. a shared package of a monorepo) is resolved from parentDir
    write("shared/node_modules/shared-plugin/package.json", `{ "name": "shared-plugin" }`)
    const shared = await loadSitePlugins(dir, [
      { resolve: "shared-plugin", parentDir: path.join(dir, "shared") },
    ])
    expect(shared.find((p) => p.name === "shared-plugin")!.resolve).toBe(
      slash(fs.realpathSync(path.join(dir, "shared/node_modules/shared-plugin"))),
    )
  })

  it("accepts Jobs API v1, node manifests and Image CDN URLs without keeping them", () => {
    freshState()
    const verbose = vi.spyOn(reporter, "verbose").mockImplementation(() => {})
    const dispatch = vi.spyOn(store, "dispatch")
    const { createJob, setJob, endJob, unstable_createNodeManifest } = actionsFor("old-plugin")
    createJob({ id: "j1" })
    setJob({ id: "j1", progress: 50 })
    endJob({ id: "j1" })
    unstable_createNodeManifest({ manifestId: "m", node: { id: "n" } })
    const { addRemoteFileAllowedUrl } = actionsFor("cdn-plugin", "onPluginInit")
    addRemoteFileAllowedUrl("https://images.example.com/*")
    expect(dispatch).not.toHaveBeenCalled()
    // the deprecation note is logged once per plugin, and only with --verbose
    expect(verbose).toHaveBeenCalledTimes(1)
    expect(String(verbose.mock.calls[0]![0])).toMatch(
      /"old-plugin" called createJob: the deprecated Jobs API v1 has no effect/,
    )
    const state = store.getState()
    for (const key of ["jobs", "nodeManifests", "remoteFileAllowedUrls"])
      expect(key in state).toBe(false)
    // still restricted to the APIs Gatsby allows it in
    expect(() => actionsFor("cdn-plugin", "createPages").addRemoteFileAllowedUrl("x")).toThrow(
      /"addRemoteFileAllowedUrl" is only available in the following APIs/,
    )
  })
})
