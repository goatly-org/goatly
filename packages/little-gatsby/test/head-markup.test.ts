import { describe, expect, it } from "vitest"
import { headMarkup } from "../src/runtime/head-markup"

/** React 18: renderToStaticMarkup output of a Head export → markup for <head> */
describe("headMarkup", () => {
  it("keeps head elements only, also inside wrappers (e.g. from wrapRootElement)", () => {
    expect(headMarkup('<div class="theme"><span>x</span><title>T</title></div>')).toBe(
      '<title data-gatsby-head="true">T</title>',
    )
    expect(headMarkup("")).toBe("")
  })

  it("un-escapes script and style text (React 18 HTML-escapes it)", () => {
    expect(
      headMarkup(
        '<script type="application/ld+json">{&quot;a&quot;:&quot;&lt;b&gt; &amp; &#x27;&quot;}</script>',
      ),
    ).toBe(`<script type="application/ld+json" data-gatsby-head="true">{"a":"<b> & '"}</script>`)
    expect(headMarkup("<script>a=&quot;&lt;/script&gt;&quot;</script>")).toBe(
      '<script data-gatsby-head="true">a="<\\/script>"</script>',
    )
    expect(headMarkup("<style>a&gt;b{content:&quot;&lt;/style&gt;&quot;}</style>")).toBe(
      '<style data-gatsby-head="true">a>b{content:"<\\/style>"}</style>',
    )
    // title text stays escaped
    expect(headMarkup("<title>a &amp; b</title>")).toBe(
      '<title data-gatsby-head="true">a &amp; b</title>',
    )
  })

  it("keeps the last element of duplicate ids", () => {
    expect(
      headMarkup(
        '<meta id="d" name="x" content="1"/><link rel="icon" href="/i"/><meta id="d" name="x" content="2"/>',
      ),
    ).toBe(
      '<meta id="d" name="x" content="2" data-gatsby-head="true"/><link rel="icon" href="/i" data-gatsby-head="true"/>',
    )
  })

  it("marks void elements and noscript", () => {
    expect(headMarkup('<noscript><img src="/x.gif"/></noscript>')).toBe(
      '<noscript data-gatsby-head="true"><img src="/x.gif"/></noscript>',
    )
    expect(headMarkup('<base href="/"/><meta charSet="utf-8"/>')).toBe(
      '<base href="/" data-gatsby-head="true"/><meta charSet="utf-8" data-gatsby-head="true"/>',
    )
  })
})
