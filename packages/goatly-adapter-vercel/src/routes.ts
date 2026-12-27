import type { IAdaptContext } from "goatly"

/**
 * A route of Vercel's Build Output API. Vercel tries them in order; one with `continue` only adds
 * its headers. Those after a `handle` are for a later phase: "filesystem" when no file has the path,
 * "error" when nothing else has it.
 * https://vercel.com/docs/build-output-api/configuration#routes
 */
export type VercelRoute =
  | { handle: "filesystem" | "error" }
  | {
      /** a regular expression for the whole path, without the query. Ignores case by default */
      src: string
      dest?: string
      headers?: Record<string, string>
      status?: number
      continue?: true
      caseSensitive?: true
      /** looks for a file at `dest` */
      check?: true
      has?: Array<{ type: "host"; value: string }>
    }

export interface RoutesInput extends Pick<
  IAdaptContext,
  "routesManifest" | "headerRoutes" | "headerRules" | "trailingSlash"
> {
  /** the site's 404 pages: the section, and the file in public/. The longest section comes first */
  notFoundPages: Array<{ prefix: string; file: string }>
}

/** Vercel's limit for the `src` of a route */
const MAX_SRC = 4096
const IMMUTABLE = "public, max-age=31536000, immutable"
const REVALIDATE = "public, max-age=0, must-revalidate"

const escape = (s: string) => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")

/** Matches a part of a path as it is written, and as browsers send it (`/über` → `/%C3%BCber`) */
function literal(text: string): string {
  const encoded = /%[\da-f]{2}/i.test(text) ? text : encodeURI(text)
  return encoded === text ? escape(text) : `(?:${escape(text)}|${escape(encoded)})`
}

/** `/blog/:slug/*` as a regular expression without its anchors, and the names of its groups */
function toRegex(pattern: string, slash = "/?"): { source: string; params: string[] } {
  const params: string[] = []
  let source = ""
  for (const segment of pattern.split("/").filter(Boolean)) {
    if (segment.startsWith("*")) {
      params.push("splat")
      // (all slashes before the group: `/blog//evil.example` must not redirect to `//evil.example`)
      return { source: `${source}(?:/+(.*))?`, params }
    }
    if (/^:./.test(segment)) {
      params.push(segment.slice(1))
      source += "/([^/]+)"
    } else source += `/${literal(segment)}`
  }
  return { source: source + (source ? slash : "/"), params }
}

/** The target of a redirect, with the groups of `params`: `/news/:slug`, `/news/*`, `/news/:splat` */
const toTarget = (toPath: string, params: string[]) =>
  toPath
    .replace(/\*$/, ":splat")
    .replace(/:([A-Za-z_]\w*)/g, (text, name) => {
      const group = params.indexOf(name) + 1
      return group ? `$${group}` : text
    })
    .replace(/[^\x21-\x7e]+/g, encodeURIComponent)

/** The routes for exact paths: as few as Vercel's limit for the length of a `src` allows */
function forPaths(paths: string[], route: { headers?: Record<string, string>; continue?: true }) {
  const routes: VercelRoute[] = []
  let sources: string[] = []
  let length = 0
  const flush = () => {
    if (sources.length) routes.push({ src: `^(?:${sources.join("|")})$`, ...route })
    sources = []
    length = 0
  }
  for (const path of paths) {
    const source = literal(path)
    if (length + source.length + 10 > MAX_SRC) flush()
    sources.push(source)
    length += source.length + 1
  }
  flush()
  return routes
}

const toHeaders = (headers: Array<{ key: string; value: string }>) =>
  Object.fromEntries(headers.map(({ key, value }) => [key.toLowerCase(), value]))

const cacheControl = (headers: Array<{ key: string; value: string }>) =>
  headers.find((h) => h.key.toLowerCase() === "cache-control")?.value

/** The path without what a redirect from `/About` to `/about/` changes */
const normalized = (path: string) => path.toLowerCase().split("/").filter(Boolean).join("/")

type Manifest = RoutesInput["routesManifest"][number]
type StaticRoute = Extract<Manifest, { type: "static" }>
type RedirectRoute = Extract<Manifest, { type: "redirect" }>

const forRule = ({ source, headers }: RoutesInput["headerRules"][number]): VercelRoute => ({
  src: `^${toRegex(source).source}$`,
  headers: toHeaders(headers),
  continue: true,
})

const isPattern = (path: string) => /\/[:*]/.test(path)
const isPage = ({ filePath }: StaticRoute) => filePath.endsWith(".html")

/** Serves the page of a client-only route for the paths that have no file */
function forClientOnlyRoute({ path, filePath }: StaticRoute, prefix: string): VercelRoute {
  // (`/*` must not answer requests for missing files with a page)
  const files = /^\/[:*]/.test(path.slice(prefix.length))
    ? `(?!${escape(prefix)}/(?:assets|page-data|static)/)`
    : ""
  return {
    src: `^${files}${toRegex(path).source}$`,
    dest: `${prefix}${encodeURI(filePath.slice("public".length))}`,
    check: true,
  }
}

/** The files with a hash in their name, but for those that a rule of the site sets the caching of */
function findBundles(
  files: StaticRoute[],
  headerRules: RoutesInput["headerRules"],
  prefix: string,
) {
  const cacheRules = headerRules
    .filter(({ headers }) => cacheControl(headers))
    .map(({ source }) => new RegExp(`^${toRegex(source).source}$`))
  return files
    .filter(
      ({ path, headers }) =>
        cacheControl(headers) === IMMUTABLE &&
        !path.startsWith(`${prefix}/static/`) &&
        !cacheRules.some((rule) => rule.test(path)),
    )
    .map(({ path }) => path)
}

/** What a redirect matches, and the names of the groups in it */
function matchRedirect({ path, toPath, ignoreCase }: RedirectRoute) {
  const url = /^https?:\/\//.test(path) ? new URL(path) : undefined
  const from = url ? url.pathname : path
  // `/about` → `/about/` and `/About` → `/about` would redirect to themselves otherwise
  const same = !url && normalized(from) === normalized(toPath)
  const { source, params } = same ? toRegex(from, from.endsWith("/") ? "/" : "") : toRegex(from)
  const matched = {
    src: `^${source}$`,
    ...(url && { has: [{ type: "host" as const, value: escape(url.host) }] }),
    ...((same || ignoreCase === false) && { caseSensitive: true as const }),
  }
  return { matched, params }
}

/** A redirect, and whether it applies to paths that have a file, too */
function forRedirect(route: RedirectRoute): { route: VercelRoute; beforeFiles: boolean } {
  const { status } = route
  const { matched, params } = matchRedirect(route)
  const target = toTarget(route.toPath, params)
  if (status >= 300 && status < 400)
    return { route: { ...matched, headers: { Location: target }, status }, beforeFiles: true }
  // a page of the site or of another server, under this URL
  return {
    route: { ...matched, dest: target, check: true, ...(status !== 200 && { status }) },
    beforeFiles: !!route.force,
  }
}

/** One URL per page, as Vercel does it for `trailingSlash` in vercel.json, and for Gatsby */
function forTrailingSlash(option: RoutesInput["trailingSlash"], files: StaticRoute[]) {
  const routes: VercelRoute[] = []
  if (option === "always") {
    const withoutExtension = files
      .map(({ path }) => path)
      .filter((path) => !path.slice(path.lastIndexOf("/")).includes("."))
    routes.push({ src: "^/(?:\\.well-known|api)(?:/.*)?$" }, ...forPaths(withoutExtension, {}), {
      src: "^/((?:[^/]+/)*[^/.]+)$",
      headers: { Location: "/$1/" },
      status: 308,
    })
  } else if (option === "never")
    routes.push({ src: "^/([^/].*)/$", headers: { Location: "/$1" }, status: 308 })
  return routes
}

function forNotFoundPage(
  { prefix: section, file }: RoutesInput["notFoundPages"][number],
  prefix: string,
): VercelRoute {
  return {
    // (outside the path prefix, too)
    src: section === "/" ? "^/.*$" : `^${toRegex(`${prefix}${section}/*`).source}$`,
    dest: `${prefix}/${encodeURI(file)}`,
    status: 404,
    // (a missing file in static/ must not be cached for a year)
    headers: { "cache-control": REVALIDATE },
  }
}

/** goatly's routes as those of Vercel, with the path prefix of the site and what to warn about. */
export function createRoutes(input: RoutesInput): {
  routes: VercelRoute[]
  prefix: string
  warnings: string[]
} {
  const { routesManifest, headerRoutes, headerRules } = input
  // (the first ones are the defaults for `<prefix>/*` and `<prefix>/static/*`)
  const prefix = headerRoutes[0]!.path.slice(0, -"/*".length)
  const defaults = headerRoutes
    .slice(0, 2)
    .filter(({ path }) => path === `${prefix}/*` || path === `${prefix}/static/*`)

  const files: StaticRoute[] = []
  const redirects: VercelRoute[] = []
  const rewrites: VercelRoute[] = []
  let conditional = 0
  for (const route of routesManifest) {
    if (route.type === "static") {
      if (!isPage(route)) {
        // (the page data of a client-only route is requested by the path of its page)
        if (!isPattern(route.path)) files.push(route)
      } else if (isPattern(route.path)) rewrites.push(forClientOnlyRoute(route, prefix))
    } else if (route.type === "redirect") {
      if (route.conditions) conditional++
      else {
        const { route: redirect, beforeFiles } = forRedirect(route)
        ;(beforeFiles ? redirects : rewrites).push(redirect)
      }
    }
  }
  const bundles = findBundles(files, headerRules, prefix)
  const notFound = input.notFoundPages.map((page) => forNotFoundPage(page, prefix))

  const routes: VercelRoute[] = [
    // Headers: a later route replaces those of an earlier one, so the rules of the site come last
    ...defaults.map(({ path, headers }) => forRule({ source: path, headers })),
    ...forPaths(bundles, { headers: { "cache-control": IMMUTABLE }, continue: true }),
    ...headerRules.filter(({ source }) => source !== `${prefix}/*`).map(forRule),
    ...redirects,
    ...forTrailingSlash(input.trailingSlash, files),
    { handle: "filesystem" },
    ...rewrites,
    ...(notFound.length ? [{ handle: "error" as const }, ...notFound] : []),
  ]
  const warnings = conditional
    ? [
        `${conditional} redirect${conditional > 1 ? "s" : ""} with "conditions" left out: they are Netlify's. Add them to vercel.json, with "has".`,
      ]
    : []
  return { routes, prefix, warnings }
}
