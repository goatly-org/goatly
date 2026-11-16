import { describe, expect, it } from "vitest"
import { splitPreamble } from "../src/runtime/preamble"

describe("splitPreamble", () => {
  it("moves what React 19 hoists into the head preamble", () => {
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

  it("keeps scripts and styles that React does not hoist in the body", () => {
    // e.g. an off-main-thread <Script> rendered first in wrapRootElement
    const html =
      '<title>T</title><script type="text/partytown" data-strategy="off-main-thread">x()</script><div>body</div>'
    expect(splitPreamble(html)).toEqual({
      preamble: "<title>T</title>",
      body: '<script type="text/partytown" data-strategy="off-main-thread">x()</script><div>body</div>',
    })
    expect(splitPreamble("<style>a{}</style><p>x</p>").preamble).toBe("")
    // "async" in another attribute is not the async attribute
    expect(splitPreamble('<script data-x="async" src="/a.js"></script>').preamble).toBe("")
  })
})
