import { rankRoute } from "../../runtime/router/utils"
import type { HeaderRoute, HeaderRule, Headers } from "./types"

export const BASE_HEADERS: Headers = [
  { key: "x-xss-protection", value: "1; mode=block" },
  { key: "x-content-type-options", value: "nosniff" },
  { key: "referrer-policy", value: "same-origin" },
  { key: "x-frame-options", value: "DENY" },
]
export const MUST_REVALIDATE_HEADERS: Headers = [
  { key: "cache-control", value: "public, max-age=0, must-revalidate" },
  ...BASE_HEADERS,
]
const PERMANENT_CACHE_CONTROL: Headers = [
  { key: "cache-control", value: "public, max-age=31536000, immutable" },
]
export const PERMANENT_CACHING_HEADERS: Headers = [...PERMANENT_CACHE_CONTROL, ...BASE_HEADERS]

const segmentsOf = (p: string) => p.replace(/^\/+|\/+$/g, "").split("/")

/** `p` without the path prefix (whole segments: `/blog` is no prefix of `/blogs`) */
const withoutPrefix = (p: string, prefix: string) =>
  prefix && (p === prefix || p.startsWith(`${prefix}/`)) ? p.slice(prefix.length) || "/" : p

/** whether the segments of a path match those of a rule (`:param`, `*`), as the router matches */
function matches(rule: string[], path: string[]): boolean {
  for (let i = 0; i < rule.length; i++) {
    const segment = rule[i]!
    if (segment[0] === "*") return true
    if (path[i] === undefined) return false
    if (segment[0] === ":" && segment.length > 1 ? path[i] === "" : segment !== path[i])
      return false
  }
  return path.length === rule.length
}

/** later headers replace earlier ones of the same name (names are case-insensitive) */
function merge(lists: Headers[]): Headers {
  const byName = new Map<string, Headers[number]>()
  for (const list of lists)
    for (const { key, value } of list) byName.set(key.toLowerCase(), { key, value })
  return [...byName.values()]
}

const without = (headers: Headers, defaults: Headers) => {
  const values = new Map(defaults.map((h) => [h.key.toLowerCase(), h.value]))
  return headers.filter((h) => values.get(h.key.toLowerCase()) !== h.value)
}

/**
 * The headers of routes: the defaults of the route, then those of the `headers` rules in
 * gatsby-config that match its path, the most specific rule last.
 *
 * `defaults` are the headers for whole sections of the site: everything, and `static/`. Gatsby
 * leaves the rules for `/*` out of them, and lists their headers again for every file (hundreds of
 * thousands on a large site). Here they are part of them, so `custom` (what a route needs beyond
 * the defaults) stays empty for most routes.
 *
 * The results are shared between routes: a site has few different combinations of headers.
 */
export function createHeaderResolver(rules: HeaderRule[], pathPrefix: string) {
  const patterns: Array<{ source: string; segments: string[]; score: number; headers: Headers }> =
    []
  const exact = new Map<string, Headers>()
  for (const rule of rules) {
    const source = withoutPrefix(rule.source, pathPrefix)
    const segments = segmentsOf(source)
    if (/[:*]/.test(source))
      patterns.push({ source, segments, score: rankRoute(source), headers: rule.headers })
    else exact.set(segments.join("/"), rule.headers)
  }
  patterns.sort((a, b) => a.score - b.score || (a.source < b.source ? -1 : 1))
  // the rules in the order in which they apply: the later ones win
  const sorted: HeaderRule[] = [
    ...patterns.map(({ source, headers }) => ({ source, headers })),
    ...[...exact].map(([name, headers]) => ({ source: `/${name}`, headers })),
  ].map(({ source, headers }) => ({ source: `${pathPrefix}${source}`, headers }))

  const headersOf = (source: string) =>
    patterns.filter((p) => p.source === source).map((p) => p.headers)
  const forAll = merge([MUST_REVALIDATE_HEADERS, ...headersOf("/*")])
  const forStatic = merge([
    forAll,
    PERMANENT_CACHE_CONTROL,
    ...headersOf("/*"),
    ...headersOf("/static/*"),
  ])
  const defaults: HeaderRoute[] = [
    { path: `${pathPrefix}/*`, headers: forAll },
    // (`/*` applies to these files, too: only what differs)
    { path: `${pathPrefix}/static/*`, headers: without(forStatic, forAll) },
  ].filter((route) => route.headers.length)

  const results = new Map<Headers, Map<string, { headers: Headers; custom: Headers }>>()
  return {
    defaults,
    rules: sorted,
    /** `path` with the path prefix, `own`: the defaults of the route */
    resolve(path: string, own: Headers): { headers: Headers; custom: Headers } {
      const sitePath = withoutPrefix(path, pathPrefix)
      const isStatic = sitePath.startsWith("/static/")
      let key = isStatic ? "static" : ""
      const lists = [own]
      if (rules.length) {
        const segments = segmentsOf(sitePath)
        patterns.forEach((pattern, i) => {
          if (!matches(pattern.segments, segments)) return
          key += `,${i}`
          lists.push(pattern.headers)
        })
        const name = segments.join("/")
        const headers = exact.get(name)
        if (headers) {
          key += `,/${name}`
          lists.push(headers)
        }
      }
      let byKey = results.get(own)
      if (!byKey) results.set(own, (byKey = new Map()))
      let result = byKey.get(key)
      if (!result) {
        const headers = lists.length > 1 ? merge(lists) : own
        result = { headers, custom: without(headers, isStatic ? forStatic : forAll) }
        byKey.set(key, result)
      }
      return result
    },
  }
}
