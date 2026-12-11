import type { createApiRunner } from "./api-runner"
import type { RootErrorHandler } from "./renderers/types"

type Runner = Pick<ReturnType<typeof createApiRunner>, "apiRunner" | "hasApi">

/**
 * The root options behind Gatsby 5.16's `onCaughtError` and `onUncaughtError` browser APIs (React
 * 19's root options of the same name; React 18 has none). Each is set only when a plugin or the
 * site implements its API, and then behaves like Gatsby's: an uncaught error is logged with
 * `console.error` before the API runs, a caught one is only passed to the API.
 *
 * Gatsby always sets both, and a root option replaces React's own reporting: on every Gatsby site
 * with React 19, errors caught by a boundary are not logged and uncaught ones do not reach
 * `reportError` (`window.onerror`). Here sites that do not use the APIs keep React's defaults.
 */
export function rootErrorHandlers(
  runner: Runner,
  /** develop: an uncaught error that the root option keeps from `window` (see dev-errors.ts) */
  reportUncaught?: (error: unknown) => void,
): {
  onCaughtError?: RootErrorHandler
  onUncaughtError?: RootErrorHandler
} {
  return {
    onCaughtError: runner.hasApi("onCaughtError")
      ? (error, errorInfo) => {
          runner.apiRunner("onCaughtError", { error, errorInfo })
        }
      : undefined,
    onUncaughtError: runner.hasApi("onUncaughtError")
      ? (error, errorInfo) => {
          console.error("Uncaught error:", error, errorInfo)
          reportUncaught?.(error)
          runner.apiRunner("onUncaughtError", { error, errorInfo })
        }
      : undefined,
  }
}
