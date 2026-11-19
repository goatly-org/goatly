import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("virtual:little-gatsby/async-requires", () => ({
  components: { "component---page": () => Promise.resolve({ default: () => null }) },
}))
vi.mock("virtual:little-gatsby/match-paths", () => ({ default: [] }))
vi.mock("virtual:little-gatsby/not-found-pages", () => ({ default: [] }))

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
