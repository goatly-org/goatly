import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { actionsFor, freshState } from "./helpers"
import { Slice } from "../src/runtime/slice"
import { reporter } from "../src/node/reporter"
import { store } from "../src/node/redux"

/** Gatsby Slices are not supported: nothing is created, and pages using them fail loudly */
describe("Slices", () => {
  it("createSlice warns once and creates nothing", () => {
    freshState()
    const warn = vi.spyOn(reporter, "warn").mockImplementation(() => {})
    try {
      const { createSlice } = actionsFor("p", "createPages")
      createSlice({ id: "header", component: "/site/src/header.tsx", context: { a: 1 } })
      createSlice({ id: "footer", component: "/site/src/footer.tsx" })
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]![0])).toMatch(/Slices are not supported/)
      expect(store.getState().components.size).toBe(0)
      expect("slices" in store.getState()).toBe(false)
    } finally {
      warn.mockRestore()
    }
  })

  it("rendering <Slice> fails with a message to render the component directly", () => {
    expect(() => renderToStaticMarkup(createElement(Slice, { alias: "header" }))).toThrow(
      /<Slice alias="header"> – Gatsby Slices are not supported by little-gatsby/,
    )
  })

  it("<Slice allowEmpty> renders nothing (no slice exists for the alias)", () => {
    expect(renderToStaticMarkup(createElement(Slice, { alias: "header", allowEmpty: true }))).toBe(
      "",
    )
  })
})
