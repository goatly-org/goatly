import { describe, expect, it } from "vitest"
import {
  AstroRoutes,
  devTarget,
  pageOfPageDataUrl,
  pageOwner,
  type AstroRoute,
  type DevContext,
} from "../src/routes"

/** a route as `astro:routes:resolved` lists it */
function route(pattern: string, options: Partial<AstroRoute> = {}): AstroRoute {
  const dynamic = pattern.includes("[")
  const source = pattern
    .split("/")
    .filter(Boolean)
    .map((segment) =>
      segment.startsWith("[...")
        ? "(?:\\/(.*?))?"
        : segment.startsWith("[")
          ? "\\/([^/]+?)"
          : `\\/${segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
    )
    .join("")
  return {
    pattern,
    patternRegex: new RegExp(`^${source || "\\/"}\\/?$`),
    type: "page",
    origin: "project",
    pathname: dynamic ? undefined : pattern,
    entrypoint: `astro/pages${pattern}.astro`,
    ...options,
  }
}

function routesOf(...list: AstroRoute[]) {
  const routes = new AstroRoutes()
  routes.set(list)
  return routes
}

const goatlyPages = new Set(["/", "/legacy/", "/about/", "/blog/first/"])
const hasPage = (pathname: string) =>
  goatlyPages.has(pathname.endsWith("/") ? pathname : `${pathname}/`)

describe("which URLs are Astro's", () => {
  it("a route without parameters makes the URL Astro's, with or without a trailing slash", () => {
    const routes = routesOf(route("/about"))
    expect(routes.hasStaticRoute("/about/")).toBe(true)
    expect(routes.hasStaticRoute("/about")).toBe(true)
    expect(routes.hasStaticRoute("/about/team/")).toBe(false)
    expect(routes.hasDynamicRoute("/about/")).toBe(false)
  })

  it("ignores Astro's internal routes and its built-in 404", () => {
    const routes = routesOf(
      route("/_image", { origin: "internal", type: "endpoint" }),
      route("/404", { origin: "internal" }),
    )
    expect(routes.hasStaticRoute("/_image")).toBe(false)
    expect(routes.hasNotFoundPage()).toBe(false)
    expect(routesOf(route("/404")).hasNotFoundPage()).toBe(true)
  })

  it("the 404 page is no static route for /404", () => {
    // (it answers every unknown URL: goatly's own /404/ page stays reachable)
    expect(routesOf(route("/404")).hasStaticRoute("/404/")).toBe(false)
  })

  it("decides pages: Astro's static routes, goatly's pages, Astro's dynamic routes, then the 404 page", () => {
    const routes = routesOf(route("/about"), route("/notes/[slug]"), route("/[...rest]"))
    // both have /about/: Astro's
    expect(pageOwner("/about/", routes, hasPage)).toBe("astro")
    // a catch-all in Astro does not take goatly's pages
    expect(pageOwner("/legacy/", routes, hasPage)).toBe("goatly")
    expect(pageOwner("/", routes, hasPage)).toBe("goatly")
    expect(pageOwner("/notes/a/", routes, hasPage)).toBe("astro")
    expect(pageOwner("/anything/else/", routes, hasPage)).toBe("astro")
  })

  it("an unknown URL gets Astro's 404 page when the site has one, else goatly's", () => {
    expect(pageOwner("/nope/", routesOf(route("/about")), hasPage)).toBe("goatly")
    expect(pageOwner("/nope/", routesOf(route("/about"), route("/404")), hasPage)).toBe("astro")
  })

  it("maps page-data URLs to pages", () => {
    expect(pageOfPageDataUrl("/page-data/index/page-data.json")).toBe("/")
    expect(pageOfPageDataUrl("/page-data/blog/first/page-data.json")).toBe("/blog/first/")
    expect(pageOfPageDataUrl("/page-data/app-data.json")).toBeUndefined()
    expect(pageOfPageDataUrl("/page-data/sq/d/1.json")).toBeUndefined()
  })
})

describe("who answers a request in astro dev", () => {
  const ctx: DevContext = {
    devBase: "/__goatly/",
    routes: routesOf(
      route("/about"),
      route("/notes/[slug]"),
      route("/feed.json", { type: "endpoint" }),
    ),
    hasPage,
    hasPublicFile: (pathname) => pathname === "/static/abc/photo.jpg",
  }
  const html = "text/html,application/xhtml+xml"
  const target = (pathname: string, accept = "*/*", method = "GET") =>
    devTarget({ method, pathname, accept }, ctx)

  it("goatly's Vite dev server answers under its base, Astro's everywhere else", () => {
    expect(target("/__goatly/@vite/client")).toBe("goatly")
    expect(target("/__goatly/src/pages/index.tsx")).toBe("goatly")
    expect(target("/__goatly")).toBe("goatly")
    expect(target("/@vite/client")).toBe("astro")
    expect(target("/@id/astro:scripts/page.js")).toBe("astro")
    expect(target("/src/components/header.tsx")).toBe("astro")
    expect(target("/_astro/client.js")).toBe("astro")
  })

  it("GraphiQL and the refresh endpoint are goatly's", () => {
    expect(target("/___graphql", html)).toBe("goatly")
    expect(target("/___graphql", "application/json", "POST")).toBe("goatly")
    expect(target("/__refresh", "*/*", "POST")).toBe("goatly")
  })

  it("pages: navigations and fetches of goatly's pages are goatly's", () => {
    expect(target("/", html)).toBe("goatly")
    expect(target("/legacy/", html)).toBe("goatly")
    // (Astro's client router fetches the document of a link's target)
    expect(target("/legacy/")).toBe("goatly")
    expect(target("/about/", html)).toBe("astro")
    expect(target("/notes/a/", html)).toBe("astro")
  })

  it("unknown URLs: goatly's 404 page for navigations only", () => {
    expect(target("/nope/", html)).toBe("goatly")
    expect(target("/nope/")).toBe("astro")
    expect(target("/api/thing", "application/json", "POST")).toBe("astro")
  })

  it("page-data: goatly's pages, and the marker for the pages that are Astro's", () => {
    expect(target("/page-data/legacy/page-data.json")).toBe("goatly")
    expect(target("/page-data/app-data.json")).toBe("goatly")
    expect(target("/page-data/sq/d/123.json")).toBe("goatly")
    // both have /about/
    expect(target("/page-data/about/page-data.json")).toBe("marker")
    expect(target("/page-data/notes/a/page-data.json")).toBe("marker")
    // neither has it: goatly answers (404), and the browser loads the document
    expect(target("/page-data/nope/page-data.json")).toBe("goatly")
  })

  it("files: Astro's endpoints and public directory first, then goatly's public/", () => {
    expect(target("/feed.json")).toBe("astro")
    expect(target("/static/abc/photo.jpg")).toBe("goatly")
    expect(target("/static/abc/photo.jpg", html)).toBe("goatly")
    expect(target("/favicon.ico")).toBe("astro")
    expect(target("/robots.txt")).toBe("astro")
  })
})
