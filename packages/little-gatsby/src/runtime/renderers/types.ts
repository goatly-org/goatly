import type { ReactElement, ReactNode } from "react"

/**
 * The runtime half of a renderer: three modules that little-gatsby's runtime imports as
 * `virtual:little-gatsby/renderer` (both bundles), `virtual:little-gatsby/renderer-server` (SSR
 * bundle and dev SSR) and `virtual:little-gatsby/renderer-client` (browser). The built-in ones
 * (./react, ./react-server, ./react-client) render with react-dom 18 or 19; the `renderer` option
 * in gatsby-config replaces them (see node/renderer.ts).
 */

/**
 * How the page's `Head` export gets into `<head>`:
 * - `"hoist"`: it is rendered inside the app tree and the renderer moves `<title>`, `<meta>` and
 *   `<link>` into `<head>` itself, on the server (see `RendererServer.renderBody`) and in the
 *   browser (react-dom 19).
 * - `"portal"`: like Gatsby 5. On the server it is rendered on its own (`renderHead`) and put into
 *   `<head>` with `data-gatsby-head` markers; in the browser it is rendered into a detached element
 *   and synced into `document.head` (react-dom 18). A renderer can still hoist other components'
 *   elements through `renderBody().head`.
 */
export type HeadMode = "hoist" | "portal"

export interface RendererShared {
  headMode: HeadMode
  /**
   * `"portal"` head mode: the text of a `<script>`/`<style>` of the `Head` export as the renderer's
   * server writes it (`renderHead`); core writes the Head markup's script/style text in this form,
   * and the browser head sync compares the client's text in this form with the server's elements.
   * Default: `</script` / `</style` escaped (`escapeRawText` in head-markup.ts).
   */
  escapeRawText?: (text: string, tag: "script" | "style") => string
}

/** Markup with the elements the renderer hoisted out of it (they go into `<head>`). */
export interface RenderedMarkup {
  html: string
  /**
   * Markup the renderer hoisted out of `html`, for `<head>` (`""` when it does not hoist). Core
   * writes it into `<head>` as it is, without `data-gatsby-head` markers: the browser head sync
   * never touches it, the renderer manages these elements itself (as react-dom 19 does with
   * hoisted resources).
   */
  head: string
}

export interface RendererServer {
  /**
   * Renders the app to markup, waiting for every Suspense boundary. An error in a boundary fails
   * the render, except errors `ignoreError` accepts (router redirects).
   */
  renderBody(
    element: ReactNode,
    options: { ignoreError(error: unknown): boolean },
  ): Promise<RenderedMarkup>
  /**
   * Optional fast path of builds (develop always uses `renderBody`): renders the app synchronously,
   * or returns `null` when the page needs `renderBody` – it suspends, throws (also a router
   * redirect), or the result would differ from `renderBody`'s in any other way. Never throws. When
   * it returns `null`, core discards the render's side effects it knows of (static query usage,
   * `<html>`/`<body>` attributes) and calls `renderBody` with a new element, so `wrapRootElement`
   * and `wrapPageElement` run again; errors are reported by that render.
   */
  renderBodySync?(element: ReactNode): RenderedMarkup | null
  /** Body markup a `replaceRenderer` plugin rendered itself: splits off what it hoisted. */
  splitBody(html: string): RenderedMarkup
  /**
   * `"portal"` head mode: renders the `Head` export (static markup, no hydration markers). Core
   * marks the head elements of `html` with `data-gatsby-head` (the browser head sync replaces them
   * on navigation), so `<title>`, `<meta>` and the like belong there; `head` is for what the
   * renderer keeps in `<head>` itself, e.g. stylesheets with a precedence.
   */
  renderHead(element: ReactElement): RenderedMarkup
  /**
   * Renders the document (`html.js`) to static markup. `element.props.body` is the page markup and
   * must appear in the output unchanged (a renderer may clone the element, e.g. to protect the
   * body's comments, if the original comes back byte for byte); the head placeholders core puts into
   * `headComponents` must keep their exact markup. The result may start with a doctype.
   */
  renderDocument(element: ReactElement): string
}

/** React 19's `onCaughtError` / `onUncaughtError` root option (`errorBoundary`: caught errors only). */
export type RootErrorHandler = (
  error: unknown,
  errorInfo: { componentStack?: string | null; errorBoundary?: unknown },
) => void

export interface RendererClient {
  /** Hydrates the server markup in `container`, or renders into it when it is empty. */
  mount(
    element: ReactElement,
    container: Element,
    options: {
      /**
       * For hydration issues the renderer recovered from. `kind: "warning"` shows the issue as a
       * warning in the develop hydration report (default: error).
       */
      onRecoverableError(
        error: unknown,
        info?: { componentStack?: string; kind?: "error" | "warning" },
      ): void
      /**
       * React 19's root options for errors an error boundary caught and errors no boundary caught
       * (the `onCaughtError` / `onUncaughtError` browser APIs), for hydration and for an empty
       * container. `undefined` when no plugin implements the API: the renderer keeps its default
       * reporting then. A renderer without these options ignores them (react-dom 18).
       */
      onCaughtError?: RootErrorHandler
      onUncaughtError?: RootErrorHandler
    },
  ): void
}
