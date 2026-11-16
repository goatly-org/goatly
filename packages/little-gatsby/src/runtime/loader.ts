import { components } from "virtual:little-gatsby/async-requires"
import matchPaths from "virtual:little-gatsby/match-paths"
import { pick } from "./router/utils"

export interface PageData {
  componentChunkName: string
  path: string
  matchPath?: string
  result: { data?: any; pageContext?: Record<string, any> }
  staticQueryHashes?: string[]
}

export interface PageResources {
  component: any
  head?: any
  json: { data?: any; pageContext?: Record<string, any> }
  page: {
    componentChunkName: string
    path: string
    matchPath?: string
    webpackCompilationHash: string
  }
  staticQueryHashes: string[]
  notFound?: boolean
}

const isDev = process.env.NODE_ENV !== "production"
let componentLoaders: Record<string, () => Promise<any>> = components

// Stop HMR propagation here: new page components / match paths must never re-instantiate the runtime.
const hot = (import.meta as any).hot
if (hot) {
  hot.accept(
    ["virtual:little-gatsby/async-requires", "virtual:little-gatsby/match-paths"],
    ([asyncRequires, mp]: any[]) => {
      if (asyncRequires?.components) componentLoaders = asyncRequires.components
      if (mp?.default) {
        rankedMatchPaths.length = 0
        rankedMatchPaths.push(...mp.default)
        pathCache.clear()
      }
    },
  )
}

export function stripPrefix(str: string, prefix = ""): string {
  if (!prefix) return str
  if (str === prefix) return "/"
  if (str.startsWith(`${prefix}/`)) return str.slice(prefix.length)
  return str
}

/** Gatsby's normalizePagePath: removes the trailing slash (except for `/`) */
export function normalizePagePath(path: string): string {
  if (path === "/") return path
  return path.endsWith("/") ? path.slice(0, -1) : path
}

function decode(path: string) {
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

const rankedMatchPaths = [...matchPaths]
const pathCache = new Map<string, string>()

/** Finds the page path for a browser pathname, considering matchPaths (client-only routes). */
export function findPath(rawPathname: string): string {
  const pathname = decode(stripPrefix(rawPathname.split("?")[0]!.split("#")[0]!, __BASE_PATH__))
  const cached = pathCache.get(pathname)
  if (cached) return cached
  let found: string | undefined
  if (!isDev && rankedMatchPaths.length) {
    const result = pick(
      rankedMatchPaths.map((m) => ({ path: m.matchPath, page: m.path })),
      pathname,
    ) as any
    if (result) found = result.route.page
  }
  const resolved = found ?? normalizePagePath(pathname)
  pathCache.set(pathname, resolved)
  return resolved
}

export function findMatchPath(rawPathname: string): string | null {
  const pathname = decode(stripPrefix(rawPathname, __BASE_PATH__))
  const result = pick(
    rankedMatchPaths.map((m) => ({ path: m.matchPath })),
    pathname,
  )
  return result ? result.route.path : null
}

/** Params of the current matchPath (Gatsby's grabMatchParams) */
export function grabMatchParams(rawPathname: string, matchPath?: string): Record<string, string> {
  if (!matchPath) return {}
  const pathname = decode(stripPrefix(rawPathname, __BASE_PATH__))
  const result = pick([{ path: matchPath }], pathname)
  return result ? result.params : {}
}

export function createPageDataUrl(pagePath: string): string {
  const fixed = pagePath === "/" ? "index" : normalizePagePath(pagePath).replace(/^\//, "")
  return `${__PATH_PREFIX__}/page-data/${fixed}/page-data.json`
}

async function fetchJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url, { cache: isDev ? "no-store" : "default" })
    if (!res.ok) return null
    const text = await res.text()
    if (!text || text.trimStart().startsWith("<")) return null
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

type Status = { promise: Promise<PageResources | null>; value?: PageResources | null }

class PageLoader {
  private resources = new Map<string, Status>()
  private prefetched = new Set<string>()
  private componentPromises = new Map<string, Promise<any>>()
  pageDb = new Map<string, PageResources>()
  buildHash = ""

  constructor() {
    // This instance is window.___loader. Like Gatsby's publicLoader, its methods must work when
    // called detached – sites wrap them, e.g. in gatsby-browser:
    //   const { loadPage } = window.___loader
    //   window.___loader.loadPage = async (url) => patch(await loadPage(url))
    // (the runtime calls `loader.loadPage(…)`, so such overrides apply to navigation, as in Gatsby)
    for (const key of Object.getOwnPropertyNames(PageLoader.prototype)) {
      const value = (this as any)[key]
      if (key !== "constructor" && typeof value === "function")
        (this as any)[key] = value.bind(this)
    }
  }

  setBuildHash(hash: string) {
    this.buildHash = hash
  }

  private loadComponent(chunkName: string) {
    let p = this.componentPromises.get(chunkName)
    if (!p) {
      const loader = componentLoaders[chunkName]
      if (!loader) return Promise.reject(new Error(`Unknown page component "${chunkName}"`))
      p = loader()
      p.catch(() => this.componentPromises.delete(chunkName))
      this.componentPromises.set(chunkName, p)
    }
    return p
  }

  /** Builds page resources from page data that is already known (initial render / dev) */
  async resourcesFromPageData(pageData: PageData, notFound = false): Promise<PageResources> {
    const mod = await this.loadComponent(pageData.componentChunkName)
    return {
      component: mod.default,
      head: mod.Head,
      json: pageData.result ?? {},
      page: {
        componentChunkName: pageData.componentChunkName,
        path: pageData.path,
        matchPath: pageData.matchPath,
        webpackCompilationHash: this.buildHash,
      },
      staticQueryHashes: pageData.staticQueryHashes ?? [],
      notFound,
    }
  }

  async loadPageDataJson(
    rawPath: string,
  ): Promise<{ pageData: PageData | null; notFound: boolean }> {
    const pagePath = findPath(rawPath)
    let pageData = await fetchJson<PageData>(createPageDataUrl(pagePath))
    if (pageData) return { pageData, notFound: false }
    pageData = await fetchJson<PageData>(createPageDataUrl("/404.html"))
    return { pageData, notFound: true }
  }

  loadPage(rawPath: string): Promise<PageResources | null> {
    const pagePath = findPath(rawPath)
    const existing = this.resources.get(pagePath)
    if (existing) return existing.promise
    const status = { promise: Promise.resolve(null) } as Status
    status.promise = (async () => {
      const { pageData, notFound } = await this.loadPageDataJson(rawPath)
      if (!pageData) return null
      const resources = await this.resourcesFromPageData(pageData, notFound)
      status.value = resources
      this.pageDb.set(pagePath, resources)
      return resources
    })()
    status.promise.catch(() => this.resources.delete(pagePath))
    this.resources.set(pagePath, status)
    return status.promise
  }

  loadPageSync(rawPath: string): PageResources | undefined {
    const status = this.resources.get(findPath(rawPath))
    return status?.value ?? undefined
  }

  /** Seeds the cache (initial page, dev updates) */
  setPageResources(rawPath: string, resources: PageResources) {
    const pagePath = findPath(rawPath)
    this.resources.set(pagePath, { promise: Promise.resolve(resources), value: resources })
    this.pageDb.set(pagePath, resources)
  }

  invalidate(rawPath?: string) {
    if (!rawPath) {
      this.resources.clear()
      pathCache.clear()
      return
    }
    this.resources.delete(findPath(rawPath))
  }

  isPageNotFound(rawPath: string) {
    return !!this.loadPageSync(rawPath)?.notFound
  }

  shouldPrefetch(): boolean {
    if (typeof navigator === "undefined") return false
    const connection = (navigator as any).connection
    if (connection && (connection.effectiveType || "").includes("2g")) return false
    if (connection?.saveData) return false
    return true
  }

  prefetch(rawPath: string): boolean {
    if (!this.shouldPrefetch()) return false
    const pagePath = findPath(rawPath)
    if (this.prefetched.has(pagePath)) return true
    this.prefetched.add(pagePath)
    this.loadPage(rawPath).catch(() => {})
    return true
  }

  /** gatsby-link API: prefetch when a link becomes visible */
  enqueue(rawPath: string): { abort(): void } {
    const prefetchArgs = { pathname: rawPath }
    const plugins = (globalThis as any).___lgBrowserApiRunner
    if (plugins?.apiRunner("disableCorePrefetching").some(Boolean)) return { abort() {} }
    plugins?.apiRunner("onPrefetchPathname", prefetchArgs)
    if (this.prefetch(rawPath)) {
      this.loadPage(rawPath)
        .then(() => plugins?.apiRunner("onPostPrefetchPathname", prefetchArgs))
        .catch(() => {})
    }
    return { abort() {} }
  }

  /** gatsby-link API: user hovers a link – load with high priority */
  hovering(rawPath: string) {
    this.loadPage(rawPath).catch(() => {})
  }

  getResourceURLsForPathname(rawPath: string): string[] {
    const pagePath = findPath(rawPath)
    return [createPageDataUrl(pagePath)]
  }
}

export const loader = new PageLoader()
