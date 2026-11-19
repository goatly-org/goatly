import { describe, expect, it } from "vitest"
import { escapeRawText, headMarkup } from "../src/runtime/head-markup"

/** Portal head mode: static markup of a Head export (renderHead) → markup for <head> */
describe("headMarkup", () => {
  it("keeps head elements only, also inside wrappers (e.g. from wrapRootElement)", () => {
    expect(headMarkup('<div class="theme"><span>x</span><title>T</title></div>')).toBe(
      '<title data-gatsby-head="true">T</title>',
    )
    expect(headMarkup("")).toBe("")
  })

  it("writes script and style text in escapeRawText's form (renderers hand over source text)", () => {
    const jsonLd = `<script type="application/ld+json">{"a":"<b> &amp; '"}</script>`
    expect(headMarkup(jsonLd)).toBe(
      `<script type="application/ld+json" data-gatsby-head="true">{"a":"<b> &amp; '"}</script>`,
    )
    // already escaped `</script`, `</style` and `<!--` stay the same
    expect(headMarkup('<script>a="<\\/script>";b="<\\!--"</script>')).toBe(
      '<script data-gatsby-head="true">a="<\\/script>";b="<\\!--"</script>',
    )
    expect(headMarkup('<style>a>b{content:"<\\/style>"}</style>')).toBe(
      '<style data-gatsby-head="true">a>b{content:"<\\/style>"}</style>',
    )
    // title text stays escaped
    expect(headMarkup("<title>a &amp; b</title>")).toBe(
      '<title data-gatsby-head="true">a &amp; b</title>',
    )
  })

  it("escapes raw text like the document has it", () => {
    expect(escapeRawText('x="</script>";y="</STYLE>"', "script")).toBe(
      'x="<\\/script>";y="</STYLE>"',
    )
    expect(escapeRawText('a{content:"</STYLE>"}', "style")).toBe('a{content:"<\\/STYLE>"}')
    // `<!--` stays as it is (react-dom's text, unchanged)
    expect(escapeRawText('a="<!-- more --><script>"', "script")).toBe('a="<!-- more --><script>"')
    // idempotent: text the server already escaped stays the same
    expect(escapeRawText(escapeRawText("</script>", "script"), "script")).toBe("<\\/script>")
  })

  it("writes script and style text in the renderer's form when it has one", () => {
    const escape = (text: string, tag: string) => `${tag}:${text.toUpperCase()}`
    expect(headMarkup("<script>a</script><style>b</style>", escape)).toBe(
      '<script data-gatsby-head="true">script:A</script><style data-gatsby-head="true">style:B</style>',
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
