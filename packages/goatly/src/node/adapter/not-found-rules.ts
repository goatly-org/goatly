import type { NotFoundEntry } from "../../runtime/not-found"
import { BASE_HEADERS } from "./headers"
import type { Route } from "./types"

/**
 * The routes with a rule for the unknown URLs of each section (`notFoundPages`), for Netlify: other
 * hosts find the 404 page of a section without one, or have no rules with status 404. The rules come
 * last: pages, client-only routes and redirects win over the 404 pages, also those for all URLs.
 * Only a 404 page the site sets for all URLs comes later.
 *
 * @param sections longest prefix first
 */
export function withNotFoundRules(
  routes: Route[],
  sections: NotFoundEntry[],
  pathPrefix: string,
): Route[] {
  const rules = sections.map((section): Route => ({
    path: `${pathPrefix}${section.prefix}/*`,
    type: "redirect",
    toPath: `${pathPrefix}${section.path}`,
    status: 404,
    ignoreCase: true,
    headers: BASE_HEADERS,
  }))
  const fallback = routes.findIndex(
    (r) => r.type === "redirect" && r.status === 404 && r.path === `${pathPrefix}/*`,
  )
  const end = fallback < 0 ? routes.length : fallback
  return [...routes.slice(0, end), ...rules, ...routes.slice(end)]
}
