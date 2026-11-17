import { describe, expect, it } from "vitest"
import { escapeRawText, headMarkup, unescapeScriptComments } from "../src/runtime/head-markup"

/** renderToStaticMarkup output of a Head export (Redact) → markup for <head> */
describe("headMarkup", () => {
  it("keeps head elements only, also inside wrappers (e.g. from wrapRootElement)", () => {
    expect(headMarkup('<div class="theme"><span>x</span><title>T</title></div>')).toBe(
      '<title data-gatsby-head="true">T</title>',
    )
    expect(headMarkup("")).toBe("")
  })

  it("keeps script and style text as Redact writes it (not HTML-escaped)", () => {
    const jsonLd = `<script type="application/ld+json">{"a":"<b> &amp; '"}</script>`
    expect(headMarkup(jsonLd)).toBe(
      `<script type="application/ld+json" data-gatsby-head="true">{"a":"<b> &amp; '"}</script>`,
    )
    // Redact escapes `</script`, `</style` and `<!--`; the output stays the same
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
    expect(escapeRawText('x="</script>";y="</STYLE>";z="<!-- c -->"')).toBe(
      'x="<\\/script>";y="<\\/STYLE>";z="<!-- c -->"',
    )
    // `<!--` stays escaped next to a `<script` (it would change how the parser reads the rest)
    expect(escapeRawText('a="<!--<script>"')).toBe('a="<\\!--<script>"')
    // idempotent: text the server already escaped stays the same
    expect(escapeRawText(escapeRawText("</script>"))).toBe("<\\/script>")
  })

  it("turns Redact's <\\!-- in scripts and styles back into <!--", () => {
    expect(
      unescapeScriptComments(
        '<p>&lt;\\!--</p><script type="application/ld+json">{"a":"<\\!-- x -->"}</script><style>/*<\\!--*/</style>',
      ),
    ).toBe(
      '<p>&lt;\\!--</p><script type="application/ld+json">{"a":"<!-- x -->"}</script><style>/*<!--*/</style>',
    )
    const risky = '<script>document.write("<\\!--<script>x<\\/script>")</script>'
    expect(unescapeScriptComments(risky)).toBe(risky)
    expect(unescapeScriptComments("<script>a()</script>")).toBe("<script>a()</script>")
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
