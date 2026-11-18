import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  HYDRATION_EVENT,
  formatReactWarning,
  installHydrationReporter,
  isHydrationWarning,
  shortenComponentStack,
} from "../src/runtime/hydration-report"
import {
  createHydrationReportListener,
  formatHydrationReport,
} from "../src/node/develop/hydration-report"

const stack18 =
  "\n    at div\n    at P (http://localhost:8000/.cache/vite/deps/styled-components.js?v=f2a6d29a:1442:4)\n    at FloatingActionContainer (http://localhost:8000/@fs/repo/src/fab.tsx?t=17:3:9)"

describe("hydration mismatch reporting", () => {
  it("recognizes React 18 and 19 hydration warnings only", () => {
    expect(
      isHydrationWarning([
        "Warning: Prop `%s` did not match. Server: %s Client: %s%s",
        "className",
      ]),
    ).toBe(true)
    expect(
      isHydrationWarning(["Warning: Expected server HTML to contain a matching <%s> in <%s>.%s"]),
    ).toBe(true)
    expect(
      isHydrationWarning([
        "A tree hydrated but some attributes of the server rendered HTML didn't match",
      ]),
    ).toBe(true)
    expect(
      isHydrationWarning(['Warning: Each child in a list should have a unique "key" prop.%s%s']),
    ).toBe(false)
    expect(isHydrationWarning([new Error("x")])).toBe(false)
  })

  it("formats React 18 warnings and splits off the component stack", () => {
    const issue = formatReactWarning([
      "Warning: Prop `%s` did not match. Server: %s Client: %s%s",
      "className",
      '"sc-a x"',
      '"sc-b y"',
      stack18,
    ])
    expect(issue.message).toBe('Prop `className` did not match. Server: "sc-a x" Client: "sc-b y"')
    expect(shortenComponentStack(issue.componentStack, "http://localhost:8000")).toBe(
      "at div\nat P (/.cache/vite/deps/styled-components.js:1442:4)\nat FloatingActionContainer (/repo/src/fab.tsx:3:9)",
    )
  })

  it("labels React 18 warnings about replaced server HTML as client re-renders", () => {
    const issue = formatReactWarning([
      "Warning: An error occurred during hydration. The server HTML was replaced with client content in <%s>.%s",
      "div",
      "",
    ])
    expect(issue).toMatchObject({
      kind: "error",
      message:
        "An error occurred during hydration. The server HTML was replaced with client content in <div>.",
    })
  })

  describe("in the browser", () => {
    const sent: any[] = []
    const hot = { send: (event: string, data: unknown) => sent.push({ event, data }) }
    let originalError: typeof console.error
    beforeEach(() => {
      vi.useFakeTimers()
      sent.length = 0
      originalError = console.error
      console.error = vi.fn()
      ;(globalThis as any).window = {
        location: { pathname: "/de", origin: "http://localhost:8000" },
      }
    })
    afterEach(() => {
      vi.useRealTimers()
      console.error = originalError
      delete (globalThis as any).window
    })

    it("batches warnings and recoverable errors, dedupes, and restores console.error", () => {
      const inner = console.error
      const onRecoverableError = installHydrationReporter(hot)
      expect(console.error).not.toBe(inner)
      console.error(
        "Warning: Prop `%s` did not match. Server: %s Client: %s%s",
        "className",
        "a",
        "b",
        stack18,
      )
      console.error(
        "Warning: Prop `%s` did not match. Server: %s Client: %s%s",
        "className",
        "a",
        "b",
        stack18,
      )
      console.error("unrelated")
      onRecoverableError(new Error("Hydration failed because the initial UI does not match"), {
        componentStack: "\n    at Page",
      })
      expect(inner).toHaveBeenCalledTimes(3) // still logged in the browser
      vi.advanceTimersByTime(600)
      expect(sent).toHaveLength(1)
      expect(sent[0].event).toBe(HYDRATION_EVENT)
      expect(sent[0].data.path).toBe("/de")
      expect(sent[0].data.issues.map((i: any) => i.kind)).toEqual(["warning", "error"])
      vi.advanceTimersByTime(20_000)
      expect(console.error).toBe(inner)
      expect(sent).toHaveLength(1)
    })

    it("reports differences where Redact (with little-gatsby's patch) keeps the server DOM as warnings", () => {
      const onRecoverableError = installHydrationReporter(hot)
      onRecoverableError(
        new Error(
          `Hydration mismatch on <p> for "title": the server's value is kept, like React does (it is not patched up).`,
        ),
      )
      onRecoverableError(new Error("Hydration mismatch on <p> for text."))
      vi.advanceTimersByTime(600)
      expect(sent[0].data.issues.map((i: any) => i.kind)).toEqual(["warning", "error"])
    })

    it("sends nothing when hydration matched", () => {
      installHydrationReporter(hot)
      vi.advanceTimersByTime(20_000)
      expect(sent).toHaveLength(0)
    })
  })

  it("formats the terminal output", () => {
    const text = formatHydrationReport({
      path: "/de",
      dropped: 2,
      issues: [
        {
          kind: "warning",
          message: "Prop `className` did not match.",
          componentStack: "at div\nat Fab (/src/fab.tsx:3:9)",
        },
        { kind: "error", message: "Hydration failed" },
      ],
    })!
    expect(text).toContain('Hydration mismatches on "/de"')
    expect(text).toContain("  • Prop `className` did not match.\n    (DOM keeps the server value)")
    expect(text).toContain("      at Fab (/src/fab.tsx:3:9)")
    expect(text).toContain("(re-rendered on the client)")
    expect(text).toContain("… and 2 more")
    expect(formatHydrationReport({ path: "/", issues: [], dropped: 0 })).toBeNull()
    expect(formatHydrationReport(null as any)).toBeNull()
  })

  it("ignores malformed payloads from the websocket instead of throwing", () => {
    const warned: string[] = []
    const listener = createHydrationReportListener((t) => warned.push(t))
    const payloads: unknown[] = [
      undefined,
      "x",
      { path: "/", issues: [null, 1, "s"], dropped: 0 },
      { path: "/", issues: [{ message: { toString: null } }] },
      { path: "/", issues: [], dropped: "3" },
    ]
    for (const p of payloads) expect(() => listener(p)).not.toThrow()
    expect(warned).toEqual([])
    listener({ path: "/x", issues: [null, { kind: "warning", message: "m", componentStack: 42 }] })
    expect(warned).toHaveLength(1)
    expect(warned[0]).toContain("  • m\n    (DOM keeps the server value)")
    expect(warned[0]).not.toContain("42")
  })
})
