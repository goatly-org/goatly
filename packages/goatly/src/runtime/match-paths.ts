import { createPicker } from "./router/utils"

/**
 * Which page a URL has on a site with client-only routes (`matchPath`). A route also matches the
 * URLs of the static pages below it, and those have their own page. The browser knows the routes, and
 * for URLs that a route with such pages matches, it looks the URL up in the list of these pages. A
 * short list is part of the app's JavaScript. A long one is in files under page-data/match-paths/: an
 * index, and the sorted list in parts, of which only the one with the URL is loaded.
 */

/** `virtual:goatly/match-paths` */
export interface MatchPathTable {
  /** the routes, best first. `covers`: there are static pages that it matches too */
  routes: Array<{ path: string; page: string; covers?: true }>
  /** the keys (see pageKey) of the static pages that routes match; null: in files */
  pages: string[] | null
}

/** index.json: the first page key and the file name (without .json) of each part of the list */
export type MatchPathIndex = Array<[first: string, name: string]>

/** a pathname as the lists have it: without query and outer slashes (as route matching ignores them) */
export const pageKey = (pathname: string) => pathname.split("?")[0]!.replace(/^\/+|\/+$/g, "")

/** what `find` says: `route` is the route's page, for a URL that may have a page of its own */
export type FoundPage = { page: string | undefined } | { route: string }

/** `load` loads a JSON file of page-data/match-paths/ by its name, null when that fails */
export function createPageFinder(
  { routes, pages }: MatchPathTable,
  load: <T>(name: string) => Promise<T | null>,
) {
  const pick = createPicker(routes)
  const inline = pages && new Set(pages)
  let index: MatchPathIndex | null = null
  const parts = new Map<string, Set<string>>()
  const loading = new Map<string, Promise<unknown>>()

  /** loads each file once at a time; one that failed can be loaded again */
  function loadOnce<T>(name: string): Promise<T | null> {
    let promise = loading.get(name) as Promise<T | null> | undefined
    if (!promise) {
      promise = load<T>(name).finally(() => loading.delete(name))
      loading.set(name, promise)
    }
    return promise
  }

  /** whether there is a page `key`; undefined: not known yet */
  function hasPage(key: string): boolean | undefined {
    if (inline) return inline.has(key)
    if (!index) return undefined
    const part = partOf(index, key)
    return part === undefined ? false : parts.get(part)?.has(key)
  }

  return {
    /** the page of a (decoded) pathname, as far as it is known without loading anything */
    find(pathname: string): FoundPage {
      let route
      try {
        route = pick(pathname)?.route
      } catch {} // (it decodes params again, which throws for e.g. "/a/100%")
      if (!route) return { page: undefined }
      if (!route.covers) return { page: route.page }
      const key = pageKey(pathname)
      if (key === pageKey(route.page)) return { page: route.page }
      const known = hasPage(key)
      if (known === undefined) return { route: route.page }
      return { page: known ? `/${key}` : route.page }
    },
    /** loads what `find` needs for the pathname; false when that failed */
    async load(pathname: string): Promise<boolean> {
      const key = pageKey(pathname)
      index ??= await loadOnce<MatchPathIndex>("index")
      if (!index) return false
      const part = partOf(index, key)
      if (part === undefined || parts.has(part)) return true
      const keys = await loadOnce<string[]>(part)
      if (keys) parts.set(part, new Set(keys))
      // (a new version of the site was deployed, probably: its index has other files)
      else index = null
      return !!keys
    },
  }
}

/** the part of the list that has `key` if there is such a page */
const partOf = (index: MatchPathIndex, key: string): string | undefined =>
  index.findLast(([first]) => first <= key)?.[1]
