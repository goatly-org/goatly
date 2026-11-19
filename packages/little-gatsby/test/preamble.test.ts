import { describe, expect, it } from "vitest"
import { splitPreamble } from "../src/runtime/preamble"

describe("splitPreamble", () => {
  it("moves what react-dom 19 hoists into the head preamble", () => {
    const html =
      '<title>T</title><meta name="d" content="x"/><link rel="canonical" href="/a"/>' +
      '<script async="" src="/a.js"></script><style data-precedence="default" data-href="x">a{}</style>' +
      '<div id="___gatsby">body</div>'
    const { preamble, body } = splitPreamble(html)
    expect(body).toBe('<div id="___gatsby">body</div>')
    expect(preamble).toContain("<title>T</title>")
    expect(preamble).toContain("a.js")
    expect(preamble).toContain("a{}")
  })

  it("moves hoisted resources: hints, stylesheets with a precedence, async scripts", () => {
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

  it("moves hoisted <title>, <meta> and <link> elements, up to the first element written in place", () => {
    const html =
      '<link rel="preload" href="/f.woff2" as="font"/><title>T &amp; <!-- -->x</title><meta name="d" content="x"/>' +
      '<link rel="canonical" href="/a"/><div><title>in place</title></div>'
    expect(splitPreamble(html)).toEqual({
      preamble:
        '<link rel="preload" href="/f.woff2" as="font"/><title>T &amp; <!-- -->x</title><meta name="d" content="x"/><link rel="canonical" href="/a"/>',
      body: "<div><title>in place</title></div>",
    })
  })

  it("keeps what react-dom 19 renders in place in the body", () => {
    for (const markup of [
      // metadata and scripts with itemProp (react-dom writes the attribute in camel case)
      '<meta itemProp="name" content="x"/>',
      '<meta itemprop="name" content="x"/>',
      '<title itemProp="name">T</title>',
      '<script async="" src="/a.js" itemProp="x"></script>',
      // not hoisted at all
      '<base href="/"/>',
      // a <link> without rel or href
      '<link rel="author" href=""/>',
      '<link href="/a"/>',
      // a stylesheet without a precedence is not a resource
      '<link rel="stylesheet" href="/a.css"/>',
      // an async script without a src
      '<script async="">x()</script>',
      // a style without a precedence
      "<style>a{}</style>",
      // "async" in another attribute is not the async attribute
      '<script data-x="async" src="/a.js"></script>',
    ])
      expect(splitPreamble(`${markup}<p>x</p>`).preamble, markup).toBe("")
    // e.g. an inline <script> rendered first in wrapRootElement
    const html = '<title>T</title><script id="x">x()</script><div>body</div>'
    expect(splitPreamble(html)).toEqual({
      preamble: "<title>T</title>",
      body: '<script id="x">x()</script><div>body</div>',
    })
  })
})
