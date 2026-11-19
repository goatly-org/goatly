import { describe, expect, it } from "vitest"
import { escapeRawText, headMode } from "../src/runtime/shared"

describe("the renderer's shared module", () => {
  it("renders the Head export in portal mode", () => {
    expect(headMode).toBe("portal")
  })

  it("escapes script and style text like Redact's server (with the escapeScript patch)", () => {
    expect(escapeRawText('x="</script>";y="</STYLE>";z="<!-- c -->"')).toBe(
      'x="<\\/script>";y="<\\/STYLE>";z="<!-- c -->"',
    )
    // `<!--` is escaped next to a `<script` (it would change how the parser reads the rest)
    expect(escapeRawText('a="<!--<script>"')).toBe('a="<\\!--<script>"')
    // idempotent: text the server already escaped stays the same
    expect(escapeRawText(escapeRawText("</script><!--<script>"))).toBe("<\\/script><\\!--<script>")
  })
})
