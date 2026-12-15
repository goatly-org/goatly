import { components } from "virtual:goatly/async-requires"
import matchPaths from "virtual:goatly/match-paths"
import notFoundPages from "virtual:goatly/not-found-pages"
import { pick } from "./router/utils"
import {
  isNotFoundPageFor,
  isNotFoundPageIn,
  isNotFoundPageUrl,
  notFoundCandidates,
  notFoundLookupPath,
} from "./not-found"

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
/** the 404 pages of site sections (gatsby-config `notFoundPages`), longest prefix first */
let notFoundEntries = notFoundPages
const notFoundListeners = new Set<() => void>()

// Stop HMR propagation here: new page components / match paths must never re-instantiate the runtime.
const hot = (import.meta as any).hot
if (hot) {
  hot.accept(
    [
      "virtual:goatly/async-requires",
      "virtual:goatly/match-paths",
      "virtual:goatly/not-found-pages",
    ],
    ([asyncRequires, mp, nf]: any[]) => {
      if (asyncRequires?.components) componentLoaders = asyncRequires.components
      if (mp?.default) {
        rankedMatchPaths.length = 0
        rankedMatchPaths.push(...mp.default)
        pathCache.clear()
      }
      if (nf?.default) {
        notFoundEntries = nf.default
        loader.forgetNotFound()
        for (const listener of notFoundListeners) listener()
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

/** `pick` for a decoded pathname: it decodes params again, which throws for e.g. "/a/100%" */
function safePick<T extends { path: string }>(routes: T[], uri: string) {
  try {
    return pick(routes, uri)
  } catch {
    return null
  }
}

/** Finds the page path for a browser pathname, considering matchPaths (client-only routes). */
export function findPath(rawPathname: string): string {
  const pathname = decode(stripPrefix(rawPathname.split("?")[0]!.split("#")[0]!, __BASE_PATH__))
  const cached = pathCache.get(pathname)
  if (cached) return cached
  let found: string | undefined
  if (!isDev && rankedMatchPaths.length) {
    const result = safePick(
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
  const result = safePick(
    rankedMatchPaths.map((m) => ({ path: m.matchPath })),
    pathname,
  )
  return result ? result.route.path : null
}

/** Params of the current matchPath (Gatsby's grabMatchParams) */
export function grabMatchParams(rawPathname: string, matchPath?: string): Record<string, string> {
  if (!matchPath) return {}
  const pathname = decode(stripPrefix(rawPathname, __BASE_PATH__))
  const result = safePick([{ path: matchPath }], pathname)
  return result ? result.params : {}
}

const lookupPath = (rawPath: string) => notFoundLookupPath(rawPath, __BASE_PATH__)

/** the 404 page unknown URLs like `rawPath` get: their section's (`notFoundPages`) or "/404.html" */
export function findNotFoundPath(rawPath: string): string {
  return notFoundCandidates(notFoundEntries, lookupPath(rawPath))[0]!
}

/** whether the page is a 404 page: "/404.html" or the 404 page of a site section */
export function isNotFoundPagePath(pagePath: string | undefined): boolean {
  return !!pagePath && isNotFoundPageIn(notFoundEntries, pagePath)
}

/** whether the page is the 404 page unknown URLs like `rawPath` get */
export function isNotFoundPageForUrl(pagePath: string, rawPath: string): boolean {
  return isNotFoundPageFor(notFoundEntries, pagePath, lookupPath(rawPath))
}

/** whether the URL's page `urlPage` is the 404 page `pagePath` itself (e.g. "/404/" of "/404.html") */
export function isNotFoundPageOwnUrl(pagePath: string, urlPage: string): boolean {
  return isNotFoundPageUrl(notFoundEntries, pagePath, urlPage)
}

/** whether site sections have their own 404 pages (`notFoundPages`) */
export function hasNotFoundSections(): boolean {
  return notFoundEntries.length > 0
}

/** develop: calls `listener` after the list of 404 pages changed (HMR) */
export function onNotFoundPagesChange(listener: () => void): () => void {
  notFoundListeners.add(listener)
  return () => notFoundListeners.delete(listener)
}

export function createPageDataUrl(pagePath: string): string {
  const fixed = pagePath === "/" ? "index" : normalizePagePath(pagePath).replace(/^\//, "")
  return `${__PATH_PREFIX__}/page-data/${fixed}/page-data.json`
}

/** null when there is no such JSON file; rejects only when `signal` aborted the request */
async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T | null> {
  try {
    const res = await fetch(url, { cache: isDev ? "no-store" : "default", signal })
    if (!res.ok) return null
    const text = await res.text()
    if (!text || text.trimStart().startsWith("<")) return null
    return JSON.parse(text) as T
  } catch (e) {
    if (signal?.aborted) throw e
    return null
  }
}

type Status = { promise: Promise<PageResources | null>; value?: PageResources | null }
type LoadedPageData = { pageData: PageData | null; notFound: boolean }
/** a page to prefetch, while it is queued or being prefetched */
type QueuedPrefetch = {
  rawPath: string
  pagePath: string
  /** visible links to the page: prefetching stops when the last one is hidden again */
  watchers: number
  /** prefetchPathname / ___loader.prefetch: prefetched in any case */
  pinned: boolean
  /** set while its page-data is fetched by the prefetch */
  controller?: AbortController
}

/** like Gatsby: prefetch a few pages at a time, with a pause in between, when the browser is idle */
export const PREFETCH_BATCH_SIZE = 4
export const PREFETCH_DELAY_MS = 3000

function whenIdle(cb: () => void) {
  if (typeof requestIdleCallback === "function") requestIdleCallback(() => cb())
  else setTimeout(cb, 0)
}

/** links that `prefetchUrl` added: they don't make the document's links be read again */
const ownLinks = new WeakSet<Node>()
/** the URLs of the document's links, until other code adds, removes or changes a link */
let linkedUrls: Set<string> | undefined
let linkObserver: MutationObserver | undefined

function changesLinks(records: MutationRecord[]) {
  const isLink = (node: Node) =>
    node.nodeType === 1 &&
    !ownLinks.has(node) &&
    ((node as Element).tagName === "LINK" ||
      (node as Element).getElementsByTagName("link").length > 0)
  for (const record of records) {
    if (record.type === "attributes") {
      if (isLink(record.target)) return true
      continue
    }
    for (const node of record.addedNodes) if (isLink(node)) return true
    for (const node of record.removedNodes) if (isLink(node)) return true
  }
  return false
}

/**
 * whether the document has a link to the URL (e.g. a modulepreload of the current page) – read once,
 * and again only after other code changed the links: a read of all links for each URL grows with
 * the square of the links, as each prefetch adds one
 */
function isLinked(url: string): boolean {
  if (typeof MutationObserver === "function" && !linkObserver) {
    linkObserver = new MutationObserver((records) => {
      if (changesLinks(records)) linkedUrls = undefined
    })
    linkObserver.observe(document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["href"],
    })
  }
  // (changes not yet reported to the observer)
  if (!linkObserver || changesLinks(linkObserver.takeRecords())) linkedUrls = undefined
  if (!linkedUrls) {
    linkedUrls = new Set()
    for (const link of document.getElementsByTagName("link")) {
      const href = link.getAttribute("href")
      if (href !== null) linkedUrls.add(href)
    }
  }
  return linkedUrls.has(url)
}

/** a low priority download the browser keeps in its cache, without running anything */
function prefetchUrl(url: string) {
  if (typeof document === "undefined" || isLinked(url)) return
  const link = document.createElement("link")
  link.rel = "prefetch"
  link.href = url
  // module scripts are fetched in CORS mode: the prefetched response must match it
  if (!url.endsWith(".css")) link.crossOrigin = ""
  ownLinks.add(link)
  document.head.appendChild(link)
  linkedUrls?.add(url)
}

class PageLoader {
  private resources = new Map<string, Status>()
  private prefetched = new Set<string>()
  /** page-data loaded by prefetching, by page path (until the page is loaded) */
  private prefetchedPageData = new Map<string, Promise<LoadedPageData>>()
  private prefetchQueue: QueuedPrefetch[] = []
  /** queued and running prefetches by page path */
  private prefetchEntries = new Map<string, QueuedPrefetch>()
  private prefetchRunning = false
  private prefetchDisabled: boolean | undefined
  /** chunk-map.json (build): the JS and CSS files of each page component */
  private chunkMap: Promise<Record<string, string[]> | null> | undefined
  /** chunk-map.json, once loaded */
  private chunkMapValue: Record<string, string[]> | null = null
  /** the component chunk names of the pages whose page data was loaded, by page path */
  private chunkNames = new Map<string, string>()
  private prefetchedUrls = new Set<string>()
  private componentPromises = new Map<string, Promise<any>>()
  /** page-data of 404 pages by page path (production) */
  private notFoundData = new Map<string, Promise<PageData | null>>()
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

  async loadPageDataJson(rawPath: string, signal?: AbortSignal): Promise<LoadedPageData> {
    const pagePath = findPath(rawPath)
    const pageData = await fetchJson<PageData>(createPageDataUrl(pagePath), signal)
    if (pageData) {
      this.chunkNames.set(pagePath, pageData.componentChunkName)
      return { pageData, notFound: false }
    }
    signal?.throwIfAborted()
    return { pageData: await this.notFoundPageData(rawPath, pagePath), notFound: true }
  }

  private fetchNotFoundPageData(pagePath: string): Promise<PageData | null> {
    if (isDev) return fetchJson<PageData>(createPageDataUrl(pagePath))
    let data = this.notFoundData.get(pagePath)
    if (!data) {
      const fetched = fetchJson<PageData>(createPageDataUrl(pagePath))
      fetched.then((d) => {
        if (!d && this.notFoundData.get(pagePath) === fetched) this.notFoundData.delete(pagePath)
      })
      this.notFoundData.set(pagePath, fetched)
      data = fetched
    }
    return data
  }

  /** page-data of the 404 page for `rawPath`: its section's, else the site's – never `requested`'s */
  private async notFoundPageData(rawPath: string, requested?: string): Promise<PageData | null> {
    for (const candidate of notFoundCandidates(notFoundEntries, lookupPath(rawPath))) {
      if (requested !== undefined && normalizePagePath(candidate) === normalizePagePath(requested))
        continue
      const pageData = await this.fetchNotFoundPageData(candidate)
      if (pageData) return pageData
    }
    return null
  }

  loadPage(rawPath: string): Promise<PageResources | null> {
    return this.load(rawPath)
  }

  /**
   * loadPage for the loader itself (prefetching, hovering): `loadPage` is window.___loader.loadPage,
   * which sites may override (gatsby-browser) – like Gatsby, only navigation goes through it
   */
  private load(rawPath: string): Promise<PageResources | null> {
    const pagePath = findPath(rawPath)
    return this.loadOnce(pagePath, () => {
      const prefetched = this.prefetchedPageData.get(pagePath)
      this.prefetchedPageData.delete(pagePath)
      return prefetched ?? this.loadPageDataJson(rawPath)
    })
  }

  /** the 404 page for `rawPath`, a URL known to have no page (the server answered it with a 404 page) */
  loadNotFoundPage(rawPath: string): Promise<PageResources | null> {
    return this.loadOnce(findPath(rawPath), async () => ({
      pageData: await this.notFoundPageData(rawPath),
      notFound: true,
    }))
  }

  private loadOnce(
    pagePath: string,
    load: () => Promise<LoadedPageData>,
  ): Promise<PageResources | null> {
    const existing = this.resources.get(pagePath)
    if (existing) return existing.promise
    const status = { promise: Promise.resolve(null) } as Status
    status.promise = (async () => {
      const { pageData, notFound } = await load()
      if (!pageData) {
        status.value = null
        return null
      }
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
      this.prefetchedPageData.clear()
      this.notFoundData.clear()
      pathCache.clear()
      return
    }
    this.resources.delete(findPath(rawPath))
    this.prefetchedPageData.delete(findPath(rawPath))
  }

  /** drops what was loaded for unknown URLs (develop: the list of 404 pages changed) */
  forgetNotFound() {
    this.notFoundData.clear()
    this.prefetchedPageData.clear()
    for (const [pagePath, status] of this.resources) {
      if (status.value === null || status.value?.notFound) {
        this.resources.delete(pagePath)
        this.pageDb.delete(pagePath)
        this.prefetched.delete(pagePath)
      }
    }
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

  /**
   * Queues prefetching a page (like Gatsby): its page-data is fetched and its component's JS and CSS
   * are prefetched with `<link rel=prefetch>`, a few pages at a time when the browser is idle. No page
   * code runs before the page is needed.
   */
  prefetch(rawPath: string): boolean {
    const queued = this.queuePrefetch(rawPath)
    if (queued) queued.pinned = true
    return queued !== undefined
  }

  /**
   * gatsby-link API: prefetch when a link becomes visible. `abort()` once it is hidden again: when no
   * other visible link wants the page, it is taken out of the queue, or its page-data request is
   * cancelled if it is running (unless the page is being loaded meanwhile, e.g. hovered).
   */
  enqueue(rawPath: string): { abort(): void } {
    const queued = this.queuePrefetch(rawPath)
    if (queued) queued.watchers++
    let released = false
    return {
      abort: () => {
        if (!queued || released) return
        released = true
        queued.watchers--
        if (queued.watchers > 0 || queued.pinned) return
        if (queued.controller) {
          if (this.resources.has(queued.pagePath)) return
          // (navigating there meanwhile fetches the page-data again)
          this.prefetchedPageData.delete(queued.pagePath)
          queued.controller.abort()
        } else if (this.prefetchEntries.get(queued.pagePath) === queued)
          this.prefetchEntries.delete(queued.pagePath)
      },
    }
  }

  /** gatsby-link API: user hovers a link – load the page right away */
  hovering(rawPath: string) {
    this.load(rawPath).catch(() => {})
  }

  /** the queued or running prefetch of the page; null when it is prefetched or loaded already */
  private queuePrefetch(rawPath: string): QueuedPrefetch | null | undefined {
    if (!this.shouldPrefetch()) return undefined
    const pagePath = findPath(rawPath)
    const existing = this.prefetchEntries.get(pagePath)
    if (existing) return existing
    if (this.prefetched.has(pagePath) || this.resources.has(pagePath)) return null
    const queued: QueuedPrefetch = { rawPath, pagePath, watchers: 0, pinned: false }
    this.prefetchEntries.set(pagePath, queued)
    this.prefetchQueue.push(queued)
    if (!this.prefetchRunning) {
      this.prefetchRunning = true
      setTimeout(() => this.prefetchNextBatch(), PREFETCH_DELAY_MS)
    }
    return queued
  }

  private prefetchNextBatch() {
    whenIdle(() => {
      // (without the pages no visible link wants anymore)
      this.prefetchQueue = this.prefetchQueue.filter(
        (q) => this.prefetchEntries.get(q.pagePath) === q,
      )
      const batch = this.prefetchQueue.splice(0, PREFETCH_BATCH_SIZE)
      void Promise.all(batch.map((q) => this.runPrefetch(q))).then(() => {
        if (this.prefetchQueue.length) setTimeout(() => this.prefetchNextBatch(), PREFETCH_DELAY_MS)
        else this.prefetchRunning = false
      })
    })
  }

  private async runPrefetch(queued: QueuedPrefetch) {
    const { rawPath, pagePath } = queued
    if (this.prefetched.has(pagePath)) {
      this.prefetchEntries.delete(pagePath)
      return
    }
    this.prefetched.add(pagePath)
    const plugins = (globalThis as any).___goatlyBrowserApiRunner
    const prefetchArgs = { pathname: rawPath }
    plugins?.apiRunner("onPrefetchPathname", prefetchArgs)
    // plugins that take over prefetching (Gatsby asks once)
    this.prefetchDisabled ??= !!plugins?.apiRunner("disableCorePrefetching").some(Boolean)
    if (this.prefetchDisabled) {
      this.prefetchEntries.delete(pagePath)
      return
    }
    const controller = new AbortController()
    queued.controller = controller
    try {
      await this.prefetchResources(queued, controller.signal)
      plugins?.apiRunner("onPostPrefetchPathname", prefetchArgs)
    } catch {
      // cancelled (the link was hidden): it can be prefetched again once it is visible again
      // (a failed prefetch is retried when the page is loaded)
      if (controller.signal.aborted) this.prefetched.delete(pagePath)
    } finally {
      if (this.prefetchEntries.get(pagePath) === queued) this.prefetchEntries.delete(pagePath)
    }
  }

  private async prefetchResources(queued: QueuedPrefetch, signal: AbortSignal) {
    const { rawPath, pagePath } = queued
    // already loaded (e.g. hovered meanwhile): nothing to prefetch
    if (this.resources.has(pagePath)) return
    let pageData = this.prefetchedPageData.get(pagePath)
    if (!pageData) {
      pageData = this.loadPageDataJson(rawPath, signal)
      this.prefetchedPageData.set(pagePath, pageData)
      pageData.catch(() => {
        if (this.prefetchedPageData.get(pagePath) === pageData)
          this.prefetchedPageData.delete(pagePath)
      })
    }
    const loaded = (await pageData).pageData
    // (nothing left to cancel: the JS and CSS are prefetched by the browser at low priority)
    queued.controller = undefined
    if (!loaded || this.componentPromises.has(loaded.componentChunkName)) return
    for (const url of (await this.loadChunkMap())?.[loaded.componentChunkName] ?? []) {
      if (this.prefetchedUrls.has(url)) continue
      this.prefetchedUrls.add(url)
      prefetchUrl(url)
    }
  }

  loadChunkMap() {
    // (develop serves modules on demand: there are no chunks)
    if (isDev) return Promise.resolve(null)
    this.chunkMap ??= fetchJson<Record<string, string[]>>(`${__PATH_PREFIX__}/chunk-map.json`).then(
      (map) => (this.chunkMapValue = map),
    )
    return this.chunkMap
  }

  /**
   * The files of a page, like Gatsby's: its component's JS and CSS (from chunk-map.json, once
   * loaded) and its page data. gatsby-plugin-offline caches them, and serves the page offline only
   * when all of them are cached.
   */
  getResourceURLsForPathname(rawPath: string): string[] {
    const pagePath = findPath(rawPath)
    const chunkName =
      this.resources.get(pagePath)?.value?.page.componentChunkName ?? this.chunkNames.get(pagePath)
    const urls = [
      ...((chunkName && this.chunkMapValue?.[chunkName]) || []),
      createPageDataUrl(pagePath),
    ]
    // an unknown URL: the page-data of the 404 page it got, too (gatsby-plugin-offline caches them)
    const loaded = this.resources.get(pagePath)?.value
    if (loaded?.notFound) urls.push(createPageDataUrl(loaded.page.path))
    return urls
  }
}

export const loader = new PageLoader()
