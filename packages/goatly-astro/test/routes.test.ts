import { describe, expect, it } from "vitest"
import { AstroRoutes, wantsGoatlyNotFound, type AstroRoute } from "../src/routes"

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
    ...options,
  }
}

function routesOf(...list: AstroRoute[]) {
  const routes = new AstroRoutes()
  routes.set(list)
  return routes
}

describe("which URLs are Astro's", () => {
  it("a route without parameters makes the URL Astro's, with or without a trailing slash", () => {
    const routes = routesOf(route("/about"), route("/feed.json", { type: "endpoint" }))
    expect(routes.hasStaticRoute("/about/")).toBe(true)
    expect(routes.hasStaticRoute("/about")).toBe(true)
    expect(routes.hasStaticRoute("/feed.json")).toBe(true)
    expect(routes.hasStaticRoute("/about/team/")).toBe(false)
    expect(routes.hasStaticRoute("/")).toBe(false)
    expect(routes.hasDynamicRoute("/about/")).toBe(false)
  })

  it("a route with parameters is no claim on the URL: a page of goatly's there wins", () => {
    const routes = routesOf(route("/notes/[slug]"), route("/[...rest]"))
    expect(routes.hasStaticRoute("/notes/a/")).toBe(false)
    expect(routes.hasDynamicRoute("/notes/a/")).toBe(true)
    // (a catch-all matches everything, and takes nothing from goatly)
    expect(routes.hasStaticRoute("/legacy/")).toBe(false)
    expect(routes.hasDynamicRoute("/legacy/")).toBe(true)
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
})

describe("an unknown URL in astro dev: whose 404 page", () => {
  const html = "text/html,application/xhtml+xml"
  const wants = (routes: AstroRoutes, pathname: string, accept = html, method = "GET") =>
    wantsGoatlyNotFound({ method, pathname, accept }, routes)

  it("goatly's, when Astro has no route for the URL and no 404 page of its own", () => {
    expect(wants(routesOf(route("/about")), "/nope/")).toBe(true)
  })

  it("Astro's, when the site has a 404 page in Astro", () => {
    expect(wants(routesOf(route("/about"), route("/404")), "/nope/")).toBe(false)
  })

  it("Astro's, when one of its routes with parameters matches the URL", () => {
    // (whether it has a page for it only Astro knows)
    expect(wants(routesOf(route("/notes/[slug]")), "/notes/a/")).toBe(false)
    expect(wants(routesOf(route("/notes/[slug]")), "/nope/")).toBe(true)
  })

  it("only for navigations: other requests are Astro's to answer", () => {
    const routes = routesOf(route("/about"))
    // (a module of Astro's Vite dev server, a `fetch()`, a form post)
    expect(wants(routes, "/@vite/client", "*/*")).toBe(false)
    expect(wants(routes, "/api/thing", "application/json")).toBe(false)
    expect(wants(routes, "/nope/", html, "POST")).toBe(false)
  })
})
