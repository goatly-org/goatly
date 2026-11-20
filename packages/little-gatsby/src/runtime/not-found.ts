/**
 * 404 pages of site sections (gatsby-config `notFoundPages`): which 404 page an unknown URL gets.
 * Pure (no virtual modules, no globals), so develop, serve, SSR and the browser share it.
 */

export interface NotFoundEntry {
  /** the section: site path without pathPrefix or trailing slash, e.g. "/de" (never "/") */
  prefix: string
  /** the page unknown URLs of the section get, normally `${prefix}/404.html` */
  path: string
  /** the configured page when it differs from `path` (e.g. "/de/404/"); it is this 404 page too */
  source?: string
}

/** the 404 page of every other URL (Gatsby's) */
export const ROOT_NOT_FOUND_PAGE = "/404.html"

export function decodePathname(pathname: string): string {
  try {
    return decodeURIComponent(pathname)
  } catch {
    return pathname
  }
}

/** pathname to match: without query, hash and base path (pathPrefix), decoded once */
export function notFoundLookupPath(raw: string, basePath = ""): string {
  let pathname = raw.split("?")[0]!.split("#")[0]!
  if (basePath) {
    if (pathname === basePath) pathname = "/"
    else if (pathname.startsWith(`${basePath}/`)) pathname = pathname.slice(basePath.length)
  }
  return decodePathname(pathname)
}

const trimSlash = (p: string) => (p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p)

/** the same page path, apart from a trailing slash */
export function samePagePath(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && trimSlash(a) === trimSlash(b)
}

/** whether `pathname` is in the section `prefix`: whole segments, case-sensitive */
export function inNotFoundSection(prefix: string, pathname: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`)
}

/** longest prefix first, then alphabetical */
export function compareNotFoundEntries(a: { prefix: string }, b: { prefix: string }): number {
  return (
    b.prefix.length - a.prefix.length || (a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0)
  )
}

/** the sections containing `pathname`, most specific first (`entries` sorted by compareNotFoundEntries) */
export function matchNotFoundEntries<T extends NotFoundEntry>(
  entries: readonly T[],
  pathname: string,
): T[] {
  return entries.filter((e) => inNotFoundSection(e.prefix, pathname))
}

/** the 404 pages to try for `pathname`, most specific first, ending with "/404.html" */
export function notFoundCandidates(entries: readonly NotFoundEntry[], pathname: string): string[] {
  const paths = matchNotFoundEntries(entries, pathname).map((e) => e.path)
  return [...new Set([...paths, ROOT_NOT_FOUND_PAGE])]
}

const isEntryPage = (e: NotFoundEntry, pagePath: string) =>
  samePagePath(e.path, pagePath) || samePagePath(e.source, pagePath)

/** whether `pagePath` is a 404 page: "/404.html" or the page of a section */
export function isNotFoundPageIn(entries: readonly NotFoundEntry[], pagePath: string): boolean {
  return pagePath === ROOT_NOT_FOUND_PAGE || entries.some((e) => isEntryPage(e, pagePath))
}

/** whether `pagePath` is the 404 page unknown URLs like `pathname` get */
export function isNotFoundPageFor(
  entries: readonly NotFoundEntry[],
  pagePath: string,
  pathname: string,
): boolean {
  const entry = matchNotFoundEntries(entries, pathname)[0]
  return entry ? isEntryPage(entry, pagePath) : pagePath === ROOT_NOT_FOUND_PAGE
}

/**
 * whether `urlPath` names the 404 page `pagePath` itself (a visit of the page, not an unknown URL):
 * its path, "…/404/" of "…/404.html" (Gatsby's /404/ ↔ /404.html), a section's configured page
 */
export function isNotFoundPageUrl(
  entries: readonly NotFoundEntry[],
  pagePath: string,
  urlPath: string,
): boolean {
  if (samePagePath(pagePath, urlPath)) return true
  if (pagePath.endsWith("/404.html") && samePagePath(pagePath.slice(0, -".html".length), urlPath))
    return true
  return entries.some(
    (e) =>
      (samePagePath(e.path, pagePath) && samePagePath(e.source, urlPath)) ||
      (samePagePath(e.source, pagePath) && samePagePath(e.path, urlPath)),
  )
}
