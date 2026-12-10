/**
 * Develop only: errors that Vite's error overlay does not know of are shown in it. Vite shows the
 * errors of its own transforms; these are the site's other ones:
 *
 * - uncaught errors in the browser (a component that throws while rendering leaves a blank page,
 *   with the error only in the console). The dev server maps the stack to the source files and
 *   adds a code frame (the browser only has the transformed modules).
 * - errors in the site's queries, and a page that failed to render on the server (it is rendered
 *   in the browser then, and `gatsby build` fails on it). These happen in the dev server, often
 *   before the page is opened: the page asks for them when it starts and on each navigation.
 *
 * The dev server answers with a Vite error payload, which Vite's client shows in its overlay. The
 * payload's `goatly` is the kind of these errors ("graphql", "ssr", "browser").
 */

/** browser → dev server: "which errors are there for this page?" (`{ path }`) */
export const DEV_ERRORS_EVENT = "goatly:dev-errors"
/** browser → dev server: an uncaught error (a `RuntimeErrorReport`) */
export const RUNTIME_ERROR_EVENT = "goatly:runtime-error"
/** dev server → browser: the site's errors are fixed (in files the page may not import) */
export const DEV_ERRORS_FIXED_EVENT = "goatly:dev-errors-fixed"

/** dev server → browser: the answer to DEV_ERRORS_EVENT that the page has no errors */
export const DEV_ERRORS_NONE_EVENT = "goatly:dev-errors-none"

export interface RuntimeErrorReport {
  path: string
  /** no overlay is open: the error is shown; otherwise listed below the error that is */
  first: boolean
  name: string
  message: string
  stack?: string
}

interface HotContext {
  send(event: string, data: unknown): void
  on(event: string, cb: (payload: any) => void): void
}

/**
 * Failed imports of modules: Vite shows the transform error behind them itself (the browser's
 * message names no cause).
 */
const IMPORT_FAILED_RE =
  /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed/

export function installDevErrorReporter(hot: HotContext, container: Element) {
  /** an error was shown since the last update */
  let errorShown = false
  /** a report is on its way to the dev server, whose answer shows it */
  let reporting: ReturnType<typeof setTimeout> | undefined
  /** the kind of the error that the overlay shows, if it is one of these (not of Vite's own) */
  let shownKind: string | undefined
  const overlay = () => document.querySelector("vite-error-overlay")
  const closeOverlay = () => (overlay() as { close?: () => void } | null)?.close?.()
  const report = (error: unknown) => {
    // the first error is the one to fix, and is shown: later ones often follow from it, and
    // are listed below it. (Not below an error of the dev server or of Vite.)
    const first = !reporting && !overlay()
    if (!first && !reporting && shownKind !== "browser") return
    const e = (error && typeof error === "object" ? error : { message: String(error) }) as {
      name?: unknown
      message?: unknown
      stack?: unknown
    }
    const message = typeof e.message === "string" ? e.message : String(error)
    if (IMPORT_FAILED_RE.test(message)) return
    const data: RuntimeErrorReport = {
      path: window.location.pathname,
      first,
      name: typeof e.name === "string" ? e.name : "Error",
      message,
      stack: typeof e.stack === "string" ? e.stack : undefined,
    }
    if (first) reporting = setTimeout(() => (reporting = undefined), 2000)
    hot.send(RUNTIME_ERROR_EVENT, data)
  }
  window.addEventListener("error", (event) => {
    // (without an error object: a script of another origin, whose error the browser hides)
    if (event.error == null) return
    // React 18 in development runs components and event handlers in a guarded call, whose errors
    // reach `window` also when an error boundary handles them. The ones nothing handles follow:
    // React throws them again (outside the guarded call), or the root is unmounted.
    if (/\binvokeGuardedCallback/.test(new Error().stack ?? "")) {
      const { error } = event
      setTimeout(() => !container.hasChildNodes() && report(error))
      return
    }
    report(event.error)
  })
  window.addEventListener("unhandledrejection", (event) => report(event.reason))

  hot.on("vite:error", (payload) => {
    errorShown = true
    shownKind = payload?.err?.goatly
    clearTimeout(reporting)
    reporting = undefined
    // Once Vite's client made the overlay (right after this): its hint names Vite's own option
    // and config file, which a site here does not have; and the links to the site's files show
    // their paths in the site (a click still opens the file).
    const root: unknown = payload?.err?.root
    const sourceFrame: unknown = payload?.err?.sourceFrame
    setTimeout(() => {
      const shadow = overlay()?.shadowRoot
      // the code frame in the style of oxc's diagnostics (Vite's overlay only shows a frame in
      // its own form, which the payload has too: that one stays if this does nothing)
      const frame = shadow?.querySelector(".frame")
      if (frame && typeof sourceFrame === "string" && sourceFrame) frame.textContent = sourceFrame
      const tip = shadow?.querySelector(".tip")
      if (tip)
        tip.textContent =
          "Click a file's path to open it in your editor. Click outside, press Esc, or fix the code to dismiss."
      if (!shownKind || typeof root !== "string") return
      const prefix = `${root.replaceAll("\\", "/").replace(/\/$/, "")}/`
      for (const link of shadow?.querySelectorAll(".file-link") ?? []) {
        const text = (link.textContent ?? "").replaceAll("\\", "/")
        if (text.startsWith(prefix)) link.textContent = text.slice(prefix.length)
      }
    })
  })
  // a component that threw while rendering unmounted React's root: once the code is fixed, the
  // page starts again (Vite reloads the page itself on the first update only)
  const restartIfCrashed = () => {
    if (errorShown && !container.hasChildNodes()) window.location.reload()
    errorShown = false
  }
  const askForErrors = () => hot.send(DEV_ERRORS_EVENT, { path: window.location.pathname })
  // (Vite's client closed the overlay for the update: an error of the dev server that is still
  // there is shown again, whichever of the update and the error's message came first)
  hot.on("vite:afterUpdate", () => {
    restartIfCrashed()
    askForErrors()
  })
  hot.on(DEV_ERRORS_FIXED_EVENT, () => {
    // (not an overlay with an error of Vite's own, e.g. of a transform)
    if (shownKind) closeOverlay()
    restartIfCrashed()
  })
  // the page has no errors of the dev server (any more): not the page's own error
  hot.on(DEV_ERRORS_NONE_EVENT, () => {
    if (shownKind === "graphql" || shownKind === "ssr") closeOverlay()
  })

  askForErrors()
  return {
    /** an uncaught error that reached a root option (`onUncaughtError`), not `window` */
    reportError: report,
    /** a navigation in the browser, or new data of the page: it may have other errors now */
    pageChanged: askForErrors,
  }
}
