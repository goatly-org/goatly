import {
  cloneElement,
  createElement as h,
  Fragment,
  isValidElement,
  lazy,
  Suspense,
  use,
  useId,
  type ReactNode,
} from "react"
import { preload } from "react-dom"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"
import DefaultHtml, { type HtmlProps } from "../src/runtime/default-html"
import { renderDefaultDocument } from "../src/runtime/renderers/document-template"
import { renderBody, renderBodySync } from "../src/runtime/renderers/react-server"
import { redirectTo } from "../src/runtime/router"

const react = (props: HtmlProps) => renderToStaticMarkup(h(DefaultHtml, props))

/** what core passes to the default html.js for a page (runtime/ssr.tsx) */
const pageDocument = (): HtmlProps => ({
  htmlAttributes: { lang: "en" },
  bodyAttributes: {},
  headComponents: [
    h("link", { rel: "stylesheet", href: "/assets/app-1.css", key: "css" }),
    h("style", {
      "data-href": "/assets/inline.css",
      "data-identity": "gatsby-global-css",
      dangerouslySetInnerHTML: { __html: "a>b{color:red}" },
      key: "inline",
    }),
    h("meta", { name: "generator", content: "little-gatsby 0.1.0", key: "generator" }),
    h("meta", { name: "__little_gatsby_head__", key: "__little_gatsby_head__" }),
    h("noscript", { id: "__little_gatsby_head_rest__", key: "rest" }),
    h("link", { rel: "modulepreload", href: "/assets/post-2.js", crossOrigin: "", key: "mp" }),
    h("link", {
      rel: "preload",
      href: "/page-data/a/page-data.json",
      as: "fetch",
      crossOrigin: "anonymous",
      key: "page-data",
    }),
  ],
  preBodyComponents: [],
  body: '<div id="gatsby-focus-wrapper"><main>x &amp; y</main></div>',
  postBodyComponents: [
    h("script", {
      id: "gatsby-script-loader",
      dangerouslySetInnerHTML: { __html: 'window.pagePath="/a/";' },
      key: "loader",
    }),
    h("script", { type: "module", src: "/assets/app-3.js", crossOrigin: "", key: "app" }),
  ],
})

describe("renderDefaultDocument (react-dom 19)", () => {
  it("writes the document of a page as React does", () => {
    const props = pageDocument()
    const html = renderDefaultDocument(props)
    expect(html).not.toBeNull()
    expect(html).toBe(react(props))
  })

  it("writes what plugins usually add as React does", () => {
    const props = pageDocument()
    props.htmlAttributes = { lang: "de", className: "dark", "data-theme": `a "b" & c` }
    props.bodyAttributes = { className: "page", id: 3 }
    props.headComponents!.push(
      h("link", { rel: "sitemap", type: "application/xml", href: "/sitemap-index.xml", key: 1 }),
      h("link", {
        rel: "icon",
        href: "/favicon-32x32.png",
        type: "image/png",
        sizes: "32x32",
        key: 2,
      }),
      h("link", {
        rel: "manifest",
        href: "/manifest.webmanifest",
        crossOrigin: "anonymous",
        key: 3,
      }),
      h("meta", { name: "theme-color", content: "#663399", key: 4 }),
      h("meta", { property: "og:title", content: "It's <b>", key: 5 }),
      h("meta", { httpEquiv: "refresh", content: 5, key: 6 }),
      h("script", { async: true, dangerouslySetInnerHTML: { __html: "gtag('js')" }, key: 7 }),
      h("script", { defer: true, noModule: true, src: "/legacy.js", nonce: "n", key: 8 }),
      h("style", { "data-styled": "", "data-styled-version": "6", key: 9 }),
    )
    props.preBodyComponents = [h("noscript", { key: "n", id: "pre" })]
    const html = renderDefaultDocument(props)
    expect(html).not.toBeNull()
    expect(html).toBe(react(props))
  })

  const Component = () => h("meta", { name: "c" })
  it.each<[string, (props: HtmlProps) => void]>([
    ["a component element", (p) => p.headComponents!.push(h(Component))],
    ["a fragment", (p) => p.headComponents!.push(h(Fragment, null, h("meta", { name: "x" })))],
    ["text", (p) => p.headComponents!.push("text")],
    ["a <title>", (p) => p.headComponents!.push(h("title", null, "T"))],
    ["a charset meta", (p) => p.headComponents!.push(h("meta", { charSet: "utf-8" }))],
    [
      "a viewport meta",
      (p) => p.headComponents!.push(h("meta", { name: "viewport", content: "x" })),
    ],
    ["an async script", (p) => p.headComponents!.push(h("script", { async: true, src: "/a.js" }))],
    [
      "a stylesheet with a precedence",
      (p) =>
        p.headComponents!.push(h("link", { rel: "stylesheet", href: "/b.css", precedence: "x" })),
    ],
    [
      "a style with a precedence",
      (p) => p.headComponents!.push(h("style", { precedence: "x", href: "s" })),
    ],
    ["a style object", (p) => (p.htmlAttributes = { style: { color: "red" } })],
    ["an event handler", (p) => (p.bodyAttributes = { onClick: "x" })],
    [
      "an unknown attribute",
      (p) => p.headComponents!.push(h("meta", { name: "x", itemProp: "y" })),
    ],
    ["children", (p) => p.headComponents!.push(h("script", null, '{"a":1}'))],
    ["a meta in the body", (p) => p.postBodyComponents!.push(h("meta", { name: "x" }))],
    [
      "a javascript: URL",
      (p) => p.headComponents!.push(h("link", { rel: "x", href: "javascript:x" })),
    ],
    ["an empty href", (p) => p.headComponents!.push(h("link", { rel: "x", href: "" }))],
    ["a boolean data attribute", (p) => p.headComponents!.push(h("meta", { "data-x": true }))],
    ["an element of another tag", (p) => p.postBodyComponents!.push(h("div", { id: "portal" }))],
  ])("leaves %s to React", (_, change) => {
    const props = pageDocument()
    change(props)
    expect(renderDefaultDocument(props)).toBeNull()
  })

  // a differential test against react-dom 19 with random documents (fixed seeds)
  const weird = ["a", "x&y", 'q"t', "it's", "<b>", "a>b", "", "ü€😀", "  sp  ", "/x?y=1&z=2"]
  const headPool: Array<(w: () => string) => ReactNode> = [
    () => h("meta", { name: "generator", content: "little-gatsby 0.1.0" }),
    (w) => h("meta", { name: w() || "d", content: w() }),
    (w) => h("meta", { property: "og:title", content: w() }),
    () => h("meta", { name: "__little_gatsby_head__" }),
    () => h("meta", { charSet: "utf-8" }),
    () => h("meta", { name: "viewport", content: "x" }),
    () => h("meta", { itemProp: "name", content: "x" }),
    () => h("meta", { name: "t", content: 5 }),
    () => h("meta", { httpEquiv: "refresh", content: "5" }),
    (w) =>
      h("meta", { name: "x", "data-foo": w(), className: w(), id: w(), lang: w(), dir: "rtl" }),
    () => h("meta", { name: "x", "data-foo": true }),
    () => h("meta", { name: "x", content: "y", suppressHydrationWarning: true }),
    (w) => h("link", { rel: "modulepreload", href: `/assets/a-${w()}.js`, crossOrigin: "" }),
    () => h("link", { rel: "preload", href: "/pd.json", as: "fetch", crossOrigin: "anonymous" }),
    (w) => h("link", { rel: "stylesheet", href: `/assets/${w()}.css`, media: w() }),
    () => h("link", { rel: "stylesheet", href: "/b.css", precedence: "default" }),
    (w) => h("link", { rel: "canonical", href: `https://e.com/${w()}`, title: w() }),
    () => h("link", { rel: "icon", href: "/i.png", sizes: "32x32", type: "image/png" }),
    () => h("link", { rel: "x", href: "" }),
    () => h("link", { rel: "x", href: "javascript:alert(1)" }),
    (w) => h("link", { rel: "preload", href: "/f.woff2", as: "font", integrity: w(), nonce: w() }),
    () => h("link", { href: "/no-rel" }),
    () => h("link", { rel: "preconnect", href: "https://x.com", crossOrigin: true }),
    (w) => h("style", { "data-href": w(), dangerouslySetInnerHTML: { __html: "a{b:c}</x>&" } }),
    () => h("style", null, "a{}"),
    () => h("style", { precedence: "x", href: "s" }, "a{}"),
    (w) => h("script", { id: w(), dangerouslySetInnerHTML: { __html: "window.a=1;</b>&" } }),
    (w) => h("script", { type: "module", src: `/assets/app-${w()}.js`, crossOrigin: "" }),
    () => h("script", { async: true, src: "/a.js" }),
    () => h("script", { async: true, dangerouslySetInnerHTML: { __html: "x" } }),
    () => h("script", { async: false, src: "/b.js" }),
    () => h("script", { defer: true, src: "/d.js" }),
    () => h("script", { noModule: true, src: "/n.js" }),
    () => h("script", { type: "application/ld+json" }, '{"a":"<b>"}'),
    () => h("noscript", { id: "__little_gatsby_head_rest__" }),
    () => h("noscript", null, h("img", { src: "/x" })),
    () => h("title", null, "T"),
    () => h(Component),
    () => "text",
    () => null,
    () => false,
    () => h("base", { href: "/" }),
  ]
  const bodyPool: Array<(w: () => string) => ReactNode> = [
    () => h("script", { id: "gatsby-script-loader", dangerouslySetInnerHTML: { __html: "x" } }),
    (w) => h("script", { type: "module", src: `/assets/app-${w()}.js`, crossOrigin: "" }),
    () => h("script", { async: true, src: "/a.js" }),
    (w) => h("noscript", { id: w() }),
    () => h("style", { dangerouslySetInnerHTML: { __html: "x" } }),
    () => h("div", { id: "portal" }),
    () => h("meta", { name: "x" }),
    () => h("link", { rel: "preload", href: "/x", as: "image" }),
    () => null,
  ]
  const attributePool: Array<(w: () => string) => Record<string, unknown>> = [
    () => ({}),
    () => ({ lang: "en" }),
    (w) => ({ lang: w(), className: "dark" }),
    () => ({ dir: "rtl" }),
    () => ({ style: { color: "red" } }),
    (w) => ({ "data-theme": w() }),
    () => ({ lang: undefined }),
    () => ({ id: 3 }),
    () => ({ onClick: "x" }),
    () => ({ hidden: true }),
  ]
  const bodies = ["<p>hi</p>", "", "<!--$--><b>a</b><!--/$-->", "x&y<i>'\"</i>", "😀".repeat(3)]
  // the indexes of what the template supports, for documents it renders itself
  const supportedHead = [
    0, 1, 2, 3, 7, 8, 9, 12, 13, 14, 16, 17, 20, 23, 26, 27, 29, 30, 31, 32, 34,
  ]
  const supportedBody = [0, 1, 3, 4]

  it.each([1, 2, 3])("renders random documents as React does (seed %i)", (seed) => {
    let state = seed
    const random = () => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
    const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)]!
    const w = () => pick(weird)
    const keyed = (nodes: ReactNode[]) =>
      nodes.map((n, i) => (isValidElement(n) ? cloneElement(n, { key: i }) : n))
    // (react-dom's development warnings about the invalid props in the pools)
    vi.spyOn(console, "error").mockImplementation(() => {})
    let rendered = 0
    let differences = 0
    for (let i = 0; i < 2000; i++) {
      const supportedOnly = random() < 0.5
      const head = Array.from({ length: Math.floor(random() * 8) }, () =>
        (supportedOnly ? headPool[pick(supportedHead)]! : pick(headPool))(w),
      )
      const body = (n: number) =>
        Array.from({ length: n }, () =>
          (supportedOnly ? bodyPool[pick(supportedBody)]! : pick(bodyPool))(w),
        )
      const props: HtmlProps = {
        headComponents: keyed(head),
        preBodyComponents: keyed(random() < 0.3 ? body(Math.floor(random() * 3)) : []),
        postBodyComponents: keyed(body(Math.floor(random() * 4))),
        htmlAttributes: pick(attributePool)(w),
        bodyAttributes: random() < 0.7 ? {} : pick(attributePool)(w),
        body: pick(bodies),
      }
      const html = renderDefaultDocument(props)
      if (html === null) continue
      rendered++
      if (html !== react(props)) differences++
    }
    vi.mocked(console.error).mockRestore()
    expect(differences).toBe(0)
    // (most documents of supported elements are rendered from the template)
    expect(rendered).toBeGreaterThan(600)
  })
})

describe("renderBodySync (react-dom 19)", () => {
  const stream = (element: ReactNode) => renderBody(element, { ignoreError: () => false })

  const Ids = () => {
    const id = useId()
    return h("label", { htmlFor: id }, id)
  }
  const Preloads = () => {
    preload("/font.woff2", { as: "font", type: "font/woff2", crossOrigin: "" })
    return h("p", null, "preloads")
  }

  it.each<[string, ReactNode]>([
    ["text and elements", h("main", null, "a ", 1, " ü€😀 & <b>", h("p", { className: "x" }, "p"))],
    ["useId", h("div", null, h(Ids), h("section", null, h(Ids), h(Ids)))],
    [
      "hoisted head elements",
      h(
        "div",
        null,
        h("title", null, "T"),
        h("meta", { name: "description", content: "d" }),
        h("link", { rel: "canonical", href: "/c" }),
        h("p", null, "body"),
      ),
    ],
    [
      "resources",
      h(
        "div",
        null,
        h("link", { rel: "stylesheet", href: "/a.css", precedence: "default" }),
        h("style", { href: "s", precedence: "default" }, "a{}"),
        h("script", { async: true, src: "/a.js" }),
        h(Preloads),
      ),
    ],
    [
      "images (react-dom preloads the first ones)",
      h(
        "div",
        null,
        Array.from({ length: 12 }, (_, i) => h("img", { key: i, src: `/i${i}.png`, alt: "" })),
      ),
    ],
    [
      "a boundary that completes",
      h("div", null, h(Suspense, { fallback: "fb" }, h("p", null, "content ".repeat(50)))),
    ],
    [
      // react-dom 19 writes boundaries of at most 500 bytes in place, also on a large page
      "small boundaries on a large page",
      h(
        "div",
        null,
        h("p", null, "x".repeat(13_000)),
        h(Suspense, { fallback: "f".repeat(20_000) }, h("p", null, "ü".repeat(240))),
        h(Suspense, { fallback: "fb" }, h("p", null, "b".repeat(400))),
      ),
    ],
  ])("writes what the stream writes: %s", async (_, element) => {
    const sync = renderBodySync(element)
    expect(sync).not.toBeNull()
    expect(sync).toEqual(await stream(element))
  })

  it.each<[string, ReactNode, boolean]>([
    [
      "a large page with a large boundary",
      h(
        "div",
        null,
        h("p", null, "x".repeat(7_000)),
        h(Suspense, { fallback: "fb" }, h("p", null, "y".repeat(7_000))),
      ),
      true,
    ],
    [
      // the stream renders the fallback of a boundary over 500 bytes, and counts it
      "a small page with a boundary over 500 bytes and a large fallback",
      h(
        "div",
        null,
        h("p", null, "x".repeat(3_000)),
        h(Suspense, { fallback: h("i", null, "f".repeat(9_500)) }, h("p", null, "y".repeat(600))),
      ),
      true,
    ],
    [
      // (UTF-8 bytes: 2 × 251)
      "a boundary of 502 bytes",
      h("div", null, h(Suspense, { fallback: "fb" }, "ü".repeat(251))),
      false,
    ],
    [
      // a stylesheet with a precedence makes a small boundary eligible
      "a stylesheet with a precedence in a small boundary",
      h(
        "div",
        null,
        h("p", null, "x"),
        h(
          Suspense,
          { fallback: h("i", null, "f".repeat(13_000)) },
          h("link", { rel: "stylesheet", href: "/a.css", precedence: "default" }),
          h("b", null, "small"),
        ),
      ),
      true,
    ],
    [
      // (its fallback may count towards the size of the boundary around it)
      "a boundary in a boundary",
      h(
        "div",
        null,
        h(Suspense, { fallback: "fb" }, h("p", null, "a"), h(Suspense, { fallback: "fb" }, "b")),
      ),
      false,
    ],
    [
      "a boundary marker in dangerouslySetInnerHTML",
      h(
        "div",
        null,
        h(Suspense, { fallback: "fb" }, "a"),
        h("div", { dangerouslySetInnerHTML: { __html: "<!--/$-->" } }),
      ),
      false,
    ],
  ])(
    "leaves %s to the stream (which may write it out of place)",
    async (_, element, outOfPlace) => {
      expect(renderBodySync(element)).toBeNull()
      expect((await stream(element)).html.includes("$RC(")).toBe(outOfPlace)
    },
  )

  // a differential test against the stream with random trees of boundaries (fixed seed)
  it("writes what the stream writes whenever it renders a page", async () => {
    let state = 11
    const random = () => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
    const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)]!
    const sizes = [0, 10, 100, 300, 499, 500, 501, 700, 3_000, 6_000, 9_000, 13_000]
    const text = (n: number) => (random() < 0.2 ? "ü".repeat(Math.ceil(n / 2)) : "x".repeat(n))
    let n = 0
    const leaf = (key: number): ReactNode => {
      const r = random()
      const i = n++ % 3
      if (r < 0.05)
        return h("link", { key, rel: "stylesheet", href: `/s${i}.css`, precedence: "p" })
      if (r < 0.08) return h("style", { key, href: `s${i}`, precedence: "p" }, "a{}")
      if (r < 0.12) return h("img", { key, src: `/i${n % 20}.png`, alt: "" })
      if (r < 0.15) return h("title", { key }, "T")
      if (r < 0.18) return h("script", { key, async: true, src: `/a${i}.js` })
      return h("p", { key }, text(pick(sizes)))
    }
    const tree = (depth: number): ReactNode =>
      h(
        "div",
        null,
        Array.from({ length: 1 + Math.floor(random() * 3) }, (_, key) =>
          depth < 3 && random() < 0.4
            ? h(
                Suspense,
                { key, fallback: random() < 0.5 ? null : h("i", null, text(pick(sizes))) },
                tree(depth + 1),
              )
            : leaf(key),
        ),
      )
    let rendered = 0
    let outOfPlace = 0
    let differences = 0
    for (let i = 0; i < 1000; i++) {
      const element = tree(0)
      const expected = await stream(element)
      if (expected.html.includes("$RC(")) outOfPlace++
      const sync = renderBodySync(element)
      if (sync === null) continue
      rendered++
      if (sync.html !== expected.html || sync.head !== expected.head) differences++
    }
    expect(differences).toBe(0)
    // (the trees cover both)
    expect(rendered).toBeGreaterThan(300)
    expect(outOfPlace).toBeGreaterThan(50)
  })

  it("leaves pages that suspend to the stream", async () => {
    let resolve!: (m: { default: () => ReactNode }) => void
    const Lazy = lazy(() => new Promise<{ default: () => ReactNode }>((r) => (resolve = r)))
    const inBoundary = h("div", null, h(Suspense, { fallback: "loading" }, h(Lazy)))
    expect(renderBodySync(inBoundary)).toBeNull()
    resolve({ default: () => h("b", null, "lazy") })
    expect((await stream(inBoundary)).html).toBe("<div><!--$--><b>lazy</b><!--/$--></div>")
    // a lazy component suspends the first time only
    expect(renderBodySync(inBoundary)).toEqual(await stream(inBoundary))

    const promise = new Promise<string>((r) => setTimeout(() => r("data"), 5))
    const Data = () => h("i", null, use(promise))
    const withUse = h("div", null, h(Suspense, { fallback: "loading" }, h(Data)))
    expect(renderBodySync(withUse)).toBeNull()
    expect((await stream(withUse)).html).toBe("<div><!--$--><i>data</i><!--/$--></div>")

    // outside of any boundary renderToString throws
    const Other = lazy(() => Promise.resolve({ default: () => h("b", null, "other") }))
    const noBoundary = h("div", null, h(Other))
    expect(renderBodySync(noBoundary)).toBeNull()
    expect((await stream(noBoundary)).html).toBe("<div><b>other</b></div>")
  })

  it("leaves errors and redirects to the stream, which reports them", async () => {
    const Boom = (): ReactNode => {
      throw new Error("boom")
    }
    const inBoundary = h("div", null, h(Suspense, { fallback: "fb" }, h(Boom)))
    expect(renderBodySync(inBoundary)).toBeNull()
    await expect(stream(inBoundary)).rejects.toThrow("boom")
    const outside = h("div", null, h(Boom))
    expect(renderBodySync(outside)).toBeNull()
    await expect(stream(outside)).rejects.toThrow("boom")

    const Redirect = (): ReactNode => redirectTo("/elsewhere/")
    expect(renderBodySync(h("div", null, h(Redirect)))).toBeNull()
    expect(renderBodySync(h("div", null, h(Suspense, { fallback: "fb" }, h(Redirect))))).toBeNull()
  })
})

describe("renderDocument (react-dom 19)", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.doUnmock("react-dom/server")
    vi.resetModules()
  })

  /** react-server.ts as the build's SSR bundle has it (or as develop has it) and React's renders */
  async function load(fastPath: boolean) {
    vi.resetModules()
    vi.stubGlobal("__LITTLE_GATSBY_SSR_FAST_PATH__", fastPath)
    const renders: unknown[] = []
    vi.doMock("react-dom/server", async (importOriginal) => {
      const original = await importOriginal<typeof import("react-dom/server")>()
      return {
        ...original,
        renderToStaticMarkup: (element: ReactNode) => {
          renders.push(element)
          return original.renderToStaticMarkup(element)
        },
      }
    })
    const { renderDocument } = await import("../src/runtime/renderers/react-server")
    const { default: Html } = await import("../src/runtime/default-html")
    return { renderDocument, Html, renders }
  }

  it("builds write the default html.js from the template", async () => {
    const { renderDocument, Html, renders } = await load(true)
    const props = pageDocument()
    expect(renderDocument(h(Html, props))).toBe(react(props))
    expect(renders).toHaveLength(0)
    // what the template does not support is rendered with React
    props.headComponents!.push(h("title", null, "T"))
    expect(renderDocument(h(Html, props))).toBe(react(props))
    expect(renders).toHaveLength(1)
    // a custom html.js
    const Custom = (p: HtmlProps) => h(Html, p)
    expect(renderDocument(h(Custom, pageDocument()))).toBe(react(pageDocument()))
    expect(renders).toHaveLength(2)
  })

  it("develop renders the document with React", async () => {
    const { renderDocument, Html, renders } = await load(false)
    expect(renderDocument(h(Html, pageDocument()))).toBe(react(pageDocument()))
    expect(renders).toHaveLength(1)
  })
})

describe("renderBodySync (react-dom 19 prereleases)", () => {
  afterEach(() => {
    vi.doUnmock("react-dom/server")
    vi.resetModules()
  })

  it("leaves every page with a boundary to the stream", async () => {
    vi.resetModules()
    vi.doMock("react-dom/server", async (importOriginal) => ({
      ...(await importOriginal<typeof import("react-dom/server")>()),
      version: "19.3.0-experimental-0-0",
    }))
    const { renderBodySync: sync } = await import("../src/runtime/renderers/react-server")
    expect(sync(h("div", null, h(Suspense, { fallback: "fb" }, "small")))).toBeNull()
    expect(sync(h("div", null, "no boundary"))).toEqual({
      html: "<div>no boundary</div>",
      head: "",
    })
  })
})
