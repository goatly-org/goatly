import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createHeaderResolver, MUST_REVALIDATE_HEADERS } from "../src/node/adapter/headers"
import { createRoutes, type RoutesInput } from "../src/node/adapter/routes"
import type { Page } from "../src/node/types"
import { writeFiles } from "./e2e-helpers"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function publicDir(files: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-routes-"))
  dirs.push(dir)
  writeFiles(dir, Object.fromEntries(files.map((f) => [f, "x"])))
  return dir
}

const routesOf = ({ config, ...input }: Partial<RoutesInput> = {}) =>
  createRoutes({
    publicDir: publicDir([]),
    prefixPaths: false,
    pages: [],
    redirects: [],
    hashedFiles: new Set(),
    notFoundPages: new Set(),
    ...input,
    config: { headers: [], pathPrefix: "", trailingSlash: "always", ...config },
  })
const page = (p: string, matchPath?: string) => ({ path: p, matchPath }) as Page
const header = (headers: Array<{ key: string; value: string }>, key: string) =>
  headers.find((h) => h.key.toLowerCase() === key)?.value
const rule = (source: string, key: string, value: string) => ({ source, headers: [{ key, value }] })

describe("the routes of an adapter", () => {
  it("has the pages, their page data and the other files, the most specific first", () => {
    const { routes, headerRoutes } = routesOf({
      publicDir: publicDir([
        "about/index.html",
        "page-data/about/page-data.json",
        "page-data/app-data.json",
        "assets/a-123.js",
        "static/abc/photo.png",
        "CNAME",
        ".well-known/security.txt",
        "_headers",
        "_redirects",
      ]),
      pages: [page("/about/"), page("/app/", "/app/*rest"), page("/u/", "/u/:id")],
      hashedFiles: new Set(["assets/a-123.js"]),
    })
    const files = Object.fromEntries(
      routes.map((r) => [r.path, r.type === "static" ? r.filePath : undefined]),
    )
    expect(files).toEqual({
      "/about/": "public/about/index.html",
      "/page-data/about/page-data.json": "public/page-data/about/page-data.json",
      // (like Gatsby's, a wildcard also gets the trailing slash)
      "/app/*/": "public/app/index.html",
      "/page-data/app/*/page-data.json": "public/page-data/app/page-data.json",
      "/u/:id/": "public/u/index.html",
      "/page-data/u/:id/page-data.json": "public/page-data/u/page-data.json",
      "/page-data/app-data.json": "public/page-data/app-data.json",
      "/assets/a-123.js": "public/assets/a-123.js",
      "/static/abc/photo.png": "public/static/abc/photo.png",
      // (a file never gets a trailing slash)
      "/CNAME": "public/CNAME",
      "/.well-known/security.txt": "public/.well-known/security.txt",
    })
    const order = routes.map((r) => r.path)
    expect(order.indexOf("/u/:id/")).toBeLessThan(order.indexOf("/app/*/"))

    const cacheControl = (p: string) =>
      header(routes.find((r) => r.path === p)!.headers, "cache-control")
    expect(cacheControl("/about/")).toMatch(/must-revalidate/)
    expect(cacheControl("/page-data/app-data.json")).toMatch(/must-revalidate/)
    expect(cacheControl("/assets/a-123.js")).toMatch(/immutable/)
    expect(cacheControl("/static/abc/photo.png")).toMatch(/immutable/)
    // the wildcards cover everything but the bundles
    expect(headerRoutes.map((r) => r.path)).toEqual(["/*", "/static/*", "/assets/a-123.js"])
  })

  it("has the redirects, with the fields for the host", () => {
    const { routes } = routesOf({
      redirects: [
        { fromPath: "/a", toPath: "/b", isPermanent: true, redirectInBrowser: true },
        { fromPath: "/c/*", toPath: "/d/*", statusCode: 200, force: true, ignoreCase: false },
        { fromPath: "https://old.example/*", toPath: "https://new.example/*" },
      ],
    })
    const redirects = Object.fromEntries(routes.map(({ headers: _, ...r }) => [r.path, r]))
    expect(redirects["/a"]).toEqual({
      path: "/a",
      type: "redirect",
      toPath: "/b",
      status: 301,
      ignoreCase: true,
    })
    expect(redirects["/c/*"]).toMatchObject({ status: 200, force: true, ignoreCase: false })
    expect(redirects["https://old.example/*"]).toMatchObject({ status: 302 })
  })

  it("has the rules of the site as written, the least specific first", () => {
    const { headerRules, headerRoutes } = routesOf({
      publicDir: publicDir(["blog/a.png", "blog/b.png"]),
      prefixPaths: true,
      config: {
        pathPrefix: "/docs",
        trailingSlash: "always",
        headers: [
          rule("/blog/a.png", "x-a", "file"),
          rule("/blog/*", "x-a", "blog"),
          rule("/docs/*", "x-a", "all"),
        ],
      },
    })
    expect(headerRules).toEqual([
      rule("/docs/*", "x-a", "all"),
      rule("/docs/blog/*", "x-a", "blog"),
      rule("/docs/blog/a.png", "x-a", "file"),
    ])
    // (the routes repeat them for every file)
    expect(headerRoutes.map((r) => r.path)).toContain("/docs/blog/b.png")
  })

  it("has no client-only route for the 404 page of a section", () => {
    const { routes } = routesOf({
      pages: [page("/de/404/", "/de/*"), page("/app/", "/app/*")],
      notFoundPages: new Set(["/de/404/"]),
    })
    const paths = routes.map((r) => r.path)
    expect(paths).toContain("/de/404/")
    expect(paths).toContain("/app/*/")
    expect(paths).not.toContain("/de/*/")
  })

  it("adds the path prefix once", () => {
    const { routes, headerRoutes } = routesOf({
      publicDir: publicDir(["robots.txt", "blog/old/index.html"]),
      prefixPaths: true,
      config: {
        pathPrefix: "/blog",
        trailingSlash: "never",
        headers: [rule("/post", "x-a", "1"), rule("/blog/blogs", "x-b", "1")],
      },
      pages: [page("/"), page("/post"), page("/blogs"), page("/blog")],
      redirects: [{ fromPath: "/blog/x", toPath: "/blog/post" }],
    })
    const paths = routes.map((r) => r.path)
    expect(paths.filter((p) => !p.includes("page-data")).sort()).toEqual([
      "/blog/",
      "/blog/blog",
      "/blog/blogs",
      // (moved there by the adapter in an earlier build)
      "/blog/old/index.html",
      "/blog/post",
      "/blog/robots.txt",
      "/blog/x",
    ])
    expect(headerRoutes.slice(2)).toEqual([
      { path: "/blog/post", headers: [{ key: "x-a", value: "1" }] },
      { path: "/blog/blogs", headers: [{ key: "x-b", value: "1" }] },
    ])
  })
})

describe("the headers of routes", () => {
  it("applies the most specific rule last, whatever the case of the name", () => {
    const { resolve } = createHeaderResolver(
      [
        rule("/docs/a/", "x-frame-options", "exact"),
        rule("/docs/:page", "X-Frame-Options", "param"),
        rule("/docs/*", "X-Frame-Options", "wildcard"),
        rule("/*", "X-Frame-Options", "all"),
      ],
      "",
    )
    const frame = (p: string) => {
      const { headers } = resolve(p, MUST_REVALIDATE_HEADERS)
      expect(headers.filter((h) => h.key.toLowerCase() === "x-frame-options")).toHaveLength(1)
      return header(headers, "x-frame-options")
    }
    expect(frame("/docs/a/")).toBe("exact")
    expect(frame("/docs/b/")).toBe("param")
    expect(frame("/docs/b/c/")).toBe("wildcard")
    expect(frame("/docs")).toBe("wildcard")
    expect(frame("/")).toBe("all")
  })

  it("puts rules for all files into the wildcard, and lists no file for them", () => {
    const { defaults, resolve } = createHeaderResolver(
      [rule("/*", "x-a", "1"), rule("/static/*", "x-b", "1")],
      "",
    )
    expect(header(defaults[0]!.headers, "x-a")).toBe("1")
    expect(defaults[1]!.headers.map((h) => h.key)).toEqual(["cache-control", "x-b"])
    const about = resolve("/about/", MUST_REVALIDATE_HEADERS)
    expect(header(about.headers, "x-a")).toBe("1")
    expect(about.custom).toEqual([])
    // (shared: a large site has a route for every file)
    expect(resolve("/other/", MUST_REVALIDATE_HEADERS)).toBe(about)
  })

  it("lets a cache-control for all files replace the one of static/", () => {
    const { defaults, resolve } = createHeaderResolver(
      [rule("/*", "cache-control", "no-store")],
      "",
    )
    expect(defaults.map((d) => d.path)).toEqual(["/*"])
    const { headers, custom } = resolve("/static/a.png", MUST_REVALIDATE_HEADERS)
    expect(header(headers, "cache-control")).toBe("no-store")
    expect(custom).toEqual([])
  })
})
