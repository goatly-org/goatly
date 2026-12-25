import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("virtual:goatly/async-requires", () => ({
  components: { "component---page": () => Promise.resolve({ default: () => null }) },
}))
vi.mock("virtual:goatly/match-paths", () => ({ default: { routes: [], pages: [] } }))
vi.mock("virtual:goatly/not-found-pages", () => ({ default: [] }))

const pageData = (path: string) => ({
  componentChunkName: "component---page",
  path,
  result: { pageContext: { path } },
  staticQueryHashes: [],
})

describe("window.___loader (page loader)", () => {
  afterEach(() => vi.unstubAllGlobals())

  it("keeps working when its methods are called detached and overridden, like Gatsby's publicLoader", async () => {
    // (defined by Vite in real builds)
    vi.stubGlobal("__BASE_PATH__", "")
    vi.stubGlobal("__PATH_PREFIX__", "")
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const path = /\/page-data(.*)\/page-data\.json/.exec(url)![1]!
        return new Response(JSON.stringify(pageData(path || "/")), {
          headers: { "content-type": "application/json" },
        })
      }),
    )
    const { loader } = await import("../src/runtime/loader")

    // what a site's gatsby-browser can do, e.g. to serve a different 404 page-data per section
    const { loadPage, loadPageSync } = loader
    loader.loadPage = async (url: string) => {
      const loaded = await loadPage(url)
      return loaded && { ...loaded, json: { patched: true } as any }
    }
    loader.loadPageSync = (url: string) => loadPageSync(url)

    const resources = await loader.loadPage("/a")
    expect(resources?.page.path).toBe("/a")
    expect(resources?.json).toEqual({ patched: true })
    expect(loader.loadPageSync("/a")?.page.path).toBe("/a")
    expect(loader.getResourceURLsForPathname.call(undefined, "/a")).toEqual([
      expect.stringContaining("/page-data/a/page-data.json"),
    ])
  })
})

describe("page loader: prefetching", () => {
  async function setup({ production = false } = {}) {
    vi.resetModules()
    vi.useFakeTimers()
    const component = vi.fn(() => Promise.resolve({ default: () => null }))
    vi.doMock("virtual:goatly/async-requires", () => ({
      components: { "component---page": component },
    }))
    vi.doMock("virtual:goatly/match-paths", () => ({ default: { routes: [], pages: [] } }))
    vi.doMock("virtual:goatly/not-found-pages", () => ({ default: [] }))
    vi.stubGlobal("__BASE_PATH__", "")
    vi.stubGlobal("__PATH_PREFIX__", "")
    vi.stubGlobal("navigator", {})
    vi.stubEnv("NODE_ENV", production ? "production" : "development")
    const requests: string[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        requests.push(url)
        if (url === "/chunk-map.json")
          return Response.json({
            "component---page": ["/assets/page-1.js", "/assets/preloaded.js", "/assets/page-2.css"],
          })
        const path = /\/page-data(.*)\/page-data\.json/.exec(url)![1]!
        return Response.json(pageData(path || "/"))
      }),
    )
    const links: Array<{ rel: string; href: string; crossOrigin?: string | null }> = []
    vi.stubGlobal("document", {
      createElement: () => ({}),
      getElementsByTagName: () => [{ getAttribute: () => "/assets/preloaded.js" }],
      head: { appendChild: (link: any) => links.push(link) },
    })
    const apis: string[] = []
    vi.stubGlobal("___goatlyBrowserApiRunner", {
      apiRunner: (api: string, args?: any) => {
        apis.push(args ? `${api} ${args.pathname}` : api)
        return []
      },
    })
    const mod = await import("../src/runtime/loader")
    // what a site's gatsby-browser can do: it must apply to navigation only
    const override = vi.fn(mod.loader.loadPage)
    mod.loader.loadPage = override
    const runBatches = async () => {
      for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(mod.PREFETCH_DELAY_MS)
    }
    return { ...mod, component, requests, links, apis, override, runBatches }
  }

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it("fetches page-data in idle batches without running page code or the public loadPage", async () => {
    const { loader, component, requests, override, apis, runBatches, PREFETCH_DELAY_MS } =
      await setup()
    for (const p of ["/a", "/b", "/c", "/d", "/e"]) loader.enqueue(p)
    expect(requests).toEqual([])
    await vi.advanceTimersByTimeAsync(PREFETCH_DELAY_MS + 1)
    expect(requests).toHaveLength(4)
    await runBatches()
    expect(requests).toHaveLength(5)
    expect(component).not.toHaveBeenCalled()
    expect(override).not.toHaveBeenCalled()
    expect(apis).toContain("onPrefetchPathname /a")
    expect(apis).toContain("onPostPrefetchPathname /e")

    // navigating uses the prefetched page-data
    expect((await loader.loadPage("/a"))?.page.path).toBe("/a")
    expect(requests).toHaveLength(5)
    expect(component).toHaveBeenCalledTimes(1)
  })

  it("prefetches each page once, and not when the link was hidden again", async () => {
    const { loader, requests, runBatches } = await setup()
    loader.enqueue("/a")
    loader.prefetch("/a/")
    loader.enqueue("/b").abort()
    await runBatches()
    expect(requests).toEqual(["/page-data/a/page-data.json"])
    loader.enqueue("/a")
    await runBatches()
    expect(requests).toEqual(["/page-data/a/page-data.json"])
  })

  it("keeps prefetching a page while another link to it is visible", async () => {
    const { loader, requests, runBatches } = await setup()
    const nav = loader.enqueue("/a")
    const footer = loader.enqueue("/a/")
    nav.abort()
    nav.abort()
    await runBatches()
    expect(requests).toEqual(["/page-data/a/page-data.json"])
    footer.abort()
  })

  it("cancels the page-data request when the last link is hidden, and prefetches it again later", async () => {
    const { loader, requests, apis, runBatches, PREFETCH_DELAY_MS } = await setup()
    const signals: AbortSignal[] = []
    const fetchMock = globalThis.fetch as any
    const respond = fetchMock.getMockImplementation()
    fetchMock.mockImplementation((url: string, init: RequestInit) => {
      signals.push(init.signal!)
      // a slow response, until aborted
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(respond(url)), 1000)
        init.signal!.addEventListener("abort", () => {
          clearTimeout(timer)
          reject(init.signal!.reason)
        })
      })
    })
    const link = loader.enqueue("/a")
    await vi.advanceTimersByTimeAsync(PREFETCH_DELAY_MS + 1)
    expect(requests).toEqual([])
    expect(signals).toHaveLength(1)
    link.abort()
    expect(signals[0]!.aborted).toBe(true)
    await runBatches()
    expect(apis).not.toContain("onPostPrefetchPathname /a")

    // visible again: prefetched again, and kept
    fetchMock.mockImplementation((url: string) => respond(url))
    loader.enqueue("/a")
    await runBatches()
    expect(requests).toEqual(["/page-data/a/page-data.json"])
    expect(apis).toContain("onPostPrefetchPathname /a")
  })

  it("does not cancel a prefetch the page is loaded from meanwhile (hovered), or prefetchPathname's", async () => {
    const { loader, PREFETCH_DELAY_MS, runBatches } = await setup()
    const fetchMock = globalThis.fetch as any
    const respond = fetchMock.getMockImplementation()
    const signals: AbortSignal[] = []
    fetchMock.mockImplementation((url: string, init: RequestInit) => {
      signals.push(init.signal!)
      return new Promise((resolve) => setTimeout(() => resolve(respond(url)), 1000))
    })
    const hovered = loader.enqueue("/a")
    loader.prefetch("/b")
    const pinned = loader.enqueue("/b")
    await vi.advanceTimersByTimeAsync(PREFETCH_DELAY_MS + 1)
    loader.hovering("/a")
    hovered.abort()
    pinned.abort()
    expect(signals.map((s) => s.aborted)).toEqual([false, false])
    await runBatches()
    expect(loader.loadPageSync("/a")?.page.path).toBe("/a")
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("production: prefetches the component's JS and CSS with <link rel=prefetch>", async () => {
    const { loader, links, component, runBatches } = await setup({ production: true })
    loader.enqueue("/a")
    loader.enqueue("/b")
    await runBatches()
    expect(links).toEqual([
      { rel: "prefetch", href: "/assets/page-1.js", crossOrigin: "" },
      { rel: "prefetch", href: "/assets/page-2.css" },
    ])
    expect(component).not.toHaveBeenCalled()
  })

  it("hovering loads the page right away, without the public loadPage", async () => {
    const { loader, component, override } = await setup()
    loader.hovering("/a")
    await vi.advanceTimersByTimeAsync(0)
    expect(component).toHaveBeenCalledTimes(1)
    expect(override).not.toHaveBeenCalled()
    expect(loader.loadPageSync("/a")?.page.path).toBe("/a")
  })

  it("disableCorePrefetching: only runs onPrefetchPathname", async () => {
    const { loader, requests, apis, runBatches } = await setup()
    ;(globalThis as any).___goatlyBrowserApiRunner.apiRunner = (api: string, args?: any) => {
      apis.push(args ? `${api} ${args.pathname}` : api)
      return api === "disableCorePrefetching" ? [true] : []
    }
    loader.enqueue("/a")
    await runBatches()
    expect(requests).toEqual([])
    expect(apis).toEqual(["onPrefetchPathname /a", "disableCorePrefetching"])
  })
})

describe("page loader: 404 pages of site sections (notFoundPages)", () => {
  const DE = [{ prefix: "/de", path: "/de/404.html", source: "/de/404/" }]
  const url = (pagePath: string) => `/page-data/${pagePath.replace(/^\//, "")}/page-data.json`

  interface Setup {
    entries?: Array<{ prefix: string; path: string; source?: string }>
    /** pages with page-data (as the page-data `path`) */
    pages?: string[]
    routes?: Array<{ path: string; page: string }>
    production?: boolean
    basePath?: string
    pathPrefix?: string
  }

  /** a fresh loader module: it reads NODE_ENV and the virtual modules at import */
  async function setup({
    entries = DE,
    pages = ["/404.html", "/de/404.html", "/de/about/"],
    routes = [],
    production = false,
    basePath = "",
    pathPrefix = "",
  }: Setup = {}) {
    vi.resetModules()
    vi.doMock("virtual:goatly/async-requires", () => ({
      components: { "component---page": () => Promise.resolve({ default: () => null }) },
    }))
    vi.doMock("virtual:goatly/match-paths", () => ({ default: { routes, pages: [] } }))
    vi.doMock("virtual:goatly/not-found-pages", () => ({ default: entries }))
    vi.stubGlobal("__BASE_PATH__", basePath)
    vi.stubGlobal("__PATH_PREFIX__", pathPrefix)
    vi.stubEnv("NODE_ENV", production ? "production" : "development")
    // page-data file (without trailing slash, like createPageDataUrl) -> page path
    const known = new Map(pages.map((p) => [p.length > 1 ? p.replace(/\/$/, "") : p, p]))
    const requests: string[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn(async (requested: string) => {
        requests.push(requested)
        const m = /^\/page-data\/(.+)\/page-data\.json$/.exec(
          requested.startsWith(`${pathPrefix}/`) ? requested.slice(pathPrefix.length) : "",
        )
        const page = m && known.get(m[1] === "index" ? "/" : `/${m[1]}`)
        if (!page) return new Response("<!doctype html><h1>Not found</h1>", { status: 404 })
        return new Response(JSON.stringify(pageData(page)), {
          headers: { "content-type": "application/json" },
        })
      }),
    )
    const mod = await import("../src/runtime/loader")
    return { ...mod, requests }
  }

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it("loads the section's 404 page for an unknown URL in the section", async () => {
    const { loader, requests } = await setup()
    const loaded = await loader.loadPage("/de/missing/")
    expect(requests).toEqual([url("/de/missing"), url("/de/404.html")])
    expect(loaded?.notFound).toBe(true)
    expect(loaded?.page.path).toBe("/de/404.html")
    expect(loaded?.json).toEqual({ pageContext: { path: "/de/404.html" } })
    expect(loader.isPageNotFound("/de/missing/")).toBe(true)
    expect(loader.isPageNotFound("/de/missing")).toBe(true)
    expect(loader.loadPageSync("/de/missing/")?.page.path).toBe("/de/404.html")
    expect(loader.pageDb.get("/de/missing")?.notFound).toBe(true)
  })

  it("loads each unknown URL once", async () => {
    const { loader, requests } = await setup()
    const first = await loader.loadPage("/de/missing/")
    expect(await loader.loadPage("/de/missing")).toBe(first)
    expect(requests).toHaveLength(2)
  })

  it("production: fetches the page-data of a 404 page once for all unknown URLs", async () => {
    const { loader, requests } = await setup({ production: true })
    await loader.loadPage("/de/missing/")
    expect(requests).toHaveLength(2)
    const second = await loader.loadPage("/de/also/missing/")
    expect(requests.slice(2)).toEqual([url("/de/also/missing")])
    expect(second?.notFound).toBe(true)
    expect(second?.page.path).toBe("/de/404.html")
  })

  it("production: concurrent misses share one fetch of the 404 page-data", async () => {
    const { loader, requests } = await setup({ production: true })
    const [a, b] = await Promise.all([loader.loadPage("/de/a"), loader.loadPage("/de/b")])
    expect(a?.page.path).toBe("/de/404.html")
    expect(b?.page.path).toBe("/de/404.html")
    expect(requests.filter((r) => r === url("/de/404.html"))).toHaveLength(1)
    expect(requests).toHaveLength(3)
  })

  it("production: a failed fetch of a 404 page's page-data is not memoized", async () => {
    const { loader, requests } = await setup({ production: true, pages: ["/404.html"] })
    expect((await loader.loadPage("/de/a"))?.page.path).toBe("/404.html")
    expect(requests).toEqual([url("/de/a"), url("/de/404.html"), url("/404.html")])
    expect((await loader.loadPage("/de/b"))?.page.path).toBe("/404.html")
    // the section's 404 page-data is tried again, the site's comes from memory
    expect(requests.slice(3)).toEqual([url("/de/b"), url("/de/404.html")])
  })

  it("development: refetches the 404 page-data for every unknown URL (it may have changed)", async () => {
    const { loader, requests } = await setup()
    await loader.loadPage("/de/missing/")
    const second = await loader.loadPage("/de/also/missing/")
    expect(requests.slice(2)).toEqual([url("/de/also/missing"), url("/de/404.html")])
    expect(second?.page.path).toBe("/de/404.html")
  })

  it("gives unknown URLs outside every section the site's /404.html", async () => {
    const { loader, requests } = await setup()
    const loaded = await loader.loadPage("/deutsch/x")
    expect(requests).toEqual([url("/deutsch/x"), url("/404.html")])
    expect(loaded?.notFound).toBe(true)
    expect(loaded?.page.path).toBe("/404.html")
    expect((await loader.loadPage("/de-at/x/"))?.page.path).toBe("/404.html")
    expect((await loader.loadPage("/missing"))?.page.path).toBe("/404.html")
  })

  it("loads real pages in a section as before", async () => {
    const { loader, requests } = await setup()
    const loaded = await loader.loadPage("/de/about/")
    expect(requests).toEqual([url("/de/about")])
    expect(loaded?.notFound).toBe(false)
    expect(loaded?.page.path).toBe("/de/about/")
    expect(loader.isPageNotFound("/de/about/")).toBe(false)
  })

  it("falls back to /404.html when the section's 404 page has no page-data", async () => {
    const { loader, requests } = await setup({ pages: ["/404.html"] })
    const loaded = await loader.loadPage("/de/missing/")
    expect(requests).toEqual([url("/de/missing"), url("/de/404.html"), url("/404.html")])
    expect(loaded?.notFound).toBe(true)
    expect(loaded?.page.path).toBe("/404.html")
  })

  it("resolves null when no 404 page has page-data", async () => {
    const { loader, requests } = await setup({ pages: [] })
    expect(await loader.loadPage("/de/missing/")).toBeNull()
    expect(requests).toEqual([url("/de/missing"), url("/de/404.html"), url("/404.html")])
    expect(loader.loadPageSync("/de/missing/")).toBeUndefined()
    expect(loader.isPageNotFound("/de/missing/")).toBe(false)
    // the miss is remembered
    expect(await loader.loadPage("/de/missing/")).toBeNull()
    expect(requests).toHaveLength(3)
  })

  it("never fetches a missing 404 page's own page-data twice (no self loop)", async () => {
    const { loader, requests } = await setup({ pages: ["/404.html"] })
    const loaded = await loader.loadPage("/de/404.html")
    expect(requests).toEqual([url("/de/404.html"), url("/404.html")])
    expect(loaded?.notFound).toBe(true)
    expect(loaded?.page.path).toBe("/404.html")
  })

  it("loads the configured 404 page itself like any page", async () => {
    const { loader, requests } = await setup()
    const loaded = await loader.loadPage("/de/404.html")
    expect(requests).toEqual([url("/de/404.html")])
    expect(loaded?.notFound).toBe(false)
    expect(loaded?.page.path).toBe("/de/404.html")
  })

  it("loadNotFoundPage fetches only the 404 page-data", async () => {
    const { loader, requests } = await setup()
    const loaded = await loader.loadNotFoundPage("/de/x")
    expect(requests).toEqual([url("/de/404.html")])
    expect(loaded?.notFound).toBe(true)
    expect(loaded?.page.path).toBe("/de/404.html")
    expect(loader.isPageNotFound("/de/x")).toBe(true)
    // later loads of the URL use it
    expect(await loader.loadPage("/de/x/")).toBe(loaded)
    expect(requests).toHaveLength(1)
  })

  it("loadNotFoundPage falls back to /404.html and outside sections uses it", async () => {
    const { loader, requests } = await setup({ pages: ["/404.html"] })
    expect((await loader.loadNotFoundPage("/de/x"))?.page.path).toBe("/404.html")
    expect(requests).toEqual([url("/de/404.html"), url("/404.html")])
    expect((await loader.loadNotFoundPage("/other/x"))?.page.path).toBe("/404.html")
    expect(requests.slice(2)).toEqual([url("/404.html")])
  })

  it("getResourceURLsForPathname includes the 404 page-data an unknown URL got", async () => {
    const { loader } = await setup()
    expect(loader.getResourceURLsForPathname("/de/missing/")).toEqual([url("/de/missing")])
    await loader.loadPage("/de/missing/")
    expect(loader.getResourceURLsForPathname("/de/missing/")).toEqual([
      url("/de/missing"),
      url("/de/404.html"),
    ])
    await loader.loadPage("/de/about/")
    expect(loader.getResourceURLsForPathname("/de/about/")).toEqual([url("/de/about")])
    await loader.loadPage("/deutsch/x")
    expect(loader.getResourceURLsForPathname("/deutsch/x")).toEqual([
      url("/deutsch/x"),
      url("/404.html"),
    ])
  })

  it("pathPrefix and assetPrefix: matches the section without the base path", async () => {
    const { loader, requests, findNotFoundPath, isNotFoundPageForUrl } = await setup({
      basePath: "/prefix",
      pathPrefix: "/cdn/prefix",
    })
    const loaded = await loader.loadPage("/prefix/de/x")
    expect(requests).toEqual([
      "/cdn/prefix/page-data/de/x/page-data.json",
      "/cdn/prefix/page-data/de/404.html/page-data.json",
    ])
    expect(loaded?.page.path).toBe("/de/404.html")
    expect(loader.getResourceURLsForPathname("/prefix/de/x")).toEqual(requests)
    expect(findNotFoundPath("/prefix/de/x")).toBe("/de/404.html")
    expect(findNotFoundPath("/prefix/deutsch")).toBe("/404.html")
    expect(isNotFoundPageForUrl("/de/404.html", "/prefix/de")).toBe(true)
    // the section of the URL /de/x is /de only once the base path is removed
    await loader.loadPage("/prefix/x")
    expect(requests.slice(2)).toEqual([
      "/cdn/prefix/page-data/x/page-data.json",
      "/cdn/prefix/page-data/404.html/page-data.json",
    ])
  })

  it("handles malformed percent-encoding", async () => {
    const { loader, requests, findNotFoundPath } = await setup()
    const loaded = await loader.loadPage("/de/100%")
    expect(requests).toEqual([url("/de/100%"), url("/de/404.html")])
    expect(loaded?.page.path).toBe("/de/404.html")
    expect(findNotFoundPath("/de/100%")).toBe("/de/404.html")
    // decoded once: /de/%C3%BCber/ is in the section
    expect(findNotFoundPath("/de/%C3%BCber/")).toBe("/de/404.html")
  })

  it("production: matchPaths do not throw for paths with a literal %", async () => {
    const { findPath, grabMatchParams, loader, requests } = await setup({
      production: true,
      pages: ["/404.html", "/de/404.html", "/de/app/"],
      routes: [{ path: "/de/app/*", page: "/de/app/" }],
    })
    expect(findPath("/de/app/x")).toBe("/de/app/")
    expect(grabMatchParams("/de/app/x/y", "/de/app/*")).toEqual({ "*": "x/y" })
    expect(() => findPath("/de/app/100%")).not.toThrow()
    expect(grabMatchParams("/de/app/100%", "/de/app/*")).toEqual({})
    expect(() => findPath("/de/app/100%25")).not.toThrow()
    expect(() => grabMatchParams("/de/app/100%25", "/de/app/*")).not.toThrow()
    // a client-only route is a real page, not a 404
    const app = await loader.loadPage("/de/app/x")
    expect(requests).toEqual([url("/de/app")])
    expect(app?.notFound).toBe(false)
    expect(app?.page.path).toBe("/de/app/")
  })

  it("findNotFoundPath: the 404 page of the longest section containing the URL", async () => {
    const { findNotFoundPath } = await setup({
      entries: [
        { prefix: "/de/at", path: "/de/at/404.html" },
        { prefix: "/de", path: "/de/404.html", source: "/de/404/" },
      ],
    })
    expect(findNotFoundPath("/de?x#y")).toBe("/de/404.html")
    expect(findNotFoundPath("/de/")).toBe("/de/404.html")
    expect(findNotFoundPath("/de/a/b#c")).toBe("/de/404.html")
    expect(findNotFoundPath("/de/at")).toBe("/de/at/404.html")
    expect(findNotFoundPath("/de/at/x?y")).toBe("/de/at/404.html")
    expect(findNotFoundPath("/de/atx")).toBe("/de/404.html")
    expect(findNotFoundPath("/deutsch")).toBe("/404.html")
    expect(findNotFoundPath("/DE/x")).toBe("/404.html")
    expect(findNotFoundPath("/")).toBe("/404.html")
  })

  it("isNotFoundPagePath", async () => {
    const { isNotFoundPagePath } = await setup()
    for (const path of ["/de/404", "/de/404/", "/de/404.html", "/404.html"])
      expect(isNotFoundPagePath(path), path).toBe(true)
    for (const path of ["/de/about/", "/404/", "/404", "/de", "/fr/404.html", "", undefined])
      expect(isNotFoundPagePath(path), String(path)).toBe(false)
  })

  it("isNotFoundPageForUrl", async () => {
    const { isNotFoundPageForUrl } = await setup()
    expect(isNotFoundPageForUrl("/de/404.html", "/de/missing/")).toBe(true)
    expect(isNotFoundPageForUrl("/de/404/", "/de/missing/")).toBe(true)
    expect(isNotFoundPageForUrl("/de/404.html", "/de?x")).toBe(true)
    expect(isNotFoundPageForUrl("/404.html", "/de/missing/")).toBe(false)
    expect(isNotFoundPageForUrl("/404.html", "/deutsch/x")).toBe(true)
    expect(isNotFoundPageForUrl("/de/404.html", "/deutsch/x")).toBe(false)
    expect(isNotFoundPageForUrl("/de/about/", "/de/missing/")).toBe(false)
  })

  it("hasNotFoundSections", async () => {
    expect((await setup()).hasNotFoundSections()).toBe(true)
    expect((await setup({ entries: [] })).hasNotFoundSections()).toBe(false)
  })

  it("forgetNotFound drops what unknown URLs got, keeps real pages", async () => {
    const { loader, requests } = await setup({
      production: true,
      pages: ["/de/404.html", "/de/about/"],
    })
    const about = await loader.loadPage("/de/about/")
    expect((await loader.loadPage("/de/missing/"))?.notFound).toBe(true)
    expect(await loader.loadPage("/deutsch/x")).toBeNull()
    requests.length = 0

    loader.forgetNotFound()
    expect(loader.loadPageSync("/de/about/")).toBe(about)
    expect(loader.pageDb.has("/de/about")).toBe(true)
    expect(loader.loadPageSync("/de/missing/")).toBeUndefined()
    expect(loader.pageDb.has("/de/missing")).toBe(false)
    expect(loader.isPageNotFound("/de/missing/")).toBe(false)

    expect(await loader.loadPage("/de/about/")).toBe(about)
    expect(requests).toEqual([])
    // loaded again, the memoized 404 page-data is gone too
    expect((await loader.loadPage("/de/missing/"))?.page.path).toBe("/de/404.html")
    expect(requests).toEqual([url("/de/missing"), url("/de/404.html")])
    expect(await loader.loadPage("/deutsch/x")).toBeNull()
    expect(requests.slice(2)).toEqual([url("/deutsch/x"), url("/404.html")])
  })

  it("without notFoundPages: unknown URLs get /404.html as before", async () => {
    const { loader, requests, findNotFoundPath, isNotFoundPagePath, isNotFoundPageForUrl } =
      await setup({ entries: [] })
    const loaded = await loader.loadPage("/missing")
    expect(requests).toEqual([url("/missing"), url("/404.html")])
    expect(loaded?.notFound).toBe(true)
    expect(loaded?.page.path).toBe("/404.html")
    expect(loader.isPageNotFound("/missing")).toBe(true)
    expect(loader.getResourceURLsForPathname("/missing")).toEqual([
      url("/missing"),
      url("/404.html"),
    ])

    // /de/404.html is just a page
    const de = await loader.loadPage("/de/missing/")
    expect(requests.slice(2)).toEqual([url("/de/missing"), url("/404.html")])
    expect(de?.page.path).toBe("/404.html")
    expect(findNotFoundPath("/de/x")).toBe("/404.html")
    expect(isNotFoundPagePath("/404.html")).toBe(true)
    expect(isNotFoundPagePath("/de/404.html")).toBe(false)
    expect(isNotFoundPageForUrl("/404.html", "/de/x")).toBe(true)
    expect(isNotFoundPageForUrl("/de/404.html", "/de/x")).toBe(false)
  })
})

describe("gatsby-config prefetch", () => {
  afterEach(() => vi.restoreAllMocks())

  it("defaults to viewport and accepts viewport, intent, true and false", async () => {
    const { normalizeConfig } = await import("../src/node/config")
    const { reporter } = await import("../src/node/reporter")
    vi.spyOn(reporter, "panic").mockImplementation(((message: string) => {
      throw new Error(message)
    }) as any)
    expect(normalizeConfig({}).prefetch).toBe("viewport")
    expect(normalizeConfig({ prefetch: true }).prefetch).toBe("viewport")
    expect(normalizeConfig({ prefetch: "intent" }).prefetch).toBe("intent")
    expect(normalizeConfig({ prefetch: false }).prefetch).toBe(false)
    expect(() => normalizeConfig({ prefetch: "hover" })).toThrow(/"prefetch" in gatsby-config/)
  })
})

describe("page loader: client-only routes over many static pages (the list is in files)", () => {
  const url = (pagePath: string) => `/page-data/${pagePath}/page-data.json`
  const LISTS = ["/page-data/match-paths/index.json", "/page-data/match-paths/part.json"]

  async function setup({ lists = true } = {}) {
    vi.resetModules()
    vi.useFakeTimers()
    vi.doMock("virtual:goatly/async-requires", () => ({
      components: { "component---page": () => Promise.resolve({ default: () => null }) },
    }))
    vi.doMock("virtual:goatly/match-paths", () => ({
      default: { routes: [{ path: "/docs/*", page: "/docs/", covers: true }], pages: null },
    }))
    vi.doMock("virtual:goatly/not-found-pages", () => ({ default: [] }))
    vi.stubGlobal("__BASE_PATH__", "")
    vi.stubGlobal("__PATH_PREFIX__", "")
    vi.stubGlobal("navigator", {})
    vi.stubEnv("NODE_ENV", "production")
    const files: Record<string, unknown> = {
      [url("docs")]: { ...pageData("/docs/"), matchPath: "/docs/*" },
      [url("docs/a")]: pageData("/docs/a/"),
      [url("docs/b")]: pageData("/docs/b/"),
      "/chunk-map.json": {},
      ...(lists ? { [LISTS[0]!]: [["docs/a", "part"]], [LISTS[1]!]: ["docs/a", "docs/b"] } : {}),
    }
    const requests: string[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn(async (requested: string) => {
        requests.push(requested)
        return files[requested]
          ? Response.json(files[requested])
          : new Response("Not found", { status: 404 })
      }),
    )
    const mod = await import("../src/runtime/loader")
    const runBatches = async () => {
      for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(mod.PREFETCH_DELAY_MS)
    }
    return { ...mod, files, requests, runBatches }
  }

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it("loads static pages and the route's page, and the lists once", async () => {
    const { loader, findPath, requests } = await setup()
    expect((await loader.loadPage("/docs/a/"))?.page.path).toBe("/docs/a/")
    expect(requests).toEqual([...LISTS, url("docs/a")])
    expect((await loader.loadPage("/docs/x/"))?.page.path).toBe("/docs/")
    expect((await loader.loadPage("/docs/y/"))?.page.path).toBe("/docs/")
    expect((await loader.loadPage("/docs/b"))?.page.path).toBe("/docs/b/")
    expect(requests.slice(3)).toEqual([url("docs"), url("docs/b")])
    expect(loader.loadPageSync("/docs/x")?.page.matchPath).toBe("/docs/*")
    expect(findPath("/docs/x")).toBe("/docs/")
    expect(loader.getResourceURLsForPathname("/docs/x")).toEqual([url("docs")])
  })

  it("needs no list for the page of the document", async () => {
    const { loader, findPath, requests } = await setup()
    const resources = await loader.resourcesFromPageData({
      ...pageData("/docs/"),
      matchPath: "/docs/*",
    })
    expect(loader.loadPageSync("/docs/x")).toBeUndefined()
    loader.setPageResources("/docs/x", resources)
    expect(findPath("/docs/x")).toBe("/docs/")
    expect(await loader.loadPage("/docs/x")).toBe(resources)
    expect(requests).toEqual([])
  })

  it("prefetches the right pages, a page of several links once", async () => {
    const { loader, requests, runBatches } = await setup()
    for (const p of ["/docs/a/", "/docs/x/", "/docs/y/"]) loader.enqueue(p)
    await runBatches()
    expect(requests.filter((r) => r !== "/chunk-map.json").sort()).toEqual(
      [...LISTS, url("docs"), url("docs/a")].sort(),
    )
    const count = requests.length
    expect((await loader.loadPage("/docs/z/"))?.page.path).toBe("/docs/")
    expect((await loader.loadPage("/docs/a/"))?.page.path).toBe("/docs/a/")
    loader.enqueue("/docs/w/")
    await runBatches()
    expect(requests).toHaveLength(count)
  })

  it("uses what a later batch prefetched, when its lookup was done by an earlier one", async () => {
    const { loader, requests, runBatches } = await setup()
    // (more links than a batch has)
    for (const p of ["/docs/a/", "/docs/b/", "/1", "/2", "/docs/x/", "/docs/y/"]) loader.enqueue(p)
    await runBatches()
    const count = requests.length
    expect((await loader.loadPage("/docs/x/"))?.page.path).toBe("/docs/")
    expect(requests).toHaveLength(count)
  })

  it("prefetches nothing for a link that was hidden during the lookup, but can do so later", async () => {
    const { loader, requests, runBatches, PREFETCH_DELAY_MS } = await setup()
    const fetchMock = globalThis.fetch as any
    const respond = fetchMock.getMockImplementation()
    fetchMock.mockImplementation(async (requested: string) => {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      return respond(requested)
    })
    const link = loader.enqueue("/docs/x/")
    await vi.advanceTimersByTimeAsync(PREFETCH_DELAY_MS + 100)
    link.abort()
    await runBatches()
    expect(requests).toEqual(LISTS)
    loader.enqueue("/docs/x/")
    await runBatches()
    expect(requests).toContain(url("docs"))
  })

  it("without the lists: a page is found by its page-data, another URL has no answer yet", async () => {
    const { loader, files, resolvePath, requests } = await setup({ lists: false })
    expect((await loader.loadPage("/docs/a/"))?.page.path).toBe("/docs/a/")
    // (null: navigation loads the document from the server)
    expect(await loader.loadPage("/docs/x/")).toBeNull()
    // the server answered with a 404 page: it is the route's
    expect(await resolvePath("/docs/y/", true)).toBe(true)
    expect((await loader.loadPage("/docs/y/"))?.page.path).toBe("/docs/")
    // the failure isn't kept
    files[LISTS[0]!] = [["docs/a", "part"]]
    files[LISTS[1]!] = ["docs/a", "docs/b"]
    expect((await loader.loadPage("/docs/x/"))?.page.path).toBe("/docs/")
    expect(requests.at(-1)).toBe(LISTS[1])
  })
})
