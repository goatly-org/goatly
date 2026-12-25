import type { IRedirectRoute } from "goatly"
import { describe, expect, it } from "vitest"
import {
  createHeaderResolver,
  MUST_REVALIDATE_HEADERS,
} from "../../goatly/src/node/adapter/headers"
import { createRoutes, type RoutesInput } from "../src/routes"
import { request } from "./vercel"

const immutable = { key: "cache-control", value: "public, max-age=31536000, immutable" }
const page = (path: string, filePath: string) =>
  ({ type: "static", path, filePath, headers: MUST_REVALIDATE_HEADERS }) as const
const file = (path: string, headers = MUST_REVALIDATE_HEADERS) =>
  ({ type: "static", path, filePath: `public${path}`, headers }) as const
const redirect = (path: string, toPath: string, more = {}): IRedirectRoute => ({
  type: "redirect",
  path,
  toPath,
  status: 301,
  ignoreCase: true,
  headers: [],
  ...more,
})
const rule = (source: string, key: string, value: string) => ({ source, headers: [{ key, value }] })

/** a site on Vercel: `get(path)` is what it answers */
function site({
  files = [],
  rules = [],
  prefix = "",
  ...input
}: Partial<RoutesInput> & {
  files?: string[]
  rules?: Parameters<typeof createHeaderResolver>[0]
  prefix?: string
}) {
  const resolver = createHeaderResolver(rules, prefix)
  const created = createRoutes({
    routesManifest: [],
    headerRoutes: resolver.defaults,
    headerRules: resolver.rules,
    trailingSlash: "ignore",
    notFoundPages: [{ prefix: "/", file: "404.html" }],
    ...input,
  })
  const all = [...files, `${prefix}/404.html`]
  return { ...created, get: (url: string) => request(created.routes, all, url) }
}

describe("headers on Vercel", () => {
  it("caches files with a hash, and lets the most specific rule of the site win", () => {
    const { get, routes } = site({
      files: ["/index.html", "/static/a/x.png", "/assets/a-1.js", "/blog/a/index.html"],
      routesManifest: [file("/assets/a-1.js", [immutable]), file("/assets/b-1.js", [immutable])],
      rules: [
        rule("/blog/a", "x-a", "page"),
        rule("/blog/*", "x-a", "blog"),
        rule("/*", "X-A", "all"),
      ],
    })
    expect(get("/").headers).toMatchObject({
      "cache-control": "public, max-age=0, must-revalidate",
      "x-content-type-options": "nosniff",
      "x-a": "all",
    })
    expect(get("/static/a/x.png").headers).toMatchObject({ "cache-control": immutable.value })
    expect(get("/assets/a-1.js").headers).toMatchObject({ "cache-control": immutable.value })
    expect(get("/blog/b").headers).toMatchObject({ "x-a": "blog" })
    expect(get("/blog/a/").headers).toMatchObject({ "x-a": "page" })
    // one for both bundles
    expect(routes.filter((r) => "src" in r && r.src.includes("assets"))).toHaveLength(1)
  })

  it("keeps the caching that the site sets for its bundles", () => {
    const { get } = site({
      files: ["/assets/a-1.js"],
      routesManifest: [file("/assets/a-1.js", [immutable])],
      rules: [rule("/assets/*", "cache-control", "no-store")],
    })
    expect(get("/assets/a-1.js").headers).toMatchObject({ "cache-control": "no-store" })
  })

  it("does not cache the 404 page for a missing file", () => {
    expect(site({}).get("/static/gone.png")).toMatchObject({
      status: 404,
      file: "/404.html",
      headers: { "cache-control": "public, max-age=0, must-revalidate" },
    })
  })

  it("stays within the length that Vercel allows for a route", () => {
    const paths = Array.from({ length: 1000 }, (_, i) => `/assets/template-${i}-abcdefgh.js`)
    const { routes, get } = site({
      files: paths,
      routesManifest: paths.map((p) => file(p, [immutable])),
    })
    expect(routes.length).toBeLessThan(20)
    for (const route of routes) if ("src" in route) expect(route.src.length).toBeLessThan(4097)
    for (const p of [paths[0]!, paths[999]!])
      expect(get(p).headers).toMatchObject({ "cache-control": immutable.value })
  })
})

describe("redirects on Vercel", () => {
  const { get, warnings } = site({
    files: ["/index.html", "/new/index.html", "/proxied/index.html", "/de/404.html"],
    routesManifest: [
      redirect("/old", "/new/"),
      redirect("/über", "/straße"),
      redirect("/posts/:id/:slug", "/p/:slug?id=:id", { status: 302 }),
      redirect("/blog/*", "/news/:splat"),
      redirect("/docs/*", "/guide/*"),
      redirect("/About", "/about/"),
      redirect("/Case", "/new/", { ignoreCase: false }),
      redirect("https://old.example/*", "https://new.example/*"),
      redirect("/rewritten", "/new/", { status: 200 }),
      redirect("/proxied", "https://other.example/", { status: 200 }),
      redirect("/api/*", "https://api.example/:splat", { status: 200, force: true }),
      redirect("/de/*", "/de/404.html", { status: 404 }),
      redirect("/country", "/new/", { conditions: { country: "de" } }),
    ],
  })
  const location = (url: string) => {
    const { status, headers } = get(url)
    return [status, headers.location]
  }

  it("redirects paths, parameters and wildcards", () => {
    expect(location("/old")).toEqual([301, "/new/"])
    expect(location("/OLD/")).toEqual([301, "/new/"])
    expect(location("/%C3%BCber")).toEqual([301, "/stra%C3%9Fe"])
    expect(location("/posts/7/hello")).toEqual([302, "/p/hello?id=7"])
    expect(location("/blog/2020/a")).toEqual([301, "/news/2020/a"])
    expect(location("/docs/a")).toEqual([301, "/guide/a"])
    expect(location("https://old.example/a")).toEqual([301, "https://new.example/a"])
  })

  it("does not redirect to another site, or to the same path", () => {
    expect(
      site({ routesManifest: [redirect("/a/*", "/:splat")] }).get("/a//evil.example").headers,
    ).toMatchObject({ location: "/evil.example" })
    expect(location("/About")).toEqual([301, "/about/"])
    expect(get("/about/").status).toBe(404)
  })

  it("respects ignoreCase", () => {
    expect(location("/Case")).toEqual([301, "/new/"])
    expect(get("/case").status).toBe(404)
  })

  it("serves other pages and servers with status 200, and 404 pages with 404", () => {
    expect(get("/rewritten")).toMatchObject({ status: 200, file: "/new/index.html" })
    expect(get("/api/users")).toMatchObject({ status: 200, file: "https://api.example/users" })
    // a file wins over a rewrite without `force`
    expect(get("/proxied")).toMatchObject({ status: 200, file: "/proxied/index.html" })
    expect(get("/de/x")).toMatchObject({ status: 404, file: "/de/404.html" })
  })

  it("leaves out redirects with Netlify's conditions", () => {
    expect(get("/country").status).toBe(404)
    expect(warnings).toEqual([expect.stringContaining('1 redirect with "conditions"')])
  })
})

describe("pages on Vercel", () => {
  const routesManifest = [
    page("/app/settings/", "public/app/settings/index.html"),
    page("/user/:id/", "public/user/index.html"),
    page("/app/*/", "public/app/index.html"),
    page("/page-data/app/*/page-data.json", "public/page-data/app/page-data.json"),
    page("/*/", "public/any/index.html"),
  ]
  const files = ["/app/settings/index.html", "/user/index.html", "/app/index.html"]

  it("serves client-only routes, but not in place of a file", () => {
    const { get } = site({ files: [...files, "/any/index.html"], routesManifest })
    expect(get("/app")).toMatchObject({ status: 200, file: "/app/index.html" })
    expect(get("/app/a/b")).toMatchObject({ status: 200, file: "/app/index.html" })
    expect(get("/app/settings/")).toMatchObject({ file: "/app/settings/index.html" })
    expect(get("/user/1")).toMatchObject({ status: 200, file: "/user/index.html" })
    expect(get("/other")).toMatchObject({ status: 200, file: "/any/index.html" })
    expect(get("/assets/gone.js").status).toBe(404)
    expect(get("/page-data/gone/page-data.json").status).toBe(404)
  })

  it("serves the 404 page of the section", () => {
    const { get } = site({
      files: ["/de/404.html"],
      notFoundPages: [
        { prefix: "/de", file: "de/404.html" },
        { prefix: "/", file: "404.html" },
      ],
    })
    expect(get("/de/x")).toMatchObject({ status: 404, file: "/de/404.html" })
    expect(get("/design")).toMatchObject({ status: 404, file: "/404.html" })
  })

  it('adds the trailing slash for "always", not to files and functions', () => {
    const { get } = site({
      trailingSlash: "always",
      files: ["/index.html", "/a/index.html", "/CNAME", "/.well-known/assetlinks", "/x.txt"],
      routesManifest: [file("/CNAME"), file("/.well-known/assetlinks"), file("/x.txt")],
    })
    expect(get("/a")).toMatchObject({ status: 308, headers: { location: "/a/" } })
    for (const path of ["/a/", "/", "/CNAME", "/.well-known/assetlinks", "/x.txt"])
      expect(get(path).status).toBe(200)
    expect(get("/api/hello").status).toBe(404)
  })

  it('removes the trailing slash for "never"', () => {
    const { get } = site({ trailingSlash: "never", files: ["/index.html", "/a/index.html"] })
    expect(get("/a/")).toMatchObject({ status: 308, headers: { location: "/a" } })
    expect(get("/a")).toMatchObject({ status: 200, file: "/a/index.html" })
    expect(get("/").status).toBe(200)
    expect(get("//evil.example/").status).not.toBe(308)
  })

  it("works below a path prefix", () => {
    const { get, prefix } = site({
      prefix: "/docs",
      files: ["/docs/index.html", "/docs/app/index.html", "/docs/static/a.png"],
      routesManifest: [
        page("/docs/app/*/", "public/app/index.html"),
        redirect("/docs/old", "/docs/"),
      ],
      rules: [rule("/app/*", "x-a", "app")],
    })
    expect(prefix).toBe("/docs")
    expect(get("/docs/app/x")).toMatchObject({
      file: "/docs/app/index.html",
      headers: { "x-a": "app" },
    })
    expect(get("/docs/static/a.png").headers).toMatchObject({ "cache-control": immutable.value })
    expect(get("/docs/old").headers).toMatchObject({ location: "/docs/" })
    expect(get("/nope")).toMatchObject({ status: 404, file: "/docs/404.html" })
  })
})
