/**
 * Which URLs are Astro's. In `astro dev` the integration decides per request whether Astro or
 * goatly answers; the build decides by the files Astro generated (see `merge.ts`).
 */
import type { IntegrationResolvedRoute } from "astro"

export type AstroRoute = Pick<
  IntegrationResolvedRoute,
  "pattern" | "patternRegex" | "type" | "origin" | "pathname" | "entrypoint"
>

/** routes of the site (its pages, endpoints and redirects, and those integrations inject) */
function isSiteRoute(route: AstroRoute): boolean {
  return route.origin !== "internal" && route.type !== "fallback"
}

/** without the trailing slash (except "/"): Astro's route patterns have none */
function withoutTrailingSlash(pathname: string): string {
  return pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname
}

function matches(route: AstroRoute, pathname: string): boolean {
  return (
    route.patternRegex.test(pathname) || route.patternRegex.test(withoutTrailingSlash(pathname))
  )
}

/** the site's own 404 page (`src/pages/404.astro`), not Astro's built-in one */
const isNotFoundRoute = (route: AstroRoute) => route.pattern === "/404"

export class AstroRoutes {
  private routes: AstroRoute[] = []

  set(routes: readonly AstroRoute[]) {
    this.routes = routes.filter(isSiteRoute)
  }

  /**
   * A route without parameters answers the URL (`src/pages/about.astro` for `/about/`): the URL
   * is Astro's, whatever goatly has for it. (Not the 404 page: it answers every unknown URL.)
   */
  hasStaticRoute(pathname: string): boolean {
    return this.routes.some(
      (route) =>
        route.pathname !== undefined && !isNotFoundRoute(route) && matches(route, pathname),
    )
  }

  /**
   * A route with parameters matches the URL (`src/pages/blog/[slug].astro` for `/blog/a/`). Whether
   * it has a page for it only Astro knows (`getStaticPaths()`): a page of goatly at the URL wins.
   */
  hasDynamicRoute(pathname: string): boolean {
    return this.routes.some((route) => route.pathname === undefined && matches(route, pathname))
  }

  /** the site has a 404 page of its own in Astro */
  hasNotFoundPage(): boolean {
    return this.routes.some(isNotFoundRoute)
  }

  /** the entrypoints of the routes (relative to the root), e.g. `src/pages/about.astro` */
  entrypoints(): string[] {
    return this.routes.map((route) => route.entrypoint)
  }
}

export type Owner = "astro" | "goatly"

/**
 * Who answers a page request in `astro dev`:
 *
 * 1. Astro, when one of its routes without parameters matches,
 * 2. goatly, when it has a page (or client-only route) for the URL,
 * 3. Astro, when one of its routes with parameters matches,
 * 4. for an unknown URL: Astro's 404 page when the site has one, else goatly's (and when there is
 *    none either, Astro's built-in one).
 */
export function pageOwner(
  pathname: string,
  routes: AstroRoutes,
  goatlyHasPage: (pathname: string) => boolean,
): Owner {
  if (routes.hasStaticRoute(pathname)) return "astro"
  if (goatlyHasPage(pathname)) return "goatly"
  if (routes.hasDynamicRoute(pathname)) return "astro"
  return routes.hasNotFoundPage() ? "astro" : "goatly"
}

/** `/about/` for `/page-data/about/page-data.json`, `/` for `/page-data/index/page-data.json` */
export function pageOfPageDataUrl(pathname: string): string | undefined {
  const match = /^\/page-data\/(.*)\/page-data\.json$/.exec(pathname)
  if (!match) return undefined
  return match[1] === "index" ? "/" : `/${match[1]}/`
}

/** who answers a request in `astro dev`: `"marker"` is the page-data of a page that is Astro's */
export type DevTarget = "astro" | "goatly" | "marker"

export interface DevRequest {
  method: string
  /** decoded, without query */
  pathname: string
  accept: string
}

export interface DevContext {
  /** the base of goatly's Vite dev server, e.g. "/__goatly/" */
  devBase: string
  routes: AstroRoutes
  /** goatly has a page (or client-only route) for the URL */
  hasPage(pathname: string): boolean
  /** goatly's public/ has the file (what its plugins wrote: processed images, a web manifest) */
  hasPublicFile(pathname: string): boolean
}

/**
 * The requests goatly answers in `astro dev`; everything else is Astro's – its pages, the modules
 * of its Vite dev server, its public directory.
 */
export function devTarget(req: DevRequest, ctx: DevContext): DevTarget {
  const { pathname } = req
  const { routes } = ctx

  // goatly's Vite dev server: the modules, styles and assets of its pages
  if (pathname === ctx.devBase.slice(0, -1) || pathname.startsWith(ctx.devBase)) return "goatly"
  // GraphiQL and the refresh endpoint
  if (pathname === "/___graphql" || pathname === "/__graphql" || pathname === "/__refresh")
    return "goatly"

  if (pathname.startsWith("/page-data/")) {
    // goatly's browser runtime asks for the page-data of a page before it navigates to it (or
    // prefetches it): for a page of Astro's it gets the marker that makes it load the document
    const page = pageOfPageDataUrl(pathname)
    const astroHasRoute =
      page !== undefined &&
      (routes.hasStaticRoute(page) || (!ctx.hasPage(page) && routes.hasDynamicRoute(page)))
    return astroHasRoute ? "marker" : "goatly"
  }

  if (req.method !== "GET" && req.method !== "HEAD") return "astro"

  const navigation = req.accept.includes("text/html")
  const extension = pathname.endsWith("/") ? "" : /\.[^./]+$/.exec(pathname)?.[0]
  if (extension && !/^\.html?$/i.test(extension)) {
    // a file: Astro's routes (endpoints such as /rss.xml) and its public directory first, then
    // what goatly's plugins wrote to public/
    if (routes.hasStaticRoute(pathname) || routes.hasDynamicRoute(pathname)) return "astro"
    if (ctx.hasPublicFile(pathname)) return "goatly"
    // (a module of Astro's Vite dev server, a file of its public directory, or nothing)
    if (!navigation) return "astro"
  }
  // Vite's and Astro's own URLs: /@vite/client, /@id/…, /_astro/…, /_image
  if (/^\/[@_.]/.test(pathname)) return "astro"

  // a page
  if (pageOwner(pathname, routes, ctx.hasPage) === "astro") return "astro"
  // goatly's page. For an unknown URL its 404 page, when the browser navigates there: other
  // requests (a `fetch()`) for unknown URLs are Astro's to answer
  if (!navigation && !ctx.hasPage(pathname)) return "astro"
  return "goatly"
}
