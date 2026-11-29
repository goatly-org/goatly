import { afterEach, describe, expect, it, vi } from "vitest"
import { createApiRunner } from "../src/runtime/api-runner"
import { rootErrorHandlers } from "../src/runtime/root-error-handlers"

const runnerWith = (...plugins: Record<string, any>[]) =>
  createApiRunner(
    plugins.map((plugin, i) => ({ name: `plugin-${i}`, plugin, options: { plugins: [] } })),
    () => ({ getResourceURLsForPathname: () => [] }),
  )

describe("onCaughtError / onUncaughtError (root options)", () => {
  afterEach(() => vi.restoreAllMocks())

  it("sets no root option when no plugin implements the API (React keeps its defaults)", () => {
    const handlers = rootErrorHandlers(runnerWith({ onClientEntry() {} }))
    expect(handlers).toEqual({ onCaughtError: undefined, onUncaughtError: undefined })
  })

  it("sets only the options whose API a plugin implements", () => {
    const handlers = rootErrorHandlers(runnerWith({ onCaughtError() {} }))
    expect(handlers.onCaughtError).toBeTypeOf("function")
    expect(handlers.onUncaughtError).toBeUndefined()
  })

  it("passes caught errors to every plugin with Gatsby's arguments, without logging them", () => {
    const calls: unknown[] = []
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const handlers = rootErrorHandlers(
      runnerWith(
        { onCaughtError: (args: any, options: any) => calls.push(["a", args, options]) },
        { onCaughtError: (args: any) => calls.push(["b", args.error]) },
      ),
    )
    const boom = new Error("boom")
    const errorInfo = { componentStack: "\n    at Boom", errorBoundary: {} }
    handlers.onCaughtError!(boom, errorInfo)
    expect(calls).toEqual([
      [
        "a",
        { error: boom, errorInfo, getResourceURLsForPathname: expect.any(Function) },
        { plugins: [] },
      ],
      ["b", boom],
    ])
    expect(error).not.toHaveBeenCalled()
  })

  it("logs uncaught errors with console.error before the API runs (like Gatsby)", () => {
    const order: string[] = []
    vi.spyOn(console, "error").mockImplementation((...args) => order.push(`log ${args[0]}`))
    const handlers = rootErrorHandlers(
      runnerWith({ onUncaughtError: ({ error }: any) => order.push(`api ${error.message}`) }),
    )
    handlers.onUncaughtError!(new Error("boom"), { componentStack: "" })
    expect(order).toEqual(["log Uncaught error:", "api boom"])
  })
})
