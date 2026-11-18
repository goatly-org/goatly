import { describe, expect, it } from "vitest"
import { splitPreamble } from "../src/runtime/preamble"

describe("splitPreamble", () => {
  it("moves the resources Redact hoists into the head preamble", () => {
    const html =
      '<link rel="preload" href="/f.woff2" as="font" type="font/woff2" crossorigin=""/>' +
      '<link rel="stylesheet" href="/a.css" data-precedence="default"/>' +
      '<script src="/a.js" async=""></script><style data-precedence="default" data-href="x">a{}</style>' +
      '<link rel="modulepreload" href="/m.js"/><link rel="preconnect" href="https://cdn"/>' +
      '<div id="___gatsby">body</div>'
    const { preamble, body } = splitPreamble(html)
    expect(body).toBe('<div id="___gatsby">body</div>')
    for (const part of ["f.woff2", "a.css", "a.js", "a{}", "m.js", "https://cdn"])
      expect(preamble).toContain(part)
  })

  it("moves the <title>, <meta> and <link> elements Redact hoists (little-gatsby's patch)", () => {
    const html =
      '<link rel="preload" href="/f.woff2" as="font"/><title>T &amp; <!-- -->x</title><meta name="d" content="x"/>' +
      '<link rel="canonical" href="/a"/><div><title>in place</title></div>'
    expect(splitPreamble(html)).toEqual({
      preamble:
        '<link rel="preload" href="/f.woff2" as="font"/><title>T &amp; <!-- -->x</title><meta name="d" content="x"/><link rel="canonical" href="/a"/>',
      body: "<div><title>in place</title></div>",
    })
  })

  it("keeps everything Redact renders in place in the body", () => {
    // not hoisted (like React): with itemProp, a <link> without rel or href
    for (const markup of [
      '<meta itemprop="name" content="x"/>',
      '<title itemprop="name">T</title>',
      '<link rel="author" href=""/>',
      '<link href="/a"/>',
    ])
      expect(splitPreamble(`${markup}<p>x</p>`).preamble, markup).toBe("")
    // a stylesheet without a precedence is not a resource
    expect(splitPreamble('<link rel="stylesheet" href="/a.css"/><p>x</p>').preamble).toBe("")
    // e.g. an inline <script> rendered first in wrapRootElement
    const html = '<script src="/r.js" async=""></script><script id="x">x()</script><div>body</div>'
    expect(splitPreamble(html)).toEqual({
      preamble: '<script src="/r.js" async=""></script>',
      body: '<script id="x">x()</script><div>body</div>',
    })
    expect(splitPreamble("<style>a{}</style><p>x</p>").preamble).toBe("")
    // "async" in another attribute is not the async attribute
    expect(splitPreamble('<script data-x="async" src="/a.js"></script>').preamble).toBe("")
  })
})
