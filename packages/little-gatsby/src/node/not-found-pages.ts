import { store } from "./redux"
import { reporter } from "./reporter"
import type { NotFoundScope, Page } from "./types"
import { generateHtmlPath, slash } from "./utils/paths"
import {
  inNotFoundSection,
  isNotFoundPageIn,
  ROOT_NOT_FOUND_PAGE,
  samePagePath,
  type NotFoundEntry,
} from "../runtime/not-found"

/** 404 pages of site sections (gatsby-config `notFoundPages`), resolved against the pages. */

export const PROD_404_PLUGIN = "prod-404-500"

/** the page prod-404-500 builds for a section: `/de` → `/de/404.html` (static hosts look for it) */
export const notFoundHtmlPath = (prefix: string) => `${prefix}/404.html`

const toggleSlash = (p: string) => (p.endsWith("/") ? p.slice(0, -1) : `${p}/`)

const scopesOf = (state = store.getState()): readonly NotFoundScope[] =>
  state.config?.notFoundPages ?? []

/**
 * The paths that name `page`: itself, without/with trailing slash, for `…/404.html` the page
 * `…/404/` (Gatsby's /404/ ↔ /404.html, also for sections: i18n plugins create both) and, for a
 * page prod-404-500 mirrors (`/404.html`, `/500.html`, `<section>/404.html`), the pages it mirrors.
 */
export function pageAliases(
  page: string,
  scopes: readonly NotFoundScope[],
  seen = new Set<string>(),
): string[] {
  if (seen.has(page)) return []
  seen.add(page)
  const out = [page, toggleSlash(page)]
  const html = /^((?:\/[^/]+)*\/404|\/500)\.html$/.exec(page)
  if (html) out.push(`${html[1]}/`, html[1]!)
  for (const s of scopes)
    if (notFoundHtmlPath(s.prefix) === page) out.push(...pageAliases(s.page, scopes, seen))
  return [...new Set(out)]
}

// per normalized `notFoundPages` (the config's array): onCreatePage asks for every page
const memo = new WeakMap<
  readonly NotFoundScope[],
  { aliases: Map<string, string[]>; targets?: Map<string, string[]> }
>()

function memoOf(scopes: readonly NotFoundScope[]) {
  let m = memo.get(scopes)
  if (!m) memo.set(scopes, (m = { aliases: new Map() }))
  return m
}

function scopeAliases(page: string, scopes: readonly NotFoundScope[]): string[] {
  const { aliases } = memoOf(scopes)
  let out = aliases.get(page)
  if (!out) aliases.set(page, (out = pageAliases(page, scopes)))
  return out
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
  return scopeAliases(scope.page, scopes).filter((p) => p !== mirror)
}

/** the `<section>/404.html` pages prod-404-500 creates as copies of the page `pagePath` */
export function scopedMirrorTargets(pagePath: string, scopes: readonly NotFoundScope[]): string[] {
  const m = memoOf(scopes)
  if (!m.targets) {
    const targets = new Map<string, string[]>()
    for (const s of scopes) {
      const target = notFoundHtmlPath(s.prefix)
      for (const alias of scopeAliases(s.page, scopes)) {
        if (alias === target) continue
        const list = targets.get(alias)
        if (list) list.push(target)
        else targets.set(alias, [target])
      }
    }
    m.targets = targets
  }
  return m.targets.get(pagePath) ?? []
}

export interface ResolvedNotFoundPage extends NotFoundEntry {
  /** the page's HTML file, relative to public/ */
  file: string
}

export function prod404PluginId(state = store.getState()): string | undefined {
  return state.flattenedPlugins.find((p) => p.name === PROD_404_PLUGIN)?.id
}

interface Resolved {
  scope: NotFoundScope
  htmlPath: string
  /** the `<section>/404.html` page */
  mirror?: Page
  /** the configured page (or one of its aliases) */
  source?: Page
}

function resolve(state: ReturnType<typeof store.getState>): Resolved[] {
  const { pages } = state
  const scopes = scopesOf(state)
  return scopes.map((scope) => {
    const htmlPath = notFoundHtmlPath(scope.prefix)
    let source: Page | undefined
    for (const alias of scopeAliases(scope.page, scopes)) {
      source = alias !== htmlPath ? pages.get(alias) : undefined
      if (source) break
    }
    return { scope, htmlPath, mirror: pages.get(htmlPath), source }
  })
}

function toEntry({ scope, mirror, source }: Resolved): ResolvedNotFoundPage | undefined {
  const page = mirror ?? source
  if (!page) return undefined
  return {
    prefix: scope.prefix,
    path: page.path,
    ...(source && source.path !== page.path ? { source: source.path } : {}),
    file: slash(generateHtmlPath("", page.path)),
  }
}

/**
 * The 404 page of each section that has one (longest prefix first): its `<section>/404.html` page,
 * or else the configured page. Cheap enough per request.
 */
export function resolveNotFoundEntries(state = store.getState()): ResolvedNotFoundPage[] {
  return resolve(state)
    .map(toEntry)
    .filter((e): e is ResolvedNotFoundPage => !!e)
}

/** the URLs a matchPath matches start with this (its static segments) */
const matchPathBase = (matchPath: string) => {
  const segments: string[] = []
  for (const s of matchPath.split("/").filter(Boolean)) {
    if (s.startsWith(":") || s.startsWith("*")) break
    segments.push(s)
  }
  return `/${segments.join("/")}`
}

/** resolveNotFoundEntries, with `problems` (a section without its 404 page) and `notes` (warnings) */
export function resolveNotFoundPages(state = store.getState()): {
  entries: ResolvedNotFoundPage[]
  problems: string[]
  notes: string[]
} {
  const entries: ResolvedNotFoundPage[] = []
  const problems: string[] = []
  const notes: string[] = []
  const resolved = resolve(state)
  if (!resolved.length) return { entries, problems, notes }
  const own = prod404PluginId(state)
  // the sections each page is the 404 page of
  const sectionsOf = new Map<Page, string[]>()
  for (const r of resolved) {
    const entry = toEntry(r)
    if (!entry) {
      const { scope } = r
      const found = [...state.pages.keys()].filter((p) => /(^|\/)404(\/|\.html)?$/.test(p)).sort()
      problems.push(
        `notFoundPages: the section "${scope.prefix}" uses the 404 page "${scope.page}", but no page has that path. Create src/pages${scope.page.replace(/\/$/, "")}.js (or createPage({ path: "${scope.page}" })) or fix the path.${found.length ? ` 404 pages found: ${found.map((p) => `"${p}"`).join(", ")}` : ""}`,
      )
      continue
    }
    entries.push(entry)
    const { scope, htmlPath, mirror, source } = r
    if (
      scope.explicit &&
      mirror &&
      source &&
      mirror.pluginCreatorId !== own &&
      !samePagePath(scope.page, htmlPath)
    )
      notes.push(
        `notFoundPages: the section "${scope.prefix}" is set to "${scope.page}", but the page "${htmlPath}" already exists (made by another plugin or the site) and is what static hosts serve for "${scope.prefix}/…"; little-gatsby uses "${htmlPath}" too. Remove that page or set the section to it.`,
      )
    for (const p of new Set([mirror ?? source!, source])) {
      if (p) sectionsOf.set(p, [...(sectionsOf.get(p) ?? []), scope.prefix])
    }
  }
  // a 404 page's matchPath is no client-only route: say so when it matches more than its sections
  // (i18n plugins give the 404 page of /de the catch-all "/de/*": nothing to say)
  for (const [page, sections] of sectionsOf) {
    if (!page.matchPath) continue
    const base = matchPathBase(page.matchPath)
    if (sections.some((prefix) => inNotFoundSection(prefix, base))) continue
    const list = sections.map((s) => `"${s}"`).join(", ")
    notes.push(
      `notFoundPages: "${page.path}" is the 404 page of ${list}, so its matchPath "${page.matchPath}" is no client-only route: unknown URLs it matches outside ${list} get the 404 page of their section or ${ROOT_NOT_FOUND_PAGE} (status 404) instead of "${page.path}". Add their section to notFoundPages to give them "${page.path}".`,
    )
  }
  return { entries, problems, notes }
}

/** what the browser runtime gets (virtual:little-gatsby/not-found-pages) */
export function runtimeNotFoundPages(state = store.getState()): NotFoundEntry[] {
  return resolveNotFoundEntries(state).map(({ file: _file, ...entry }) => entry)
}

/** `.cache/not-found-pages.json`, read by `serve` (and hosting plugins) */
export function notFoundPagesManifest(state = store.getState()) {
  return { version: 1, pages: resolveNotFoundEntries(state) }
}

/** pages of sections' 404 pages: no client-only routes, even with a matchPath (i18n plugins set one) */
export function notFoundPagePaths(state = store.getState()): Set<string> {
  const paths = new Set<string>()
  for (const e of resolveNotFoundEntries(state)) {
    paths.add(e.path)
    if (e.source) paths.add(e.source)
  }
  return paths
}

/** whether the page is a 404 page: "/404.html" or a section's */
export function isNotFoundPage(pagePath: string, state = store.getState()): boolean {
  return isNotFoundPageIn(runtimeNotFoundPages(state), pagePath)
}

/**
 * develop: whether an untouched page stays after createPages ran again – a copy prod-404-500 made
 * of a page that is still there (it doesn't create an existing copy again). Gatsby exempts
 * /404.html (and /500.html) whoever made them.
 */
export function isKeptNotFoundMirror(
  page: Page,
  kept: (path: string) => boolean,
  state = store.getState(),
): boolean {
  if (!/^\/(404|500)\.html$/.test(page.path) && page.pluginCreatorId !== prod404PluginId(state))
    return false
  return notFoundMirrorSources(page.path, scopesOf(state)).some(kept)
}

const componentFile = (p: Page) => (p.componentPath || p.component || "").split("?")[0]!

/** the sections with a page that looks like their own 404 page (for the hint without the option) */
function sectionsWithNotFoundPages(state: ReturnType<typeof store.getState>): string[] {
  const { pages } = state
  const rootComponents = new Set(
    ["/404/", "/404", ROOT_NOT_FOUND_PAGE]
      .map((p) => pages.get(p))
      .map((p) => p && componentFile(p)),
  )
  rootComponents.delete(undefined)
  const sections = new Set<string>()
  for (const page of pages.values()) {
    const m = /^((?:\/[^/]+)+)\/404(?:\/|\.html)?$/.exec(page.path)
    if (!m) continue
    const section = m[1]!
    const file = componentFile(page)
    // a copy of /404/ (i18n plugins), a 404 page file (src/pages/de/404.js) or the catch-all of
    // the section (matchPath "/de/*") – not page 404 of a list or a post with the slug 404
    if (
      rootComponents.has(file) ||
      /(^|[\\/])404(\.[^\\/.]+|[\\/]index\.[^\\/.]+)$/.test(file) ||
      (page.matchPath &&
        /(^|\/)\*[^/]*$/.test(page.matchPath) &&
        inNotFoundSection(section, matchPathBase(page.matchPath)))
    )
      sections.add(section)
  }
  return [...sections].sort()
}

/** problems with the sections' 404 pages (fails `build`), warnings and hints – after createPages */
export function reportNotFoundPages(state = store.getState()) {
  const scopes = scopesOf(state)
  if (state.config?.notFoundPages === undefined) {
    const sections = sectionsWithNotFoundPages(state)
    if (sections.length)
      reporter.info(
        `There are 404 pages of site sections (${sections.join(", ")}), but unknown URLs in them get /404.html (or a page with a catch-all matchPath like "${sections[0]}/*", with status 200), as in Gatsby. To give them their section's 404 page with status 404, add notFoundPages: ${JSON.stringify(sections)} to gatsby-config (README: "Multiple 404 pages"); notFoundPages: [] turns this hint off.`,
      )
    return
  }
  if (!scopes.length) return
  const { problems, notes } = resolveNotFoundPages(state)
  for (const note of notes) reporter.warn(note)
  if (!state.pages.has("/404.html") && !state.pages.has("/404/") && !state.pages.has("/404"))
    reporter.warn(
      `notFoundPages: there is no 404 page for the rest of the site (src/pages/404.js). Unknown URLs outside ${scopes.map((s) => `"${s.prefix}"`).join(", ")} get the server's default 404, and hosts that only use /404.html (GitHub Pages, S3, Firebase) show none of the 404 pages.`,
    )
  if (problems.length) reporter.panicOnBuild(problems.join("\n"))
}
