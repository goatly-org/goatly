import { describe, expect, it } from "vitest"
import { lazy, Suspense } from "preact/compat"
import {
  escapeAttributeGt,
  renderBody,
  renderDocument,
  renderHead,
  renderTimeout,
  sourceRawText,
  splitBody,
} from "../src/runtime/server"

const options = { ignoreError: () => false }

describe("sourceRawText", () => {
  it("gives scripts and styles with text children their source text", () => {
    expect(
      sourceRawText(
        '<script type="application/json">{&quot;a&quot;:&quot;&lt;b> &amp; c&quot;}</script>',
      ),
    ).toBe('<script type="application/json">{"a":"<b> & c"}</script>')
    expect(sourceRawText("<style>a::before{content:&quot;x&quot;}</style>")).toBe(
      '<style>a::before{content:"x"}</style>',
    )
  })

  it("escapes </script in the decoded text, like core's escapeRawText", () => {
    expect(sourceRawText("<script>x=&quot;&lt;/script>&quot;</script>")).toBe(
      '<script>x="<\\/script>"</script>',
    )
  })

  it('leaves dangerouslySetInnerHTML (raw < or ") and other elements alone', () => {
    const raw = '<script>if (a < b) x = "&amp;"</script><p>&quot;&amp;&quot;</p>'
    expect(sourceRawText(raw)).toBe(raw)
    expect(sourceRawText('<style>a{content:"&amp;"}</style>')).toBe(
      '<style>a{content:"&amp;"}</style>',
    )
  })

  it("finds the end of a start tag with > in an attribute", () => {
    expect(sourceRawText('<script data-x="a>b">&quot;</script>')).toBe(
      '<script data-x="a>b">"</script>',
    )
  })
})

describe("escapeAttributeGt", () => {
  it("escapes > in attribute values only", () => {
    expect(escapeAttributeGt('<meta name="arrow" content="a > b"/><title>a > b</title>')).toBe(
      '<meta name="arrow" content="a &gt; b"/><title>a > b</title>',
    )
  })

  it("leaves comments and the content of scripts and styles alone", () => {
    const html =
      '<!-- a="x>y" --><script data-a="1>2">x = "<a href=\\"y>z\\">"</script><style>a>b{}</style>'
    expect(escapeAttributeGt(html)).toBe(
      '<!-- a="x>y" --><script data-a="1&gt;2">x = "<a href=\\"y>z\\">"</script><style>a>b{}</style>',
    )
  })
})

describe("renderTimeout", () => {
  it("is 30 s by default, and off for 0, negative and non-numbers", () => {
    expect(renderTimeout(undefined)).toBe(30)
    expect(renderTimeout(" ")).toBe(30)
    expect(renderTimeout("5")).toBe(5)
    expect(renderTimeout("0")).toBeUndefined()
    expect(renderTimeout("-1")).toBeUndefined()
    expect(renderTimeout("Infinity")).toBeUndefined()
    expect(renderTimeout("soon")).toBeUndefined()
  })
})

describe("server rendering", () => {
  it("renders Suspense content in place, between Preact's markers", async () => {
    const Panel = lazy(async () => ({ default: () => <section id="panel">ready</section> }))
    const { html, head } = await renderBody(
      (
        <main>
          <Suspense fallback={<p>loading</p>}>
            <Panel />
          </Suspense>
          <script type="application/json">{JSON.stringify({ a: "<b>" })}</script>
        </main>
      ) as any,
      options,
    )
    expect(html).toBe(
      '<main><!--$s--><section id="panel">ready</section><!--/$s--><script type="application/json">{"a":"<b>"}</script></main>',
    )
    expect(head).toBe("")
  })

  it("fails the page on an error inside a Suspense boundary", async () => {
    function Broken(): never {
      throw new Error("broken")
    }
    await expect(
      renderBody(
        (
          <Suspense fallback={<p>loading</p>}>
            <Broken />
          </Suspense>
        ) as any,
        options,
      ),
    ).rejects.toThrow("broken")
  })

  it("renders the Head with source text and escaped attribute values", () => {
    const { html, head } = renderHead(
      (
        <>
          <title>A &amp; B</title>
          <meta name="arrow" content="a > b" />
          <script type="application/ld+json">{JSON.stringify({ name: 'a "b"' })}</script>
        </>
      ) as any,
    )
    expect(html).toBe(
      '<title>A &amp; B</title><meta name="arrow" content="a &gt; b"/><script type="application/ld+json">{"name":"a \\"b\\""}</script>',
    )
    expect(head).toBe("")
  })

  it("splits replaceRenderer's markup without hoisting", () => {
    expect(splitBody("<div><style>a{content:&quot;x&quot;}</style></div>")).toEqual({
      html: '<div><style>a{content:"x"}</style></div>',
      head: "",
    })
  })

  it("renders html.js with the page markup byte for byte", () => {
    // markup renderBody wrote: decoding it again would change it
    const body = '<p>x</p><script type="application/json">{"q":"&amp;lt;"}</script>'
    function Html(props: { body: string }) {
      return (
        <html>
          <head>
            <meta name="has-body" content={String(props.body.includes("<p>x</p>"))} />
            <script id="json">{JSON.stringify({ q: "a&b" })}</script>
          </head>
          <body>
            <div id="___gatsby" dangerouslySetInnerHTML={{ __html: props.body }} />
          </body>
        </html>
      )
    }
    const html = renderDocument((<Html body={body} />) as any)
    expect(html).toBe(
      `<html><head><meta name="has-body" content="true"/><script id="json">{"q":"a&b"}</script></head><body><div id="___gatsby">${body}</div></body></html>`,
    )
    // the head placeholder core looks for
    expect(renderDocument((<meta name="__goatly_head__" />) as any)).toBe(
      '<meta name="__goatly_head__"/>',
    )
  })
})
