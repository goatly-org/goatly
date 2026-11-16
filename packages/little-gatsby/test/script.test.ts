import { describe, expect, it } from "vitest"
import { partytownScriptType, rememberPartytownElement } from "../src/runtime/script"

/** a rendered <script> element: only the attributes Partytown changes matter */
const element = (attributes: Record<string, string>) => ({
  hasAttribute: (name: string) => name in attributes,
  getAttribute: (name: string) => attributes[name] ?? null,
})

describe("off-main-thread scripts rendered again", () => {
  it("run when Partytown did not take the previous element yet (e.g. navigated away right away)", () => {
    // React renders the next page before the previous page's cleanup: the previous element is
    // still there and shows whether Partytown took it
    rememberPartytownElement("a", element({ type: "text/partytown" }))
    expect(partytownScriptType("a")).toBe("text/partytown")
  })

  it("are rendered as executed once Partytown took or ran the previous element", () => {
    rememberPartytownElement("b", element({ type: "text/partytown", "data-ptid": "1" }))
    expect(partytownScriptType("b")).toBe("text/partytown-x")
    rememberPartytownElement("c", element({ type: "text/partytown-x" }))
    expect(partytownScriptType("c")).toBe("text/partytown-x")
    // Partytown's main-thread fallback also marks scripts as executed
    rememberPartytownElement("d", element({ type: "text/partytown-x", "data-ptid": "2" }))
    expect(partytownScriptType("d")).toBe("text/partytown-x")
  })

  it("run when they were never rendered before", () => {
    expect(partytownScriptType("never")).toBe("text/partytown")
    expect(partytownScriptType(undefined)).toBe("text/partytown")
  })
})
