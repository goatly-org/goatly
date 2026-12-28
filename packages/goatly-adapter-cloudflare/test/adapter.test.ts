import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createRoutes } from "../../goatly/src/node/adapter/routes"
import cloudflare from "../src/index"
import { createHost } from "./host"

/** The files the adapter writes, from goatly's routes, as Cloudflare reads them (./host.ts). */

type Input = Parameters<typeof createRoutes>[0]

interface Site {
  pages?: Array<{ path: string; matchPath?: string }>
  redirects?: Array<Record<string, unknown> & { fromPath: string; toPath: string }>
  /** other files in public/ */
  files?: Record<string, string>
  /** files with a content hash */
  hashed?: string[]
  headers?: Input["config"]["headers"]
  pathPrefix?: string
  trailingSlash?: Input["config"]["trailingSlash"]
  /** files of the site outside public/ */
  root?: Record<string, string>
}

let dir: string
const cwd = process.cwd()
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "adapter-cloudflare-"))
  process.chdir(dir)
})
afterEach(() => {
  // (Windows can't remove the current directory)
  process.chdir(cwd)
  fs.rmSync(dir, { recursive: true, force: true })
})

const write = (file: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
  fs.writeFileSync(path.join(dir, file), content)
}
const read = (file: string) => {
  try {
    return fs.readFileSync(path.join(dir, "public", file), "utf8")
  } catch {
    return ""
  }
}

async function adapt(site: Site) {
  const { pages = [{ path: "/" }], hashed = [], pathPrefix = "", trailingSlash = "always" } = site
  for (const page of pages)
    write(
      page.path.endsWith(".html") ? `public${page.path}` : `public${page.path}/index.html`,
      page.path,
    )
  for (const file of hashed) write(`public/${file}`, file)
  for (const [file, content] of Object.entries(site.files ?? {})) write(`public/${file}`, content)
  for (const [file, content] of Object.entries(site.root ?? {})) write(file, content)
  const warn = vi.fn()
  const { routes, headerRoutes, headerRules } = createRoutes({
    publicDir: path.join(dir, "public"),
    config: { headers: site.headers ?? [], pathPrefix, trailingSlash },
    prefixPaths: !!pathPrefix,
    pages: pages as Input["pages"],
    redirects: (site.redirects ?? []) as Input["redirects"],
    hashedFiles: new Set(hashed),
    notFoundPages: new Set(),
  })
  await cloudflare().adapt({
    routesManifest: routes as any,
    headerRoutes,
    headerRules,
    functionsManifest: [],
    remoteFileAllowedUrls: [],
    pathPrefix,
    trailingSlash: trailingSlash as "always",
    reporter: { warn } as any,
  })
  return {
    warnings: warn.mock.calls.map(([message]) => String(message)),
    headers: read("_headers"),
    redirects: read("_redirects"),
    host: createHost(read("_headers"), read("_redirects")),
  }
}

const IMMUTABLE = "public, max-age=31536000, immutable"
const xSite = (value: string) => [{ key: "x-site", value }]

describe("headers", () => {
  it("caches files with a hash, by directory", async () => {
    const hashed = Array.from({ length: 150 }, (_, i) => `assets/page-${i}.js`)
    const { host, headers, warnings } = await adapt({ hashed, files: { "robots.txt": "" } })
    expect(host.headers("/assets/page-7.js")["cache-control"]).toBe(IMMUTABLE)
    expect(host.headers("/static/abc/photo.png")["cache-control"]).toBe(IMMUTABLE)
    // (Cloudflare's own value: checked on every request)
    expect(host.headers("/")["cache-control"]).toBeUndefined()
    expect(host.headers("/")["x-frame-options"]).toBe("DENY")
    expect(host.headers("/assets/page-7.js")["x-frame-options"]).toBe("DENY")
    expect(headers).toContain("\n/assets/*\n")
    expect(host.headerRules).toBe(3)
    expect(warnings).toEqual([])
  })

  it("doesn't cache the site's own files next to the bundles", async () => {
    const { host, headers } = await adapt({
      hashed: ["assets/app-1.js", "assets/page-2.js", "assets/style-3.css"],
      files: { "assets/logo.png": "" },
    })
    expect(host.headers("/assets/logo.png")["cache-control"]).toBeUndefined()
    expect(host.headers("/assets/app-1.js")["cache-control"]).toBe(IMMUTABLE)
    expect(host.headers("/assets/style-3.css")["cache-control"]).toBe(IMMUTABLE)
    expect(headers).toContain("\n/assets/*.js\n")
  })

  it("never makes one rule for all files of a kind on the site", async () => {
    const hashed = ["assets/app-1.js", "assets/page-2.js"]
    const { headers } = await adapt({ hashed, pathPrefix: "/docs" })
    expect(headers).toContain("\n/docs/assets/*\n")
    expect(headers).not.toContain("/docs/*.js")
  })

  it("keeps the rules of gatsby-config, and the most specific one wins", async () => {
    const pages = Array.from({ length: 300 }, (_, i) => ({ path: `/blog/${i}/` }))
    const { host } = await adapt({
      pages: [{ path: "/" }, ...pages],
      headers: [
        { source: "/blog/7", headers: xSite("seven") },
        {
          source: "/blog/*",
          headers: [...xSite("blog"), { key: "Cache-Control", value: "no-store" }],
        },
        { source: "/*", headers: xSite("all") },
      ],
    })
    expect(host.headers("/")["x-site"]).toBe("all")
    expect(host.headers("/blog/8/")).toMatchObject({
      "x-site": "blog",
      "cache-control": "no-store",
    })
    expect(host.headers("/blog/7/")).toMatchObject({
      "x-site": "seven",
      "cache-control": "no-store",
    })
    expect(host.headerRules).toBe(4)
  })

  it("gives each file goatly's headers where Cloudflare's order of the rules differs", async () => {
    // (`/1/*` sorts before `/:lang/*`)
    const { host } = await adapt({
      pages: [{ path: "/1/a/" }, { path: "/de/a/" }],
      headers: [
        { source: "/:lang/*", headers: xSite("param") },
        { source: "/1/*", headers: xSite("one") },
      ],
    })
    expect(host.headers("/de/a/")["x-site"]).toBe("param")
    expect(host.headers("/1/a/")["x-site"]).toBe("one")
  })

  it("leaves the headers of the site's own _headers to it", async () => {
    const own = "/*\n  X-Frame-Options: SAMEORIGIN\n/fonts/*\n  Access-Control-Allow-Origin: *\n"
    const site: Site = { files: { _headers: own }, hashed: ["assets/a-1.js"] }
    const first = await adapt(site)
    expect(first.host.headers("/")["x-frame-options"]).toBe("SAMEORIGIN")
    expect(first.host.headers("/")["x-content-type-options"]).toBe("nosniff")
    // Pages takes only the last block of a path
    expect(first.headers.match(/^\/\*$/gm)).toHaveLength(1)
    // the next build has the file of the last one, when static/ did not change
    const { files: _, ...rest } = site
    expect((await adapt(rest)).headers).toBe(first.headers)
  })

  it("warns about rules that Cloudflare doesn't take", async () => {
    const headers = Array.from({ length: 120 }, (_, i) => ({
      source: `/p${i}/`,
      headers: xSite(String(i)),
    }))
    const { host, warnings } = await adapt({ headers })
    expect(host.headerRules).toBe(100)
    expect(warnings).toEqual([expect.stringContaining("Left out the headers of 22 paths")])
  })
})

describe("redirects", () => {
  it("writes redirects, with and without the trailing slash", async () => {
    const { host, redirects } = await adapt({
      redirects: [
        { fromPath: "/old/", toPath: "/", isPermanent: true },
        { fromPath: "/ext", toPath: "https://example.com/a b", statusCode: 308 },
        { fromPath: "/posts/*", toPath: "/blog/*" },
        { fromPath: "/p/:post-id", toPath: "/blog/" },
        { fromPath: "/file.pdf", toPath: "/new.pdf" },
        { fromPath: "https://old.example/a b/*", toPath: "https://new.example/*" },
      ],
    })
    expect(redirects).toContain("https://old.example/a%20b/* https://new.example/:splat 302")
    expect(host.request("/old/")).toEqual({ status: 301, to: "/" })
    expect(host.request("/old")).toEqual({ status: 301, to: "/" })
    expect(host.request("/ext/")).toEqual({ status: 308, to: "https://example.com/a%20b" })
    expect(host.request("/posts/a/b")).toEqual({ status: 302, to: "/blog/a/b" })
    expect(host.request("/posts")).toEqual({ status: 302, to: "/blog/" })
    expect(host.request("/p/12/")).toEqual({ status: 302, to: "/blog/" })
    expect(host.request("/file.pdf/")).toBeUndefined()
  })

  it("keeps pages and files that a redirect matches, unless it has `force`", async () => {
    const site = (force?: boolean): Site => ({
      pages: [{ path: "/" }, { path: "/blog/a/" }],
      redirects: [
        { fromPath: "/blog/*", toPath: "/", force },
        { fromPath: "/", toPath: "/en/", force },
      ],
    })
    const { host } = await adapt(site())
    expect(host.request("/blog/a/")).toEqual({ status: 200, to: "/blog/a/" })
    expect(host.request("/blog/b/")).toEqual({ status: 302, to: "/" })
    expect(host.request("/")).toBeUndefined()
    const forced = await adapt(site(true))
    expect(forced.host.request("/blog/a/")).toEqual({ status: 302, to: "/" })
    expect(forced.host.request("/")).toEqual({ status: 302, to: "/en/" })
  })

  it("warns about what Cloudflare can't do", async () => {
    const { redirects, warnings } = await adapt({
      redirects: [
        { fromPath: "/a", toPath: "/de/", conditions: { language: ["de"] } },
        { fromPath: "/b?id=1", toPath: "/" },
        { fromPath: "/c", toPath: "/404/", statusCode: 410 },
        { fromPath: "/d", toPath: "https://example.com/", statusCode: 200 },
      ],
    })
    expect(redirects).toBe("")
    expect(warnings.join("\n")).toMatch(/conditions: \/a/)
    expect(warnings.join("\n")).toMatch(/query parameters: \/b\?id=1/)
    expect(warnings.join("\n")).toMatch(/status 410: \/c/)
    expect(warnings.join("\n")).toMatch(/other hosts: \/d/)
  })

  it("puts its rules around the ones of the site's own _redirects", async () => {
    const files = { _redirects: "/mine / 302\n/mine/* / 302\n/both /own/\n" }
    const redirects = [
      { fromPath: "/old", toPath: "/" },
      { fromPath: "/both", toPath: "/other/" },
      { fromPath: "/x/*", toPath: "/" },
    ]
    const first = await adapt({ files, redirects })
    // (static rules after a pattern would count as patterns)
    expect(first.redirects.indexOf("/old / 302")).toBeLessThan(first.redirects.indexOf("/mine/*"))
    expect(first.host.request("/both")).toEqual({ status: 302, to: "/own/" })
    expect((await adapt({ redirects })).redirects).toBe(first.redirects)
    // without redirects, only the site's own rules are left
    expect((await adapt({})).redirects).toBe(files._redirects)
  })
})

describe("client-only routes", () => {
  it("rewrites unknown URLs to the page, and keeps the files below it", async () => {
    const { host } = await adapt({
      pages: [
        { path: "/" },
        { path: "/app/", matchPath: "/app/*" },
        { path: "/app/real/" },
        { path: "/user/", matchPath: "/user/:id" },
      ],
      files: { "app/file one.txt": "" },
    })
    expect(host.request("/app/foo/bar")).toEqual({ status: 200, to: "/app/" })
    expect(host.request("/app/real/")).toEqual({ status: 200, to: "/app/real/" })
    expect(host.request("/app/real")).toEqual({ status: 200, to: "/app/real" })
    expect(host.request("/app/file%20one.txt")).toEqual({
      status: 200,
      to: "/app/file%20one.txt",
    })
    expect(host.request("/user/7")).toEqual({ status: 200, to: "/user/" })
    expect(host.request("/user/7/")).toEqual({ status: 200, to: "/user/" })
  })

  it("supports a route for the whole site", async () => {
    const { host } = await adapt({
      pages: [{ path: "/" }, { path: "/shell/", matchPath: "/*" }],
      hashed: ["assets/a-1.js", "assets/b-2.js"],
    })
    expect(host.request("/any/thing")).toEqual({ status: 200, to: "/shell/" })
    expect(host.request("/")).toEqual({ status: 200, to: "/" })
    // a missing file is no route
    expect(host.request("/assets/none.js")).toEqual({ status: 200, to: "/assets/none.js" })
  })

  it("leaves 404 pages to Cloudflare", async () => {
    // (i18n plugins create them with a wildcard)
    const { redirects } = await adapt({
      pages: [{ path: "/de/404/", matchPath: "/de/*" }, { path: "/404.html" }],
    })
    expect(redirects).toBe("")
  })

  it("leaves out a route with too many files below it, and says so", async () => {
    const pages = Array.from({ length: 1100 }, (_, i) => ({ path: `/app/${i}/` }))
    const { host, warnings } = await adapt({
      pages: [{ path: "/app/", matchPath: "/app/*" }, ...pages],
      redirects: [{ fromPath: "/old", toPath: "/" }],
    })
    expect(host.request("/app/x")).toBeUndefined()
    expect(host.request("/old")).toEqual({ status: 302, to: "/" })
    expect(warnings).toEqual([
      expect.stringMatching(/Left out 1 rules.*client-only route \/app\/\*/),
    ])
  })

  it("follows the path prefix and trailingSlash", async () => {
    const { host } = await adapt({
      pages: [{ path: "/" }, { path: "/app", matchPath: "/app/*" }, { path: "/app/real" }],
      pathPrefix: "/docs",
      trailingSlash: "never",
      headers: [{ source: "/app/real", headers: xSite("real") }],
    })
    expect(host.request("/docs/app/x")).toEqual({ status: 200, to: "/docs/app" })
    expect(host.request("/docs/app/real")).toEqual({ status: 200, to: "/docs/app/real" })
    expect(host.headers("/docs/app/real")["x-site"]).toBe("real")
    // the home page, which `/docs/*` doesn't match
    expect(host.headers("/docs")["x-content-type-options"]).toBe("nosniff")
  })
})

describe("the configuration of the Worker", () => {
  const pages = [{ path: "/" }, { path: "/404.html" }]

  it.each([
    ["wrangler.jsonc", '{ "assets": { "directory": "./public" } }'],
    ["wrangler.toml", '[assets]\ndirectory = "./public"\n'],
  ])("warns about settings that %s lacks", async (file, content) => {
    const { warnings } = await adapt({
      pages,
      root: { [file]: content },
      trailingSlash: "never",
      pathPrefix: "/docs",
    })
    expect(warnings).toEqual([
      `@goatly/adapter-cloudflare: Add to the assets in ${file}: not_found_handling = "404-page", html_handling = "drop-trailing-slash", base_path = "/docs"`,
    ])
  })

  it.each([
    ["wrangler.jsonc", '{ "assets": { "not_found_handling": "404-page" } }'],
    ["cloudflare.config.ts", 'export default { assets: { notFoundHandling: "404-page" } }'],
    // Pages serves 404.html by itself
    ["wrangler.toml", 'pages_build_output_dir = "public"'],
  ])("says nothing when %s has them", async (file, content) => {
    expect((await adapt({ pages, root: { [file]: content } })).warnings).toEqual([])
  })
})
