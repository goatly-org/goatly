import {
  createContext,
  createElement as h,
  lazy,
  Suspense,
  use,
  useContext,
  useState,
} from "@tanstack/redact"
import {
  BOUNDARY_REVEAL_RUNTIME,
  renderToPipeableStream,
  renderToString,
} from "@tanstack/redact/server"
import { describe, expect, it } from "vitest"
import { spliceSuspenseBoundaries } from "../src/runtime/suspense-splice"

/** Redact's streamed output once every boundary is done */
function stream(element: any): Promise<string> {
  return new Promise((resolve, reject) => {
    const parts: string[] = []
    const { pipe } = renderToPipeableStream(element, { onShellError: reject })
    pipe({
      write: (chunk: string) => void parts.push(chunk),
      end: () => resolve(parts.join("")),
      destroy: reject,
    })
  })
}

const later = <T>(value: T, ms = 5) => new Promise<T>((r) => setTimeout(() => r(value), ms))
const splice = (html: string) => spliceSuspenseBoundaries(html, BOUNDARY_REVEAL_RUNTIME)

describe("spliceSuspenseBoundaries", () => {
  it("puts lazy content in place of the fallback", async () => {
    const Panel = lazy(() => later({ default: () => h("p", { id: "panel" }, "Panel ", 1) }))
    const html = await stream(
      h(
        "main",
        null,
        h("h1", null, "Lazy"),
        h(Suspense, { fallback: h("i", null, "…") }, h(Panel)),
      ),
    )
    expect(html).toContain('<div hidden id="S:0">')
    const out = splice(html)!
    expect(out.html).toBe(
      '<main><h1>Lazy</h1><!--$0--><p id="panel">Panel <!-- -->1</p><!--/$--></main>',
    )
    expect(out.head).toBe("")
  })

  it("resolves nested boundaries and keeps fallbacks that contain boundaries apart", async () => {
    const Inner = lazy(() => later({ default: () => h("b", null, "inner") }, 10))
    const Outer = lazy(() =>
      later({
        default: () =>
          h(
            "section",
            null,
            "outer",
            h(Suspense, { fallback: h("span", null, "inner…") }, h(Inner)),
          ),
      }),
    )
    const fallback = h("div", null, h(Suspense, { fallback: null }, h("em", null, "static")))
    const html = await stream(h("main", null, h(Suspense, { fallback }, h(Outer))))
    const out = splice(html)!
    expect(out.html).toMatch(
      /^<main><!--\$0--><section>outer<!--\$\d+--><b>inner<\/b><!--\/\$--><\/section><!--\/\$--><\/main>$/,
    )
    expect(out.html).not.toContain("…")
    expect(out.html).not.toContain("static")
  })

  it("keeps the state of the boundary's ancestors (a cache created in useState)", async () => {
    let caches = 0
    const CacheContext = createContext<Map<string, Promise<string>> | null>(null)
    function Data() {
      const cache = useContext(CacheContext)!
      if (!cache.has("k")) cache.set("k", later("from the cache"))
      return h("p", null, use(cache.get("k")!))
    }
    function Page() {
      const [cache] = useState(() => (caches++, new Map()))
      return h(
        CacheContext.Provider,
        { value: cache },
        h("main", null, h(Suspense, { fallback: h("i", null, "loading") }, h(Data))),
      )
    }
    const out = splice(await stream(h(Page)))!
    expect(out.html).toBe("<main><!--$0--><p>from the cache</p><!--/$--></main>")
    expect(caches).toBe(1)
  })

  it("collects the stylesheets and hints of boundaries that suspended for <head>", async () => {
    const Styled = lazy(() =>
      later({
        default: () =>
          h(
            "div",
            null,
            h("link", { rel: "stylesheet", href: "/late.css", precedence: "default" }),
            "styled",
          ),
      }),
    )
    const html = await stream(h("main", null, h(Suspense, { fallback: "…" }, h(Styled))))
    const out = splice(html)!
    expect(out.html).toBe("<main><!--$0--><div>styled</div><!--/$--></main>")
    expect(out.head).toContain('href="/late.css"')
    expect(out.head).toContain('data-precedence="default"')
    expect(out.head).not.toContain("$RL")
  })

  it('applies styles found late (no media="not all") and writes stylesheets once', async () => {
    const Late = lazy(() =>
      later({
        default: () =>
          h(
            "div",
            null,
            h("style", { href: "late", precedence: "default" }, ".late{color:red}"),
            h("link", { rel: "stylesheet", href: "/a.css", precedence: "default" }),
            "late",
          ),
      }),
    )
    const html = await stream(
      h(
        "main",
        null,
        h("link", { rel: "stylesheet", href: "/a.css", precedence: "default" }),
        h(Suspense, { fallback: "…" }, h(Late)),
      ),
    )
    const out = splice(html)!
    expect(out.head).toContain(".late{color:red}")
    expect(out.head).not.toContain('media="not all"')
    // /a.css is in the shell already
    expect((out.html + out.head).match(/rel="stylesheet" href="\/a.css"/g)).toHaveLength(1)
  })

  it("reads the reveal scripts of content with inline styles", async () => {
    const style = h("style", { href: "late", precedence: "default" }, ".late{color:red}")
    const sheet = h("link", { rel: "stylesheet", href: "/b.css", precedence: "default" })
    for (const [resources, script] of [
      [[style], "$RC(0,1)"],
      [[style, sheet], '$RL(0,[["/b.css","default"]],1)'],
    ] as const) {
      const Late = lazy(() => later({ default: () => h("div", null, ...resources, "late") }))
      const html = await stream(h("main", null, h(Suspense, { fallback: "…" }, h(Late))))
      expect(html).toContain(`<script>${script}</script>`)
      const out = splice(html)!
      expect(out.html).toBe("<main><!--$0--><div>late</div><!--/$--></main>")
      expect(out.head).toContain(".late{color:red}")
      expect(out.head.includes('href="/b.css"')).toBe(resources.length === 2)
    }
  })

  it("skips a boundary of a fallback that was replaced before it resolved (like $RC)", async () => {
    const Spinner = lazy(() => later({ default: () => h("i", null, "spinning") }, 30))
    const Content = lazy(() => later({ default: () => h("p", null, "content") }, 5))
    const fallback = h("div", null, h(Suspense, { fallback: null }, h(Spinner)))
    const out = splice(await stream(h("main", null, h(Suspense, { fallback }, h(Content)))))!
    expect(out.html).toBe("<main><!--$0--><p>content</p><!--/$--></main>")
  })

  it("marks boundaries that failed like Redact's runtime ($RB)", async () => {
    const Broken = lazy(() => later(null as any).then(() => Promise.reject(new Error("nope"))))
    const html = await new Promise<string>((resolve, reject) => {
      const parts: string[] = []
      const { pipe } = renderToPipeableStream(
        h("main", null, h(Suspense, { fallback: h("i", null, "fallback") }, h(Broken))) as any,
        { onShellError: reject, onError: () => {} },
      )
      pipe({
        write: (c: string) => void parts.push(c),
        end: () => resolve(parts.join("")),
        destroy: reject,
      })
    })
    expect(splice(html)!.html).toBe("<main><!--$E0--><div><i>fallback</i></div><!--/$--></main>")
  })

  it("returns undefined for output of another form", () => {
    expect(splice("<main>no boundaries</main>")).toBeUndefined()
    const runtime = `<script>${BOUNDARY_REVEAL_RUNTIME}</script>`
    expect(splice(`<main></main>${runtime}<div hidden id="S:0">x</div>`)).toBeUndefined()
    // content of a boundary that is not in the document (any more) is skipped, like $RC does
    expect(
      splice(`<main></main>${runtime}<div hidden id="S:7">x</div><script>$RC(7)</script>`),
    ).toEqual({ html: "<main></main>", head: "" })
  })
})

describe("renderToString (replaceRenderer)", () => {
  it("makes boundaries that suspended client-rendered, like React's renderToString", () => {
    const Pending = lazy(() => new Promise<never>(() => {}))
    const html = renderToString(
      h(
        "main",
        null,
        h(Suspense, { fallback: h("div", null, h("i", null, "loading")) }, h(Pending)),
        h(Suspense, { fallback: "x" }, h("b", null, "done")),
      ) as any,
    )
    expect(html).toBe(
      "<main><!--$E0--><div><i>loading</i></div><!--/$--><!--$1--><b>done</b><!--/$--></main>",
    )
  })
})
