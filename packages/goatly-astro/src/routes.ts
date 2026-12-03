/**
 * Which URLs are Astro's.
 *
 * In `astro build` the files decide: goatly builds its pages, Astro its own, and a page both built
 * is Astro's (see `merge.ts`). In `astro dev` the integration decides per request, to the same
 * effect:
 *
 * 1. Astro, when one of its routes without parameters matches (`src/pages/about.astro` for
 *    `/about/`),
 * 2. goatly, for what it has: a page or client-only route for the URL, the page's data, the site's
 *    dev middleware, a file its plugins wrote to public/,
 * 3. Astro, for everything else: its routes with parameters (so a catch-all route does not take
 *    goatly's pages), the modules of its Vite dev server, its public directory,
 * 4. an unknown URL gets Astro's 404 page when the site has one, else goatly's (and when there is
 *    none either, Astro's built-in one).
 */
import type { IntegrationResolvedRoute } from "astro"

export type AstroRoute = Pick<
  IntegrationResolvedRoute,
  "pattern" | "patternRegex" | "type" | "origin" | "pathname"
>

/** routes of the site (its pages, endpoints and redirects, and those integrations inject) */
function isSiteRoute(route: AstroRoute): boolean {
  return route.origin !== "internal" && route.type !== "fallback"
}

/** (Astro's route patterns have no trailing slash) */
function matches(route: AstroRoute, pathname: string): boolean {
  return (
    route.patternRegex.test(pathname) ||
    (pathname.length > 1 &&
      pathname.endsWith("/") &&
      route.patternRegex.test(pathname.slice(0, -1)))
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
}

export interface DevRequest {
  method: string
  /** decoded, without query */
  pathname: string
  accept: string
}

/**
 * goatly had nothing for a request in `astro dev` (rule 4 above): whether goatly's 404 page
 * answers it. Only a navigation to a URL that no route of Astro's matches, in a site without a 404
 * page in Astro: any other request is Astro's.
 */
export function wantsGoatlyNotFound(request: DevRequest, routes: AstroRoutes): boolean {
  if (request.method !== "GET" && request.method !== "HEAD") return false
  if (!request.accept.includes("text/html")) return false
  return !routes.hasDynamicRoute(request.pathname) && !routes.hasNotFoundPage()
}
