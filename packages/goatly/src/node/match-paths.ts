import fs from "node:fs"
import path from "node:path"
import { createPicker, rankRoutes, trimSlashes } from "../runtime/router/utils"
import type { MatchPathIndex, MatchPathTable } from "../runtime/match-paths"
import { hashString } from "./build/incremental"
import { writeFileIfChanged } from "./cache-layout"
import { notFoundPagePaths } from "./not-found-pages"
import { store } from "./redux"

/**
 * Client-only routes (`matchPath`) and the static pages they cover: a URL that has a page of its own
 * gets that page, not the route's. Gatsby ships the list of these pages with the app's JavaScript,
 * which grows with the site. Here only a short list is part of it. A long one is written to
 * public/page-data/match-paths/, split into files that the browser loads when it needs them (see
 * runtime/match-paths.ts and docs/client-only-routes.md).
 */

/** the longest list (as JSON) that is part of the app's JavaScript: about 1 kB compressed */
const INLINE_LIMIT = 10_000

/**
 * Pages per file. A file ends at a page whose hash says so, not after a fixed number of pages: a new
 * page changes the file it is in, and not all files after it.
 */
const MIN_PAGES = 256
const MAX_PAGES = 2048
const CUT_EVERY = 512

interface Route {
  /** the matchPath */
  path: string
  /** the page's path */
  page: string
}

/** the client-only routes, and the pages without a matchPath whose path one of them matches */
function collect() {
  const pages = [...store.getState().pages.values()]
  // (not those of sections' 404 pages: unknown URLs of a section get its 404 page anyway, with
  // status 404)
  const notFound = notFoundPagePaths()
  const routes: Route[] = pages
    .filter((p) => p.matchPath && !notFound.has(p.path))
    .map((p) => ({ path: p.matchPath!, page: p.path }))
  const covered: Route[] = []
  /** the routes that cover pages */
  const covering = new Set<Route>()
  if (routes.length) {
    const pick = createPicker(routes)
    for (const page of pages) {
      if (page.matchPath) continue
      let route: Route | undefined
      try {
        route = pick(page.path)?.route
      } catch {} // (a malformed %-escape matches no route, as in the browser)
      if (!route) continue
      covering.add(route)
      covered.push({ path: page.path.replace(/\/$/, "") || "/", page: page.path })
    }
  }
  return { routes, covered, covering }
}

/**
 * Ranked match paths, plus static pages that would otherwise be shadowed by a matchPath: Gatsby's
 * `.cache/match-paths.json`, for `serve` and hosting plugins.
 */
export function computeMatchPaths(): Array<{ path: string; matchPath: string }> {
  const { routes, covered } = collect()
  return rankRoutes([...covered, ...routes]).map((r) => ({ path: r.page, matchPath: r.path }))
}

/** what the browser needs: `table` is part of the app's JavaScript, `pages` is too when it is short */
function browserMatchPaths(): { table: MatchPathTable; pages: string[] } {
  const { routes, covered, covering } = collect()
  // (a page whose path has a ":param" or "*" segment is a route itself, as in Gatsby)
  const isPattern = (p: string) => /(^|\/)(:.|\*)/.test(p)
  const patterns = covered.filter((r) => isPattern(r.path))
  const pages = [
    ...new Set(covered.filter((r) => !isPattern(r.path)).map((r) => trimSlashes(r.path))),
  ].sort()
  const inline = JSON.stringify(pages).length <= INLINE_LIMIT
  return {
    table: {
      routes: rankRoutes([...patterns, ...routes]).map((r) => ({
        path: r.path,
        page: r.page,
        // (a pattern that is a page: which pages it covers isn't known)
        ...(covering.has(r) || (patterns.length && pages.length) ? { covers: true } : {}),
      })),
      pages: inline ? pages : null,
    },
    pages,
  }
}

/** the module `virtual:goatly/match-paths` */
export const matchPathTable = (): MatchPathTable => browserMatchPaths().table

/** FNV-1a: only decides where a file ends */
function cutHash(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193)
  return (h ^ (h >>> 15)) >>> 0
}

/** splits the sorted page keys into files */
export function splitPages(pages: readonly string[]): string[][] {
  const chunks: string[][] = []
  let chunk: string[] = []
  for (const page of pages) {
    chunk.push(page)
    if (
      chunk.length >= MAX_PAGES ||
      (chunk.length >= MIN_PAGES && cutHash(page) % CUT_EVERY === 0)
    ) {
      chunks.push(chunk)
      chunk = []
    }
  }
  if (chunk.length) chunks.push(chunk)
  return chunks
}

/**
 * Writes the list of covered pages to public/page-data/match-paths/ when it is not part of the app's
 * JavaScript, and removes the files of an earlier build.
 */
export function writeMatchPathPages(publicDir: string) {
  const dir = path.join(publicDir, "page-data", "match-paths")
  const { table, pages } = browserMatchPaths()
  const files = new Map<string, string>()
  if (!table.pages) {
    const index: MatchPathIndex = splitPages(pages).map((chunk) => {
      const json = JSON.stringify(chunk)
      // (named by the content: an index and the files it names always fit together)
      const name = hashString(json)
      files.set(`${name}.json`, json)
      return [chunk[0]!, name]
    })
    files.set("index.json", JSON.stringify(index))
  }
  let existing: string[] = []
  try {
    existing = fs.readdirSync(dir)
  } catch {}
  for (const [name, json] of files) writeFileIfChanged(path.join(dir, name), json)
  // (only its own files: a page /match-paths/ has its page-data.json in this directory)
  for (const name of existing)
    if (/^(index|[0-9a-f]{16})\.json$/.test(name) && !files.has(name))
      fs.rmSync(path.join(dir, name), { force: true })
}
