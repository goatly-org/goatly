import { createRequire } from "node:module"
import { Writable } from "node:stream"
import { createElement as h, lazy, Suspense, type ReactNode } from "react"
import { describe, expect, it, vi } from "vitest"
import { headMarkup } from "../src/runtime/head-markup"
import { unescapeLegacyRawText } from "../src/runtime/renderers/react-server"
import type { RenderedMarkup } from "../src/runtime/renderers/types"

const require = createRequire(import.meta.url)

/** renders pages with renderBody and react-dom 19's server build for Bun or for Node */
async function renderBodyWith(build: "bun" | "node") {
  vi.resetModules()
  vi.doMock("react-dom/server", () => require(`react-dom/server.${build}`))
  const { renderBody } = await import("../src/runtime/renderers/react-server")
  return async (pages: Record<string, ReactNode>) => {
    const out: Record<string, RenderedMarkup> = {}
    for (const [name, page] of Object.entries(pages))
      out[name] = await renderBody(page, { ignoreError: () => false })
    return out
  }
}

describe("renderBody", () => {
  it("gives the same markup with react-dom's Bun build (strings) as with its Node build (bytes)", async () => {
    const LazyPart = lazy(async () => ({ default: () => h("p", null, "lazy ✓") }))
    const pages: Record<string, ReactNode> = {
      // multi-byte characters across the Node build's 4096-byte views
      unicode: h(
        "main",
        null,
        Array.from({ length: 3000 }, (_, i) => h("span", { key: i }, "✓✓✓ ", i, " 日本語")),
      ),
      // strings the Node build writes as they are, between its views
      long: h(
        "main",
        { title: 'a "quoted" & <escaped> 😀' },
        h("div", { dangerouslySetInnerHTML: { __html: "<b>é😀</b>".repeat(500) } }),
        "日本語".repeat(700),
        h("p", null, "end"),
      ),
      // hoisted into the preamble
      head: h(
        "div",
        null,
        h("title", null, "Tïtle"),
        h("meta", { name: "x", content: "ä" }),
        "body",
      ),
      suspense: h(Suspense, { fallback: "loading" }, h(LazyPart)),
      empty: null,
    }
    // (what react-dom writes into the sink: both of renderBody's paths are covered)
    const write = vi.spyOn(Writable.prototype, "write")
    const chunkTypes = () => {
      const types = new Set(write.mock.calls.map(([chunk]) => typeof chunk))
      write.mockClear()
      return types
    }
    try {
      const bun = await (await renderBodyWith("bun"))(pages)
      expect(chunkTypes()).toEqual(new Set(["string"]))
      const node = await (await renderBodyWith("node"))(pages)
      expect(chunkTypes()).toEqual(new Set(["object", "string"]))
      expect(bun).toEqual(node)
      expect(bun.head!.head).toContain("<title>Tïtle</title>")
    } finally {
      write.mockRestore()
    }
  })

  it("keeps the Bun build's strings, so lone surrogates become U+FFFD only when written", async () => {
    const pages = { lone: h("main", { title: "\udfff" }, "a\ud83d", h("b", null, "\ude00")) }
    const bun = (await (await renderBodyWith("bun"))(pages)).lone!.html
    const node = (await (await renderBodyWith("node"))(pages)).lone!.html
    // (they would be U+FFFD already if the strings went through Buffers)
    expect(bun).toBe('<main title="\udfff">a\ud83d<b>\ude00</b></main>')
    expect(Buffer.from(bun)).toEqual(Buffer.from(node))
    expect(Buffer.from(node).toString()).toBe('<main title="\ufffd">a\ufffd<b>\ufffd</b></main>')
  })
})

/** The built-in renderer with react-dom 18: renderHead gives script/style source text */
describe("unescapeLegacyRawText", () => {
  it("un-escapes script and style text (react-dom 18 HTML-escapes it)", () => {
    expect(
      headMarkup(
        unescapeLegacyRawText(
          '<script type="application/ld+json">{&quot;a&quot;:&quot;&lt;b&gt; &amp; &#x27;&quot;}</script>',
        ),
      ),
    ).toBe(`<script type="application/ld+json" data-gatsby-head="true">{"a":"<b> & '"}</script>`)
    expect(unescapeLegacyRawText("<style>a&gt;b{content:&quot;&lt;/style&gt;&quot;}</style>")).toBe(
      '<style>a>b{content:"<\\/style>"}</style>',
    )
  })

  it("decodes only after finding the element's end (a decoded </script> stays escaped)", () => {
    const html = '<script id="x">a=&quot;&lt;/script&gt;&quot;</script><title>t</title>'
    expect(unescapeLegacyRawText(html)).toBe(
      '<script id="x">a="<\\/script>"</script><title>t</title>',
    )
    expect(headMarkup(unescapeLegacyRawText(html))).toBe(
      '<script id="x" data-gatsby-head="true">a="<\\/script>"</script><title data-gatsby-head="true">t</title>',
    )
  })

  it("keeps JSON-LD with an HTML comment and a <script> in its text valid", () => {
    const html =
      '<script type="application/ld+json">{&quot;articleBody&quot;:&quot;Intro &lt;!-- more --&gt; Use &lt;script async&gt;&quot;}</script>'
    expect(headMarkup(unescapeLegacyRawText(html))).toBe(
      '<script type="application/ld+json" data-gatsby-head="true">{"articleBody":"Intro <!-- more --> Use <script async>"}</script>',
    )
  })

  it("leaves dangerouslySetInnerHTML text (raw quotes) and title text as they are", () => {
    expect(unescapeLegacyRawText(`<script>a="&amp;"</script>`)).toBe(`<script>a="&amp;"</script>`)
    expect(unescapeLegacyRawText("<title>a &amp; b</title>")).toBe("<title>a &amp; b</title>")
  })
})
