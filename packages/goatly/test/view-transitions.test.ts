import { afterEach, describe, expect, it, vi } from "vitest"
import {
  createDirectionTracker,
  startViewTransition,
  transitionTypes,
} from "../src/runtime/view-transitions"
import { normalizeConfig } from "../src/node/config"
import { reporter } from "../src/node/reporter"

const location = (key: string) => ({
  pathname: "/",
  search: "",
  hash: "",
  href: "/",
  origin: "",
  protocol: "",
  host: "",
  hostname: "",
  port: "",
  state: null,
  key,
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("transitionTypes", () => {
  it("adds the direction to the navigation's own types", () => {
    expect(transitionTypes(true, "forward")).toEqual(["forward"])
    expect(transitionTypes({}, "back")).toEqual(["back"])
    expect(transitionTypes({ types: ["slide"] }, "back")).toEqual(["slide", "back"])
  })

  it("leaves the direction to own types that name one", () => {
    expect(transitionTypes({ types: ["back", "list"] }, "forward")).toEqual(["back", "list"])
    expect(transitionTypes({ types: ["forward"] }, "back")).toEqual(["forward"])
  })
})

describe("createDirectionTracker", () => {
  it("compares the Navigation API's entry indexes", () => {
    const navigation = { currentEntry: { index: 0 } }
    vi.stubGlobal("navigation", navigation)
    const direction = createDirectionTracker(location("initial"))
    navigation.currentEntry.index = 1
    expect(direction(location("200"), "PUSH")).toBe("forward")
    navigation.currentEntry.index = 2
    expect(direction(location("300"), "PUSH")).toBe("forward")
    // replaced after going back: the key is newer than the next entry's, the index is not
    navigation.currentEntry.index = 1
    expect(direction(location("200"), "POP")).toBe("back")
    expect(direction(location("400"), "PUSH")).toBe("forward")
    navigation.currentEntry.index = 2
    expect(direction(location("300"), "POP")).toBe("forward")
    navigation.currentEntry.index = 0
    expect(direction(location("initial"), "POP")).toBe("back")
  })

  it("compares the times the keys were made without the Navigation API", () => {
    const direction = createDirectionTracker(location("initial"))
    expect(direction(location("200"), "PUSH")).toBe("forward")
    expect(direction(location("300"), "PUSH")).toBe("forward")
    expect(direction(location("200"), "POP")).toBe("back")
    expect(direction(location("300"), "POP")).toBe("forward")
    expect(direction(location("initial"), "POP")).toBe("back")
    expect(direction(location("200"), "POP")).toBe("forward")
  })
})

describe("startViewTransition", () => {
  /** a document whose startViewTransition records its argument and runs the update */
  function stubDocument(visibilityState = "visible", skipped = "AbortError") {
    const calls: unknown[] = []
    const transitions: any[] = []
    vi.stubGlobal("document", {
      visibilityState,
      startViewTransition(arg: unknown) {
        calls.push(arg)
        // (skipped: e.g. a newer transition started)
        const transition = {
          ready: Promise.reject(new DOMException("skipped", skipped)),
          updateCallbackDone: Promise.resolve(),
          finished: Promise.resolve(),
        }
        transitions.push(transition)
        return transition
      },
    })
    return { calls, transitions }
  }

  it("passes the types where the browser supports them, and ignores a skipped transition", async () => {
    const { calls, transitions } = stubDocument()
    // (`types` is an accessor of the prototype in browsers)
    class ViewTransition {
      get types() {
        return new Set()
      }
    }
    vi.stubGlobal("ViewTransition", ViewTransition)
    const update = vi.fn()
    expect(startViewTransition(update, ["forward"])).toBe(transitions[0])
    expect(calls).toEqual([{ update, types: ["forward"] }])
    // its rejected promises are handled: no unhandled rejection fails the test
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(update).not.toHaveBeenCalled()
  })

  it("warns in develop about a transition skipped by a mistake, not about a newer one", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10))
    stubDocument()
    startViewTransition(() => {}, [])
    await settle()
    expect(warn).not.toHaveBeenCalled()
    // a duplicate view-transition-name; a timeout is a TimeoutError
    stubDocument("visible", "InvalidStateError")
    startViewTransition(() => {}, [])
    await settle()
    expect(warn).toHaveBeenCalledWith(
      "[goatly] The view transition was skipped: InvalidStateError: skipped",
    )
  })

  it("passes only the update to browsers without types", () => {
    const { calls } = stubDocument()
    const update = vi.fn()
    startViewTransition(update, ["forward"])
    expect(calls).toEqual([update])
  })

  it("runs the update right away without the API or in a hidden document", () => {
    vi.stubGlobal("document", { visibilityState: "visible" })
    const update = vi.fn()
    expect(startViewTransition(update, ["forward"])).toBeUndefined()
    expect(update).toHaveBeenCalledTimes(1)
    const { calls } = stubDocument("hidden")
    expect(startViewTransition(update, ["forward"])).toBeUndefined()
    expect(update).toHaveBeenCalledTimes(2)
    expect(calls).toEqual([])
  })
})

describe("viewTransitions in gatsby-config", () => {
  it("is off by default and has to be a boolean", () => {
    vi.spyOn(reporter, "panic").mockImplementation(((message: string) => {
      throw new Error(message)
    }) as any)
    expect(normalizeConfig({}).viewTransitions).toBe(false)
    expect(normalizeConfig({ viewTransitions: true }).viewTransitions).toBe(true)
    for (const viewTransitions of ["yes", 1, { types: ["x"] }])
      expect(() => normalizeConfig({ viewTransitions })).toThrow(
        /"viewTransitions" in gatsby-config must be true or false/,
      )
  })
})
