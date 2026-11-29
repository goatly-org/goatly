import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { Script, ScriptStrategy } from "../src/runtime/script"

describe("Script", () => {
  it("renders nothing on the server, for every strategy (scripts are injected after hydration)", () => {
    for (const strategy of Object.values(ScriptStrategy)) {
      const html = renderToStaticMarkup(
        createElement(Script, { id: `s-${strategy}`, strategy }, "window.x = 1"),
      )
      expect(html).toBe("")
    }
    expect(renderToStaticMarkup(createElement(Script, { src: "/a.js" }))).toBe("")
  })
})
