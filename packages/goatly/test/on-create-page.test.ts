import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { actionsFor, freshState } from "./helpers"
import { normalizeConfig } from "../src/node/config"
import { createProd404Plugin } from "../src/node/internal-plugins/data-bridge"
import { cascadeIdle, pageRunsInProgress, waitForCascade } from "../src/node/api-runner"
import { getActionsForApi } from "../src/node/actions"
import { store } from "../src/node/redux"
import type { FlattenedPlugin } from "../src/node/types"

let component: string
beforeAll(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-on-create-page-"))
  component = path.join(dir, "page.tsx")
  fs.writeFileSync(component, "export default () => null")
})

/** prod-404-500 first (like bootstrap's internalPluginsBefore), then `plugins` */
function setup(plugins: Partial<FlattenedPlugin>[] = [], config: Record<string, any> = {}) {
  const prod = createProd404Plugin().module
  const prodCalls = vi.spyOn(prod, "onCreatePage")
  freshState([{ name: "prod-404-500", module: prod }, ...plugins])
  store.dispatch({ type: "SET_SITE_CONFIG", payload: normalizeConfig(config) })
  return prodCalls
}

const create = (pagePath: string, extra: Record<string, unknown> = {}) =>
  actionsFor("site", "createPages").createPage({ path: pagePath, component, ...extra })
const paths = () => [...store.getState().pages.keys()].sort()

describe("onCreatePage", () => {
  it("skips the API run when only prod-404-500 implements it and the page isn't its", async () => {
    const prodCalls = setup()
    create("/blog/a/")
    // (no run was started: nothing to wait for, right after createPage)
    expect(cascadeIdle()).toBe(true)
    expect(prodCalls).not.toHaveBeenCalled()
    create("/404/")
    expect(cascadeIdle()).toBe(false)
    await waitForCascade()
    expect(prodCalls).toHaveBeenCalledTimes(1)
    expect(paths()).toEqual(["/404.html", "/404/", "/blog/a/"])
  })

  it("prod-404-500 still mirrors /404/ and /500/, also when the .html page exists", async () => {
    const prodCalls = setup()
    create("/404/", { context: { a: 1 } })
    create("/500/")
    await waitForCascade()
    expect(paths()).toEqual(["/404.html", "/404/", "/500.html", "/500/"])
    expect(store.getState().pages.get("/404.html")!.context).toEqual({ a: 1 })
    // (its own /404.html and /500.html don't reach it: pluginSource)
    expect(prodCalls.mock.calls.map(([args]: any) => args.page.path)).toEqual(["/404/", "/500/"])
    // an existing /404.html: still called (it decides); its own copy follows the page, as in Gatsby
    create("/404/", { context: { a: 2 } })
    await waitForCascade()
    expect(prodCalls).toHaveBeenCalledTimes(3)
    expect(store.getState().pages.get("/404.html")!.context).toEqual({ a: 2 })
    // the site's /404.html stays
    create("/404.html", { context: { site: true } })
    create("/404/", { context: { a: 3 } })
    await waitForCascade()
    expect(prodCalls).toHaveBeenCalledTimes(4)
    expect(store.getState().pages.get("/404.html")!.context).toEqual({ site: true })
  })

  it("prod-404-500 copies /404/ again when a plugin replaces it in onCreatePage", async () => {
    // the CMS design system's gatsby-node: deletePage(/404/), then createPage(/404/) with the MDX
    // content of the page and its id in the context; /404.html must get both, as in Gatsby
    setup([
      {
        name: "replacer",
        module: {
          onCreatePage: ({ page, actions }: any) => {
            if (page.path !== "/404/" || page.context.id) return
            actions.deletePage(page)
            actions.createPage({
              path: page.path,
              component: `${page.component}?__contentFilePath=/content/404.mdx`,
              context: { id: "mdx" },
            })
          },
        },
      },
    ])
    create("/404/")
    await waitForCascade()
    expect(paths()).toEqual(["/404.html", "/404/"])
    const notFound = store.getState().pages.get("/404/")!
    const html = store.getState().pages.get("/404.html")!
    expect(notFound.component).toMatch(/\?__contentFilePath=\/content\/404\.mdx$/)
    expect(html.component).toBe(notFound.component)
    expect(html.context).toEqual({ id: "mdx" })
    expect(pageRunsInProgress()).toBe(0)
  })

  it("prod-404-500 still makes the sections' copies with notFoundPages", async () => {
    const prodCalls = setup([], { notFoundPages: { "/de": "/de/404/", "/de-at": "/de/404/" } })
    create("/de/about/")
    expect(cascadeIdle()).toBe(true)
    create("/de/404/", { context: { lang: "de" } })
    await waitForCascade()
    expect(paths()).toEqual(["/de-at/404.html", "/de/404.html", "/de/404/", "/de/about/"])
    expect(prodCalls).toHaveBeenCalledTimes(1)
  })

  it("other plugins still get every page in order, prod-404-500 only its own", async () => {
    const seen: string[] = []
    const order: string[] = []
    const prodCalls = setup([
      {
        name: "first",
        module: {
          onCreatePage: ({ page, actions, reporter, cache, traceId }: any) => {
            seen.push(page.path)
            order.push(`first ${page.path}`)
            expect(typeof actions.createPage).toBe("function")
            expect(reporter.pluginName).toBe("first")
            expect(cache.name).toBe("first")
            expect(traceId).toBe("t1")
          },
        },
      },
      {
        name: "second",
        module: { onCreatePage: ({ page }: any) => void order.push(`second ${page.path}`) },
      },
    ])
    const { createPage } = getActionsForApi("createPages", { name: "site" }, { traceId: "t1" })
    for (const p of ["/a/", "/404/", "/b/"]) createPage({ path: p, component })
    expect(cascadeIdle()).toBe(false)
    await waitForCascade("t1")
    // (/404.html is prod-404-500's copy of /404/; the runs of different pages interleave)
    expect(seen.sort()).toEqual(["/404.html", "/404/", "/a/", "/b/"])
    for (const p of seen) {
      const first = order.indexOf(`first ${p}`)
      expect(first).toBeGreaterThanOrEqual(0)
      expect(order.indexOf(`second ${p}`)).toBeGreaterThan(first)
    }
    expect(order).toHaveLength(8)
    expect(prodCalls.mock.calls.map(([args]: any) => args.page.path)).toEqual(["/404/"])
  })

  it("a page deleted by an earlier plugin reaches no later one", async () => {
    const later = vi.fn()
    setup([
      {
        name: "deleter",
        module: { onCreatePage: ({ page, actions }: any) => actions.deletePage(page) },
      },
      { name: "later", module: { onCreatePage: later } },
    ])
    create("/404/")
    await waitForCascade()
    expect(later).not.toHaveBeenCalled()
    // (prod-404-500 ran first: its copy reached both)
    expect(paths()).toEqual([])
  })

  it("a page that a plugin replaces at the same path reaches the later plugins once, as the new page", async () => {
    // gatsby-plugin-i18n: deletePage(page), then createPage with the same path and more context
    const calls: string[] = []
    const record = (name: string) => ({
      name,
      module: {
        onCreatePage: ({ page }: any) => void calls.push(`${name} ${JSON.stringify(page.context)}`),
      },
    })
    const replacer = (wait: boolean) => ({
      name: "replacer",
      module: {
        onCreatePage: async ({ page, actions }: any) => {
          if (wait) await new Promise((resolve) => setTimeout(resolve, 5))
          actions.deletePage(page)
          actions.createPage({ ...page, context: { ...page.context, langKey: "en" } })
        },
      },
    })
    for (const wait of [false, true]) {
      calls.length = 0
      setup([record("earlier"), replacer(wait), record("later")])
      create("/a/")
      await waitForCascade()
      // (the new page is the replacer's: it goes to all the others, the earlier one included)
      expect(calls).toEqual(["earlier {}", 'earlier {"langKey":"en"}', 'later {"langKey":"en"}'])
      expect(store.getState().pages.get("/a/")!.context).toEqual({ langKey: "en" })
      expect(cascadeIdle()).toBe(true)
    }
  })

  it("a page that a plugin creates again without deleting it still reaches the later plugins, like Gatsby", async () => {
    const later: unknown[] = []
    setup([
      {
        name: "updater",
        module: {
          onCreatePage: ({ page, actions }: any) =>
            actions.createPage({ ...page, context: { ...page.context, house: "Gryffindor" } }),
        },
      },
      { name: "later", module: { onCreatePage: ({ page }: any) => void later.push(page.context) } },
    ])
    create("/a/")
    await waitForCascade()
    expect(later).toEqual([{ house: "Gryffindor" }, {}])
  })

  it("deleting another page, or a page whose run has ended, stops no run", async () => {
    const later: string[] = []
    setup([
      {
        name: "deleter",
        module: {
          onCreatePage: ({ page, actions }: any) => {
            if (page.path === "/b/") actions.deletePage({ path: "/a/" })
          },
        },
      },
      { name: "later", module: { onCreatePage: ({ page }: any) => void later.push(page.path) } },
    ])
    create("/a/")
    await waitForCascade()
    create("/b/")
    await waitForCascade()
    // /a/ is created again after it was deleted: a run of its own, which nothing stops
    create("/a/")
    await waitForCascade()
    expect(later).toEqual(["/a/", "/b/", "/a/"])
  })

  it("a plugin that moves the page it gets (assigns page.path) ends the page's run", async () => {
    // gatsby-plugin-remove-trailing-slashes: the path is changed on the page object the run has
    const later: string[] = []
    const mover = {
      name: "mover",
      module: {
        onCreatePage: ({ page, actions }: any) => {
          if (!page.path.endsWith("/")) return
          const oldPage = { ...page }
          page.path = page.path.slice(0, -1)
          actions.deletePage(oldPage)
          actions.createPage(page)
        },
      },
    }
    setup(
      [
        mover,
        { name: "later", module: { onCreatePage: ({ page }: any) => void later.push(page.path) } },
      ],
      { trailingSlash: "ignore" },
    )
    const before = pageRunsInProgress()
    for (const round of [1, 2]) {
      create("/a/")
      create("/b/")
      await waitForCascade()
      expect(cascadeIdle()).toBe(true)
      // the runs of /a/ and /b/ stopped where they were deleted, and none is left behind
      expect([round, later]).toEqual([round, ["/a", "/b"]])
      expect(pageRunsInProgress()).toBe(before)
      later.length = 0
    }
  })

  it("a page doesn't reach the plugin that created it (pluginSource)", async () => {
    const calls: string[] = []
    setup([
      {
        name: "creator",
        module: {
          onCreatePage: ({ page, actions }: any) => {
            calls.push(page.path)
            if (page.path === "/x/") actions.createPage({ path: "/x-copy/", component })
          },
        },
      },
    ])
    create("/x/")
    await waitForCascade()
    expect(calls).toEqual(["/x/"])
    expect(paths()).toEqual(["/x-copy/", "/x/"])
  })

  it("new plugins (a new flattenedPlugins array) are seen right away", async () => {
    const calls: string[] = []
    setup()
    create("/a/")
    expect(cascadeIdle()).toBe(true)
    const plugins = store.getState().flattenedPlugins
    store.dispatch({
      type: "SET_SITE_FLATTENED_PLUGINS",
      payload: [
        ...plugins,
        {
          ...plugins[0]!,
          id: "p1",
          name: "late",
          module: { onCreatePage: ({ page }: any) => void calls.push(page.path) },
        },
      ],
    })
    create("/b/")
    await waitForCascade()
    expect(calls).toEqual(["/b/"])
  })
})
