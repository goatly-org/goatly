import { store } from "./redux"
import { reporter } from "./reporter"
import type { NotFoundScope, Page } from "./types"
import { generateHtmlPath, slash } from "./utils/paths"
import { isNotFoundPageIn, type NotFoundEntry } from "../runtime/not-found"

/** 404 pages of site sections (gatsby-config `notFoundPages`), resolved against the pages. */

export const PROD_404_PLUGIN = "prod-404-500"

/** the page prod-404-500 builds for a section: `/de` → `/de/404.html` (static hosts look for it) */
export const notFoundHtmlPath = (prefix: string) => `${prefix}/404.html`

const toggleSlash = (p: string) => (p.endsWith("/") ? p.slice(0, -1) : `${p}/`)

const scopesOf = (state = store.getState()): readonly NotFoundScope[] =>
  state.config?.notFoundPages ?? []

/**
 * The paths that name `page`: itself, without/with trailing slash and, for a page prod-404-500
 * mirrors (`/404.html`, `/500.html`, `<section>/404.html`), the pages it mirrors.
 */
export function pageAliases(
  page: string,
  scopes: readonly NotFoundScope[],
  seen = new Set<string>(),
): string[] {
  if (seen.has(page)) return []
  seen.add(page)
  const out = [page, toggleSlash(page)]
  const root = /^\/(404|500)\.html$/.exec(page)
  if (root) out.push(`/${root[1]}/`, `/${root[1]}`)
  for (const s of scopes)
    if (notFoundHtmlPath(s.prefix) === page) out.push(...pageAliases(s.page, scopes, seen))
  return [...new Set(out)]
}

/**
 * The pages a prod-404-500 mirror (`/404.html`, `/500.html`, `<section>/404.html`) is a copy of –
 * it stays in develop while one of them does. [] for other pages.
 */
export function notFoundMirrorSources(
  mirror: string,
  scopes: readonly NotFoundScope[] = scopesOf(),
): string[] {
  const root = /^\/(404|500)\.html$/.exec(mirror)
  if (root) return [`/${root[1]}/`, `/${root[1]}`]
  const scope = scopes.find((s) => notFoundHtmlPath(s.prefix) === mirror)
  if (!scope) return []
  return pageAliases(scope.page, scopes).filter((p) => p !== mirror)
}

/** the `<section>/404.html` pages prod-404-500 creates as copies of the page `pagePath` */
export function scopedMirrorTargets(pagePath: string, scopes: readonly NotFoundScope[]): string[] {
  return scopes
    .filter((s) => pageAliases(s.page, scopes).includes(pagePath))
    .map((s) => notFoundHtmlPath(s.prefix))
    .filter((target) => target !== pagePath)
}

export interface ResolvedNotFoundPage extends NotFoundEntry {
  /** the page's HTML file, relative to public/ */
  file: string
}

function prod404PluginId(state = store.getState()): string | undefined {
  return state.flattenedPlugins.find((p) => p.name === PROD_404_PLUGIN)?.id
}

/**
 * The 404 page of each section that has one (longest prefix first): its `<section>/404.html` page,
 * or else the configured page. Sections without either are `problems`.
 */
export function resolveNotFoundPages(state = store.getState()): {
  entries: ResolvedNotFoundPage[]
  problems: string[]
  notes: string[]
} {
  const scopes = scopesOf(state)
  const entries: ResolvedNotFoundPage[] = []
  const problems: string[] = []
  const notes: string[] = []
  if (!scopes.length) return { entries, problems, notes }
  const { pages } = state
  const own = prod404PluginId(state)
  for (const scope of scopes) {
    const htmlPath = notFoundHtmlPath(scope.prefix)
    const mirror = pages.get(htmlPath)
    let source: Page | undefined
    for (const alias of pageAliases(scope.page, scopes)) {
      source = alias !== htmlPath ? pages.get(alias) : undefined
      if (source) break
    }
    const page = mirror ?? source
    if (!page) {
      const found = [...pages.keys()].filter((p) => /(^|\/)404(\/|\.html)?$/.test(p)).sort()
      problems.push(
        `notFoundPages: the section "${scope.prefix}" uses the 404 page "${scope.page}", but no page has that path. Create src/pages${scope.page.replace(/\/$/, "")}.js (or createPage({ path: "${scope.page}" })) or fix the path.${found.length ? ` 404 pages found: ${found.map((p) => `"${p}"`).join(", ")}` : ""}`,
      )
      continue
    }
    if (scope.explicit && mirror && source && mirror.pluginCreatorId !== own)
      notes.push(
        `notFoundPages: the section "${scope.prefix}" is set to "${scope.page}", but the page "${htmlPath}" already exists (made by another plugin or the site) and is what static hosts serve for "${scope.prefix}/…"; little-gatsby uses "${htmlPath}" too. Remove that page or set the section to it.`,
      )
    for (const p of new Set([page, source])) {
      if (p?.matchPath)
        notes.push(
          `notFoundPages: the matchPath "${p.matchPath}" of the 404 page "${p.path}" is not used as a client-only route: unknown URLs under "${scope.prefix}" get the 404 page "${page.path}" with status 404`,
        )
    }
    entries.push({
      prefix: scope.prefix,
      path: page.path,
      ...(source && source.path !== page.path ? { source: source.path } : {}),
      file: slash(generateHtmlPath("", page.path)),
    })
  }
  return { entries, problems, notes }
}

/** what the browser runtime gets (virtual:little-gatsby/not-found-pages) */
export function runtimeNotFoundPages(state = store.getState()): NotFoundEntry[] {
  return resolveNotFoundPages(state).entries.map(({ file: _file, ...entry }) => entry)
}

/** `.cache/not-found-pages.json`, read by `serve` (and hosting plugins) */
export function notFoundPagesManifest(state = store.getState()) {
  return { version: 1, pages: resolveNotFoundPages(state).entries }
}

/** pages of sections' 404 pages: no client-only routes, even with a matchPath (i18n plugins set one) */
export function notFoundPagePaths(state = store.getState()): Set<string> {
  const paths = new Set<string>()
  for (const e of resolveNotFoundPages(state).entries) {
    paths.add(e.path)
    if (e.source) paths.add(e.source)
  }
  return paths
}

/** whether the page is a 404 page: "/404.html" or a section's */
export function isNotFoundPage(pagePath: string, state = store.getState()): boolean {
  return isNotFoundPageIn(runtimeNotFoundPages(state), pagePath)
}

/** problems with the sections' 404 pages (fails `build`), warnings and hints – after createPages */
export function reportNotFoundPages(state = store.getState()) {
  const scopes = scopesOf(state)
  if (!scopes.length) {
    const sections = new Set<string>()
    for (const p of state.pages.keys()) {
      const m = /^((?:\/[^/]+)+)\/404(?:\/|\.html)?$/.exec(p)
      if (m) sections.add(m[1]!)
    }
    if (sections.size) {
      const list = [...sections].sort().slice(0, 10)
      reporter.info(
        `There are 404 pages in ${list.join(", ")}. Like Gatsby, little-gatsby shows unknown URLs the 404 page /404.html; to show those under ${list.length > 1 ? "these sections" : "this section"} their own 404 page, add notFoundPages: ${JSON.stringify(list)} to gatsby-config (README: "Multiple 404 pages").`,
      )
    }
    return
  }
  const { problems, notes } = resolveNotFoundPages(state)
  for (const note of notes) reporter.warn(note)
  if (!state.pages.has("/404.html") && !state.pages.has("/404/") && !state.pages.has("/404"))
    reporter.warn(
      `notFoundPages: there is no 404 page for the rest of the site (src/pages/404.js). Unknown URLs outside ${scopes.map((s) => `"${s.prefix}"`).join(", ")} get the server's default 404, and hosts that only use /404.html (GitHub Pages, S3, Firebase) show none of the 404 pages.`,
    )
  if (problems.length) reporter.panicOnBuild(problems.join("\n"))
}
