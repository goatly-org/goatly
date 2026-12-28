import type { RoutesManifest } from "gatsby"
import { isPattern, patternToRegExp, type StaticRoute, toPattern, urlsOf } from "./paths"

type RedirectRoute = Extract<RoutesManifest[number], { type: "redirect" }>

/** https://developers.cloudflare.com/workers/static-assets/redirects/ */
const MAX_STATIC_REDIRECTS = 2000
const MAX_DYNAMIC_REDIRECTS = 100

const STATUS_CODES = new Set([200, 301, 302, 303, 307, 308])

/** directories without pages: an unknown URL in them is a missing file, not a client-only route */
const FILE_DIRECTORIES = ["assets", "page-data", "static"]

interface Rule {
  from: string
  to: string
  status: number
}

interface WantedRule extends Rule {
  /** also where a file exists */
  force: boolean
  /** for warnings */
  label: string
}

export interface RedirectsInput {
  /** the most specific path first */
  routes: RoutesManifest
  prefix: string
  dropSlash: boolean
  /** the paths of the site's own `_redirects` file */
  ownPaths: string[]
}

export interface RedirectsResult {
  /** rules without wildcards and parameters: Cloudflare wants them first */
  static: Rule[]
  dynamic: Rule[]
  warnings: string[]
}

/** the reason why Cloudflare can't do a redirect */
function unsupported({ path, toPath, status, conditions, query }: RedirectRoute) {
  if (conditions && Object.keys(conditions).length) return "conditions"
  if (path.includes("?") || (query && Object.keys(query).length)) return "query parameters"
  if (path.startsWith("http://")) return "http:// URLs in fromPath"
  if (!STATUS_CODES.has(status)) return `status ${status}`
  if (status === 200 && !toPath.startsWith("/")) return "rewrites to other hosts"
  return undefined
}

/** with and without the trailing slash (Cloudflare compares paths as written), and `/a` for `/a/*` */
function formsOf(from: string): string[] {
  if (from === "/*") return [from]
  if (from.endsWith("/*")) return [from, from.slice(0, -2)]
  const bare = from.replace(/\/$/, "")
  // (`/`, or a file)
  if (!bare || from.endsWith("*") || /\.\w+$/.test(bare)) return [from]
  return from === bare ? [bare, `${bare}/`] : [from, bare]
}

/** whether a page is served for other URLs than its own (`matchPath`) */
function isClientOnly({ path, filePath }: StaticRoute, prefix: string): boolean {
  if (!filePath.endsWith(".html")) return false
  const page = filePath.replace(/^public/, "").replace(/(?:index)?\.html$/, "")
  // Cloudflare answers unknown URLs with the nearest 404.html by itself, and with status 404
  if (/\/404\/?$/.test(page)) return false
  return trim(path.slice(prefix.length).replace(/\.html\/?$/, "")) !== trim(page)
}

/** the rules the site asks for, and the paths of redirects that Cloudflare can't do, by reason */
function collectRules({ routes, prefix, dropSlash }: RedirectsInput) {
  const wanted: WantedRule[] = []
  const skipped = new Map<string, string[]>()
  for (const route of routes) {
    if (route.type === "redirect") {
      const reason = unsupported(route)
      if (reason) skipped.set(reason, [...(skipped.get(reason) ?? []), route.path])
      else
        wanted.push({
          from: toSource(route.path),
          to: encodeTarget(route.toPath).replaceAll("*", ":splat"),
          status: route.status,
          force: route.force === true,
          label: `redirect from ${route.path}`,
        })
    } else if (route.type === "static" && isClientOnly(route, prefix))
      wanted.push({
        from: toPattern(route.path),
        to: urlsOf(route.filePath, prefix, dropSlash)[0]!,
        status: 200,
        force: false,
        label: `client-only route ${route.path.replace(/\*\/$/, "*")}`,
      })
  }
  return { wanted, skipped }
}

/** the URLs of all files */
function urlsOfFiles({ routes, prefix, dropSlash }: RedirectsInput): Set<string> {
  const files = new Set<string>()
  for (const route of routes)
    if (route.type === "static")
      for (const url of urlsOf(route.filePath, prefix, dropSlash))
        if (!isPattern(url)) files.add(url)
  return files
}

/**
 * The rules of `_redirects`: the redirects of the site, and rewrites for client-only routes.
 *
 * Cloudflare follows a rule also where a file exists, while Gatsby's redirects (without `force`)
 * and client-only routes only apply when there is none. So a rule for `/app/*` needs one for each
 * file below `/app/` that rewrites it to itself. Rules that need more of them than Cloudflare
 * takes are left out, with a warning.
 */
export function createRedirects(input: RedirectsInput): RedirectsResult {
  const { prefix } = input
  const { wanted, skipped } = collectRules(input)
  const warnings = [...skipped].map(
    ([reason, paths]) => `Cloudflare's redirects don't support ${reason}: ${list(paths)}`,
  )
  const result: RedirectsResult = { static: [], dynamic: [], warnings }
  if (!wanted.length) return result

  const files = urlsOfFiles(input)
  const taken = new Set(input.ownPaths)
  const free = {
    static: MAX_STATIC_REDIRECTS - input.ownPaths.filter((p) => !isPattern(p)).length,
    dynamic: MAX_DYNAMIC_REDIRECTS - input.ownPaths.filter(isPattern).length,
  }
  /** adds a rule with those that keep the files it matches, or none of them if they don't fit */
  const add = (rule: Rule, force: boolean): boolean => {
    const { from, to, status } = rule
    if (taken.has(from) || from === to || (!force && files.has(from))) return true
    const rules: Rule[] = [{ from, to, status }]
    if (!force && isPattern(from)) {
      const regExp = patternToRegExp(from)
      const directories = FILE_DIRECTORIES.map((name) => `${prefix}/${name}/`).filter((dir) =>
        regExp.test(dir),
      )
      for (const dir of directories)
        if (!taken.has(`${dir}*`))
          rules.unshift({ from: `${dir}*`, to: `${dir}:splat`, status: 200 })
      for (const url of files)
        if (regExp.test(url) && !taken.has(url) && !directories.some((dir) => url.startsWith(dir)))
          rules.push({ from: url, to: url, status: 200 })
    }
    const dynamicRules = rules.filter((r) => isPattern(r.from))
    const staticRules = rules.filter((r) => !isPattern(r.from))
    if (staticRules.length > free.static || dynamicRules.length > free.dynamic) return false
    free.static -= staticRules.length
    free.dynamic -= dynamicRules.length
    result.static.push(...staticRules)
    result.dynamic.push(...dynamicRules)
    for (const r of rules) taken.add(r.from)
    return true
  }

  const dropped: string[] = []
  const others: WantedRule[] = []
  for (const rule of wanted) {
    const [from, ...forms] = formsOf(rule.from)
    if (!add({ ...rule, from: from! }, rule.force)) {
      dropped.push(rule.label)
      continue
    }
    for (const form of forms) {
      // (`/a` for `/a/*`: nothing for the wildcard)
      const to = rule.from.endsWith("*") ? rule.to.replace(":splat", "") : rule.to
      const other = { ...rule, from: form, to }
      // (the order matters for patterns only)
      if (!isPattern(form) || !add(other, rule.force)) others.push(other)
    }
  }
  // the other form of a path is only for convenience: after all rules the site asked for
  const incomplete = others.filter((rule) => !add(rule, rule.force))
  if (dropped.length)
    warnings.push(
      `Left out ${dropped.length} rules, as Cloudflare takes ${MAX_STATIC_REDIRECTS} redirects and ${MAX_DYNAMIC_REDIRECTS} with wildcards or parameters, and each file that a pattern matches needs one, too: ${list(dropped)}`,
    )
  if (incomplete.length)
    warnings.push(
      `${incomplete.length} redirects only work with the trailing slash as written, as Cloudflare takes no more rules.`,
    )
  return result
}

const trim = (p: string) => p.split("/").filter(Boolean).join("/")

const list = (items: string[]) =>
  items.slice(0, 5).join(", ") + (items.length > 5 ? `, and ${items.length - 5} more` : "")

/** the path of a redirect, or its URL: `https://host/path` */
function toSource(from: string): string {
  if (from.startsWith("/")) return toPattern(from)
  const slash = from.indexOf("/", "https://".length)
  return slash === -1 ? `${from}/` : from.slice(0, slash) + toPattern(from.slice(slash))
}

/** the target of a rule, percent-encoded: spaces would end it */
function encodeTarget(to: string): string {
  if (!to.startsWith("/")) return to.replace(/\s/g, encodeURIComponent)
  const url = new URL(`https://site${to}`)
  return url.pathname + url.search + url.hash
}

export const formatRedirect = ({ from, to, status }: Rule) => `${from} ${to} ${status}`
