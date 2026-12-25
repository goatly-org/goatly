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

/** goatly's routes as those of Vercel, with the path prefix of the site and what to warn about. */
export function createRoutes(input: RoutesInput): {
  routes: VercelRoute[]
  prefix: string
  warnings: string[]
} {
  const { routesManifest, headerRoutes, headerRules, trailingSlash } = input
  const warnings: string[] = []
  // (the first ones are the defaults for `<prefix>/*` and `<prefix>/static/*`)
  const prefix = headerRoutes[0]!.path.slice(0, -"/*".length)
  const defaults = headerRoutes.filter(
    ({ path }, i) => i < 2 && (path === `${prefix}/*` || path === `${prefix}/static/*`),
  )

  // Headers: a later route replaces those of an earlier one, so the rules of the site come last
  const forPattern = ({ source, headers }: (typeof headerRules)[number]): VercelRoute => ({
    src: `^${toRegex(source).source}$`,
    headers: toHeaders(headers),
    continue: true,
  })
  const rules = headerRules.filter(({ source }) => source !== `${prefix}/*`)
  const cacheRules = headerRules
    .filter(({ headers }) => cacheControl(headers))
    .map(({ source }) => new RegExp(`^${toRegex(source).source}$`))
  const bundles: string[] = []

  const redirects: VercelRoute[] = []
  const rewrites: VercelRoute[] = []
  const withoutExtension: string[] = []
  let conditional = 0
  for (const route of routesManifest) {
    const { path } = route
    if (route.type === "static") {
      if (/\/[:*]/.test(path)) {
        // a client-only route. Its page data is requested by the path of the page
        if (!route.filePath.endsWith(".html")) continue
        // (`/*` must not answer requests for missing files with a page)
        const files = /^\/[:*]/.test(path.slice(prefix.length))
          ? `(?!${escape(prefix)}/(?:assets|page-data|static)/)`
          : ""
        rewrites.push({
          src: `^${files}${toRegex(path).source}$`,
          dest: `${prefix}${encodeURI(route.filePath.slice("public".length))}`,
          check: true,
        })
      } else if (!route.filePath.endsWith(".html")) {
        if (!path.slice(path.lastIndexOf("/")).includes(".")) withoutExtension.push(path)
        if (
          cacheControl(route.headers) === IMMUTABLE &&
          !path.startsWith(`${prefix}/static/`) &&
          !cacheRules.some((rule) => rule.test(path))
        )
          bundles.push(path)
      }
    } else if (route.type === "redirect") {
      if (route.conditions) {
        conditional++
        continue
      }
      const url = /^https?:\/\//.test(path) ? new URL(path) : undefined
      const from = url ? url.pathname : path
      // `/about` → `/about/` and `/About` → `/about` would redirect to themselves otherwise
      const same = !url && normalized(from) === normalized(route.toPath)
      const { source, params } = same ? toRegex(from, from.endsWith("/") ? "/" : "") : toRegex(from)
      const matched = {
        src: `^${source}$`,
        ...(url && { has: [{ type: "host" as const, value: escape(url.host) }] }),
        ...((same || route.ignoreCase === false) && { caseSensitive: true as const }),
      }
      const target = toTarget(route.toPath, params)
      if (route.status >= 300 && route.status < 400)
        redirects.push({ ...matched, headers: { Location: target }, status: route.status })
      // a page of the site or of another server, under this URL
      else
        (route.force ? redirects : rewrites).push({
          ...matched,
          dest: target,
          check: true,
          ...(route.status !== 200 && { status: route.status }),
        })
    }
  }
  if (conditional)
    warnings.push(
      `${conditional} redirect${conditional > 1 ? "s" : ""} with "conditions" left out: they are Netlify's. Add them to vercel.json, with "has".`,
    )

  // as Vercel does for `trailingSlash` in vercel.json, and for Gatsby
  const slashes: VercelRoute[] = []
  if (trailingSlash === "always")
    slashes.push({ src: "^/(?:\\.well-known|api)(?:/.*)?$" }, ...forPaths(withoutExtension, {}), {
      src: "^/((?:[^/]+/)*[^/.]+)$",
      headers: { Location: "/$1/" },
      status: 308,
    })
  else if (trailingSlash === "never")
    slashes.push({ src: "^/([^/].*)/$", headers: { Location: "/$1" }, status: 308 })

  const notFound = input.notFoundPages.map(({ prefix: section, file }): VercelRoute => {
    const base = `${prefix}${section === "/" ? "" : section}`
    return {
      // (outside the path prefix, too)
      src: base === prefix ? "^/.*$" : `^${toRegex(`${base}/*`).source}$`,
      dest: `${prefix}/${encodeURI(file)}`,
      status: 404,
      // (a missing file in static/ must not be cached for a year)
      headers: { "cache-control": REVALIDATE },
    }
  })

  const routes: VercelRoute[] = [
    ...defaults.map(({ path, headers }) => forPattern({ source: path, headers })),
    ...forPaths(bundles, { headers: { "cache-control": IMMUTABLE }, continue: true }),
    ...rules.map(forPattern),
    ...redirects,
    ...slashes,
    { handle: "filesystem" },
    ...rewrites,
    ...(notFound.length ? [{ handle: "error" as const }, ...notFound] : []),
  ]
  return { routes, prefix, warnings }
}
