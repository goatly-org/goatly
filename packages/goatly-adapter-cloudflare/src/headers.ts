import type { HeaderRoutes } from "gatsby"
import {
  encodePath,
  isPattern,
  patternToRegExp,
  type StaticRoute,
  toPattern,
  urlsOf,
} from "./paths"

type Headers = HeaderRoutes[number]["headers"]
type HeaderValues = Map<string, string>

/** https://developers.cloudflare.com/workers/static-assets/headers/ */
export const MAX_HEADER_RULES = 100

/** what Cloudflare sends by itself */
const CLOUDFLARE_CACHE_CONTROL = "public, max-age=0, must-revalidate"

export interface HeadersInput {
  headerRoutes: HeaderRoutes
  /** the rules of gatsby-config, the least specific first */
  headerRules: Array<{ source: string; headers: Headers }>
  staticRoutes: StaticRoute[]
  prefix: string
  dropSlash: boolean
  /** names of headers (lowercase) that the site's own `_headers` file sets */
  ownNames: Set<string>
}

/** Cloudflare's order of the rules: by the bytes of their paths */
const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b))

/**
 * The rules of `_headers`, by path.
 *
 * Cloudflare applies all rules that match a path, sorted by the bytes of their paths, and joins
 * the values of a header that several of them set. So each rule first removes the headers it sets.
 * The rules of gatsby-config stay as they are, as far as this gives each file the headers goatly
 * resolved for it. The files that need others (the bundles, with a hash in their name) get rules of
 * their own, for a whole directory where possible: Cloudflare takes 100 rules.
 */
export function createHeaderRules(input: HeadersInput): Map<string, HeaderValues> {
  const { prefix, dropSlash, ownNames } = input
  const valuesOf = (headers: Headers): HeaderValues => {
    const values: HeaderValues = new Map()
    for (const { key, value } of headers)
      if (!ownNames.has(key.toLowerCase())) values.set(key.toLowerCase(), value)
    return values
  }

  // (a file has one URL that answers with it: the others redirect there)
  const files = new Map<string, HeaderValues>()
  const shared = new Map<Headers, HeaderValues>()
  for (const route of input.staticRoutes) {
    const url = urlsOf(route.filePath, prefix, dropSlash)[0]!
    if (isPattern(url)) continue
    let values = shared.get(route.headers)
    if (!values) shared.set(route.headers, (values = valuesOf(route.headers)))
    files.set(url, values)
  }

  const rules = new Map<string, HeaderValues>()
  const add = (path: string, values: HeaderValues) => {
    if (values.size) rules.set(path, new Map([...(rules.get(path) ?? []), ...values]))
  }
  // the defaults, with the rules of gatsby-config for the same paths
  const sections = [`${prefix}/*`, `${prefix}/static/*`]
  for (const path of sections) {
    const section = input.headerRoutes.find((route) => route.path === path)
    const values = valuesOf(section?.headers ?? [])
    if (path === sections[0] && values.get("cache-control") === CLOUDFLARE_CACHE_CONTROL)
      values.delete("cache-control")
    add(encodePath(path), values)
  }
  for (const { source, headers } of input.headerRules) {
    if (sections.includes(source)) continue
    const pattern = toPattern(source)
    // goatly's rules match with and without a trailing slash, Cloudflare's only as written
    const bare = pattern.replace(/\/$/, "")
    const forms = pattern.endsWith("*") || !bare ? [pattern] : [bare, `${bare}/`]
    const used = forms.filter((form) => {
      if (!isPattern(form)) return files.has(form)
      const regExp = patternToRegExp(form)
      for (const url of files.keys()) if (regExp.test(url)) return true
      return false
    })
    for (const form of used.length ? used : [pattern]) add(form, valuesOf(headers))
  }

  let result = completeRules(rules, files, prefix)
  while (typeof result === "string") {
    rules.delete(result)
    result = completeRules(rules, files, prefix)
  }
  return new Map([...result].sort(([a], [b]) => byBytes(a, b)))
}

/**
 * The rules, with those for the files that they don't give the right headers. Or a rule that has to
 * go, as Cloudflare applies it after the one that a file needs: `/:lang/*` after `/404/`.
 */
function completeRules(
  rules: Map<string, HeaderValues>,
  files: Map<string, HeaderValues>,
  prefix: string,
): Map<string, HeaderValues> | string {
  const matchers = [...rules]
    .sort(([a], [b]) => byBytes(a, b))
    .map(([path, values]) => ({ path, regExp: patternToRegExp(path), values }))
  const matching = (url: string) => matchers.filter(({ regExp }) => regExp.test(url))

  // what the rules leave out, by file (most files share their headers and rules)
  const missing = new Map<string, string>()
  const results = new Map<HeaderValues, Map<string, string>>()
  for (const [url, wanted] of files) {
    const matched = matching(url)
    let byRules = results.get(wanted)
    if (!byRules) results.set(wanted, (byRules = new Map()))
    const key = matched.map(({ path }) => path).join(" ")
    let rest = byRules.get(key)
    if (rest === undefined) {
      const sent = new Map([["cache-control", CLOUDFLARE_CACHE_CONTROL]])
      for (const { values } of matched) for (const [name, value] of values) sent.set(name, value)
      const values = [...wanted].filter(([name, value]) => sent.get(name) !== value)
      byRules.set(key, (rest = values.length ? JSON.stringify(values) : ""))
    }
    missing.set(url, rest)
  }

  const groups = groupByDirectory(missing, prefix)
  const complete = new Map(rules)
  for (const [url, rest] of missing) {
    if (!rest) continue
    const values: HeaderValues = new Map(JSON.parse(rest))
    const overriddenBy = (path: string) =>
      matching(url).find(
        (rule) =>
          byBytes(rule.path, path) > 0 && [...values.keys()].some((n) => rule.values.has(n)),
      )
    const group = patternsOf(url, prefix).find((p) => (groups.get(p)?.count ?? 0) > 1)
    const path = group && !overriddenBy(group) ? group : url
    const later = overriddenBy(path)
    if (later) return later.path
    complete.set(path, new Map([...(complete.get(path) ?? []), ...values]))
  }
  return complete
}

/** the patterns that may cover a file, the widest first: `/assets/*`, then `/assets/*.js` (never the whole site) */
function patternsOf(url: string, prefix: string): string[] {
  const directories: string[] = []
  for (let i = url.indexOf("/", prefix.length + 1); i !== -1; i = url.indexOf("/", i + 1))
    directories.push(url.slice(0, i + 1))
  const extension = /\.\w+$/.exec(url)?.[0]
  return [
    ...directories.map((dir) => `${dir}*`),
    ...(extension ? directories.map((dir) => `${dir}*${extension}`) : []),
  ]
}

/** the patterns whose files all need the same headers, `null` for the others */
function groupByDirectory(
  missing: Map<string, string>,
  prefix: string,
): Map<string, { values: string; count: number } | null> {
  const groups = new Map<string, { values: string; count: number } | null>()
  // (only the patterns of files that need headers: most files need none)
  for (const [url, values] of missing)
    if (values)
      for (const pattern of patternsOf(url, prefix)) groups.set(pattern, { values, count: 0 })
  if (!groups.size) return groups
  for (const [url, values] of missing)
    for (const pattern of patternsOf(url, prefix)) {
      const group = groups.get(pattern)
      if (!group) continue
      if (group.values === values) group.count++
      else groups.set(pattern, null)
    }
  return groups
}

/** the lines of a rule below its path */
export const formatHeaders = (path: string, values: HeaderValues): string[] => [
  // (nothing comes before the rule for all paths)
  ...(path === "/*" ? [] : [...values.keys()].map((name) => `  ! ${name}`)),
  ...[...values].map(([name, value]) => `  ${name}: ${value}`),
]
