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

  it("keeps everything Redact renders in place in the body", () => {
    // <title>/<meta>/<link> are only hoisted when Redact renders the whole document
    const titled = '<title>T</title><meta name="d" content="x"/><div>body</div>'
    expect(splitPreamble(titled)).toEqual({ preamble: "", body: titled })
    const canonical = '<link rel="canonical" href="/a"/><div>body</div>'
    expect(splitPreamble(canonical).preamble).toBe("")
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
