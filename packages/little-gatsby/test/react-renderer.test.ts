import { describe, expect, it } from "vitest"
import { headMarkup } from "../src/runtime/head-markup"
import { unescapeLegacyRawText } from "../src/runtime/renderers/react-server"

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
