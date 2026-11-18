import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { freshState } from "./helpers"
import { normalizeConfig, proxyToVite, reportIgnoredConfig } from "../src/node/config"
import { loadPlugins } from "../src/node/plugins/load-plugins"
import { compileFiles } from "../src/node/query/compile"
import { buildSchema } from "../src/node/schema"
import { reporter } from "../src/node/reporter"

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "lg-unsupported-"))
}

const loadSitePlugins = (rootDir: string, plugins: any[]) =>
  loadPlugins({
    rootDir,
    plugins,
    siteMetadata: {},
    internalPluginsBefore: [],
    createPageCreator: (options) => ({
      name: "page-creator",
      resolve: rootDir,
      module: {},
      options,
    }),
  })

afterEach(() => vi.restoreAllMocks())

/** Gatsby features little-gatsby doesn't implement fail or warn instead of being silently ignored */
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
  })

  it("fails page components that export getServerData (SSR)", async () => {
    freshState()
    await buildSchema()
    const dir = tmp()
    const ssr = path.join(dir, "ssr.tsx")
    const reexport = path.join(dir, "reexport.js")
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
    // mentions getServerData without exporting it
    fs.writeFileSync(ok, `// no getServerData here\nexport default function Page() { return null }`)
    fs.writeFileSync(notAPage, `export async function getServerData() { return {} }`)

    const error = vi.spyOn(reporter, "error").mockImplementation(() => {})
    const result = await compileFiles([ssr, reexport, ok, notAPage], [ssr, reexport, ok])
    expect(result.errors).toBe(2)
    const messages = error.mock.calls.map((c) => reporter.formatError(c[0], c[1]))
    expect(messages).toHaveLength(2)
    expect(messages[0]).toContain(`"${ssr}" exports getServerData`)
    expect(messages[0]).toMatch(/server-side rendering \(SSR\) is not supported/)
    expect(messages[0]).toMatch(/sourceNodes.*useEffect/s)
    expect(messages[1]).toContain(`"${reexport}" exports getServerData`)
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
})
