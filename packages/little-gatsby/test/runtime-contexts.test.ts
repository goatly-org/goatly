import fs from "node:fs"
import path from "node:path"
import { createElement, useContext, type ReactNode } from "react"
import { renderToString } from "react-dom/server"
import { beforeAll, describe, expect, it, vi } from "vitest"

vi.mock("virtual:little-gatsby/renderer", () => ({ headMode: "hoist" }))
vi.mock("virtual:little-gatsby/async-requires", () => ({ components: {} }))
vi.mock("virtual:little-gatsby/match-paths", () => ({ default: [] }))
vi.mock("virtual:little-gatsby/not-found-pages", () => ({ default: [] }))

// (defined by Vite in real builds)
vi.stubGlobal("__BASE_PATH__", "")
vi.stubGlobal("__PATH_PREFIX__", "")

const app = await import("../src/runtime/app")
const { createApiRunner, ApiRunnerContext } = await import("../src/runtime/api-runner")
const { StaticQueryContext, StaticQueryUsageContext, useStaticQuery } =
  await import("../src/runtime/static-query")
const { HtmlAttributeCollectorContext, HtmlAttributes, createHtmlAttributeCollector } =
  await import("../src/runtime/head-tags")
const { LocationContext } = await import("../src/runtime/router")

const location = (pathname: string, key = pathname) => ({
  pathname,
  search: "",
  hash: "",
  href: pathname,
  origin: "",
  protocol: "",
  host: "",
  hostname: "",
  port: "",
  state: null,
  key,
})

function resources(component: any, head?: any): any {
  return {
    page: {
      path: "/a/",
      matchPath: undefined,
      componentChunkName: "c",
      webpackCompilationHash: "",
    },
    json: { data: {}, pageContext: {} },
    component,
    head,
    staticQueryHashes: [],
  }
}

/** a runner whose wrapRootElement wraps the root in `wrap` */
function runnerWith(wrap: (element: ReactNode) => ReactNode, onWrap = () => {}) {
  return createApiRunner([
    {
      name: "test-plugin",
      options: {},
      plugin: {
        wrapRootElement: ({ element }: { element: ReactNode }) => {
          onWrap()
          return wrap(element)
        },
      },
    },
  ])
}

describe("runtime contexts", () => {
  it("does not provide a new StaticQueryContext value per render (its stable default reaches wrapRootElement)", () => {
    const seen: unknown[] = []
    function Probe({ children }: { children?: ReactNode }) {
      seen.push(useContext(StaticQueryContext))
      return children
    }
    const runner = runnerWith((element) => createElement(Probe, null, element))
    const pageResources = resources(() => "page")
    renderToString(createElement(app.AppRoot, { location: location("/a/"), pageResources, runner }))
    renderToString(createElement(app.AppRoot, { location: location("/b/"), pageResources, runner }))
    expect(seen).toHaveLength(2)
    expect(seen[0]).toBe(seen[1])
    expect(Object.isFrozen(seen[0])).toBe(true)
  })

  it("collects static query hashes and <html> attributes of the body and the Head into the same sinks", () => {
    let wrapCalls = 0
    const runner = runnerWith(
      (element) => element,
      () => wrapCalls++,
    )
    function Page() {
      useStaticQuery({ hash: "body-hash", data: {} })
      return "page"
    }
    function Head() {
      const data = useStaticQuery<{ title: string }>({ hash: "head-hash", data: { title: "T" } })
      return [
        createElement(HtmlAttributes, { lang: "de", key: "html" }),
        createElement("title", { key: "title" }, data.title),
      ]
    }
    const pageResources = resources(Page, Head)
    const ssr = {
      staticQueryUsage: new Set<string>(["seeded"]),
      htmlAttributes: createHtmlAttributeCollector(),
    }
    const loc = location("/a/")
    renderToString(
      createElement(app.Root, { initial: { location: loc, pageResources }, runner, ssr }),
    )
    expect(wrapCalls).toBe(1)
    expect([...ssr.staticQueryUsage].sort()).toEqual(["body-hash", "head-hash", "seeded"])
    expect(ssr.htmlAttributes.html).toEqual({ lang: "de" })

    // portal head mode renders the Head export on its own – into the same sinks
    const headOnly = {
      staticQueryUsage: new Set<string>(),
      htmlAttributes: createHtmlAttributeCollector(),
    }
    renderToString(
      createElement(app.HeadRoot, { location: loc, pageResources, runner, ssr: headOnly }),
    )
    expect([...headOnly.staticQueryUsage]).toEqual(["head-hash"])
    expect(headOnly.htmlAttributes.html).toEqual({ lang: "de" })
  })

  it("provides null collectors, the runner and the location without `ssr` (the browser's root)", () => {
    let probed: Record<string, unknown> = {}
    function Page() {
      probed = {
        usage: useContext(StaticQueryUsageContext),
        collector: useContext(HtmlAttributeCollectorContext),
        runner: useContext(ApiRunnerContext),
        pathname: useContext(LocationContext).location.pathname,
      }
      return "page"
    }
    const runner = runnerWith((element) => element)
    const html = renderToString(
      createElement(app.Root, {
        initial: { location: location("/a/"), pageResources: resources(Page) },
        runner,
      }),
    )
    expect(html).toContain("page")
    expect(probed).toEqual({ usage: null, collector: null, runner, pathname: "/a/" })
  })

  it("lets a StaticQueryContext provider around the root (and an inner one over it) supply uncompiled queries", () => {
    function Page() {
      return useStaticQuery<string>("123")
    }
    const pageResources = resources(Page)
    const outer = { "123": { data: "outer" } }
    const plain = runnerWith((element) => element)
    const render = (runner: ReturnType<typeof createApiRunner>) =>
      renderToString(
        createElement(
          StaticQueryContext.Provider,
          { value: outer },
          createElement(app.AppRoot, { location: location("/a/"), pageResources, runner }),
        ),
      )
    expect(render(plain)).toContain("outer")
    const inner = runnerWith((element) =>
      createElement(StaticQueryContext.Provider, { value: { "123": { data: "inner" } } }, element),
    )
    expect(render(inner)).toContain("inner")
    expect(() =>
      renderToString(
        createElement(app.AppRoot, { location: location("/a/"), pageResources, runner: plain }),
      ),
    ).toThrow(/could not be fetched/)
  })

  it("keeps re-exporting the same ApiRunnerContext from runtime/app", () => {
    expect(app.ApiRunnerContext).toBe(ApiRunnerContext)
  })
})

describe("runtime import graph", () => {
  const runtimeDir = path.resolve(import.meta.dirname, "../src/runtime")
  let graph: Map<string, string[]>

  beforeAll(() => {
    graph = new Map()
    const resolve = (from: string, spec: string) => {
      const base = path.resolve(path.dirname(from), spec)
      for (const candidate of [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        `${base}/index.ts`,
        `${base}/index.tsx`,
      ])
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
      return undefined
    }
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(file)
        else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
          const source = fs.readFileSync(file, "utf8")
          const specs = [
            ...source.matchAll(/(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g),
          ].map((m) => m[1]!)
          graph.set(
            file,
            specs.map((s) => resolve(file, s)).filter((f): f is string => !!f),
          )
        }
      }
    }
    walk(runtimeDir)
  })

  const rel = (file: string) => path.relative(runtimeDir, file)

  it("only the server and browser entries import the app root", () => {
    const importers = [...graph]
      .filter(([, deps]) => deps.includes(path.join(runtimeDir, "app.tsx")))
      .map(([file]) => rel(file))
      .sort()
    expect(importers).toEqual(["client.tsx", "ssr.tsx"])
  })

  it("the public `gatsby` entry does not load the app root (head sync, react-dom, renderer)", () => {
    const reachable = new Set<string>()
    const visit = (file: string) => {
      if (reachable.has(file)) return
      reachable.add(file)
      for (const dep of graph.get(file) ?? []) visit(dep)
    }
    visit(path.join(runtimeDir, "index.ts"))
    const names = [...reachable].map(rel)
    expect(names).not.toContain("app.tsx")
    expect(names).not.toContain("head-sync.tsx")
  })
})
