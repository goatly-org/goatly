import { createPicker, trimSlashes } from "./router/utils"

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
  /** the paths, without outer slashes, of the static pages that routes match; null: in files */
  pages: string[] | null
}

/** index.json: the first page key and the file name (without .json) of each part of the list */
export type MatchPathIndex = Array<[first: string, name: string]>

/** a pathname as the lists have it: without query and outer slashes (as route matching ignores them) */
const pageKey = (pathname: string) => trimSlashes(pathname.split("?")[0]!)

/** `needs`: the file to load first, as the URL may have a page of its own. `page` is the route's then */
export interface FoundPage {
  page?: string
  needs?: string
}

/** `fetchFile` gets a JSON file of page-data/match-paths/ by its name, null when that fails */
export function createPageFinder(
  { routes, pages }: MatchPathTable,
  fetchFile: (name: string) => Promise<any>,
) {
  const pick = createPicker(routes)
  // (a short list is like one part, loaded already)
  const files: Record<string, any> = pages ? { index: [["", "all"]], all: pages } : {}
  const loading: Record<string, Promise<boolean> | undefined> = {}

  return {
    /** the page of a (decoded) pathname, as far as it is known without loading anything */
    find(pathname: string): FoundPage {
      let route
      try {
        route = pick(pathname)?.route
      } catch {} // (it decodes params again, which throws for e.g. "/a/100%")
      const page = route?.page
      const key = pageKey(pathname)
      if (!route?.covers || key === pageKey(page!)) return { page }
      // the part of the list that has the page if there is one
      const index: MatchPathIndex | undefined = files.index
      const part = index ? index.findLast(([first]) => first <= key)?.[1] : "index"
      if (part && !files[part]) return { page, needs: part }
      return { page: part && files[part].includes(key) ? `/${key}` : page }
    },
    /** loads the file that `find` needs; false when that failed: it can be loaded again */
    load: (name: string): Promise<boolean> =>
      (loading[name] ??= fetchFile(name).then((json) => {
        delete loading[name]
        // (a missing part: a new version of the site was deployed, probably, with another index)
        files[json ? name : "index"] = json
        return !!json
      })),
  }
}
