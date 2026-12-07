import { cloneElement, createElement, Fragment, type ReactNode } from "react"
import {
  BOUNDARY_REVEAL_RUNTIME,
  renderToPipeableStream,
  renderToString,
} from "@tanstack/redact/server"
import type { RendererServer } from "goatly/node"
import { splitPreamble } from "goatly/runtime/preamble"
import { clientRenderPendingBoundaries, spliceSuspenseBoundaries } from "./suspense-splice"

/**
 * goatly's server rendering with TanStack Redact. `react` is Redact here (goatly-
 * redact's Vite plugin resolves React specifiers to Redact in the SSR bundle and dev SSR).
 */

/**
 * The document (html.js) is rendered with `renderToString` without Redact's own comments (text
 * separators, Suspense markers) – what `renderToStaticMarkup` would be, if it did not drop every
 * HTML comment, including those of `dangerouslySetInnerHTML` (html.js and onRenderBody content).
 * The comments of the page markup, which hydration needs, are kept out of the way as tokens.
 */
const REDACT_MARKERS = /<!--(?: |\/?\$[?!E]?\d*)-->/g
const COMMENT_TOKEN = /__goatly_comment_(\d+)__/g
/** renders of a page whose streamed output could not be put in place (see renderToStringAsync) */
const MAX_SUSPENSE_PASSES = 10
/**
 * A render that has not finished after this many seconds is aborted. With Redact, a component that
 * suspends on a promise it creates itself (`use(new Promise(…))`, a query client created in the
 * same component) is rendered again and again – React replays such a component with the resolved
 * value, Redact does not – and the build would never end.
 */
const RENDER_TIMEOUT_S = renderTimeout(process.env.GOATLY_RENDER_TIMEOUT)

/** seconds (default 30); 0, a negative number, Infinity or a non-number turn the timeout off */
function renderTimeout(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return 30
  const seconds = Number(value)
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined
}

/**
 * Rendered before the tree, on the server only: Redact writes the resources it hoists (stylesheets
 * with a precedence, async scripts, `preload()`/`preinit()` hints) at the very start of the output,
 * before this element, so everything before it goes into `<head>`, and it is removed again.
 */
const BODY_START_ID = "__goatly_body_start"
const BODY_START = `<template id="${BODY_START_ID}"></template>`
/**
 * Renders the page at the root of the tree for `useId`, as in the browser, though it comes after
 * BODY_START here (@goatly/redact's use-id patch of Redact, see redact-patches/use-id.ts)
 */
function TreeRoot({ children }: { children: ReactNode }) {
  return children
}
;(TreeRoot as unknown as Record<symbol, boolean>)[Symbol.for("goatly.redact.treeRoot")] = true
const withBodyStart = (element: ReactNode) =>
  createElement(
    Fragment,
    null,
    createElement("template", { id: BODY_START_ID }),
    createElement(TreeRoot, null, element),
  )

/** Splits rendered markup at BODY_START: the hoisted resources, and the markup itself. */
function splitAtBodyStart(html: string): { hoisted: string; markup: string } {
  const at = html.indexOf(BODY_START)
  if (at === -1) return { hoisted: "", markup: html }
  return { hoisted: html.slice(0, at), markup: html.slice(at + BODY_START.length) }
}

/**
 * One render of the whole tree with Redact's `renderToPipeableStream`, resolved when every Suspense
 * boundary is done. Errors outside of any boundary (`onShellError`) reject – including reach-router
 * redirects (core catches those). Errors inside a `<Suspense>` boundary fail the page as well (like
 * Gatsby), except those `ignoreError` accepts: the fallback would be shipped and the page would be
 * broken without anyone noticing.
 */
function renderOnce(element: ReactNode, ignoreError: (error: unknown) => boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false
    let boundaryError: { error: unknown } | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const fail = (error: unknown) => {
      clearTimeout(timer)
      if (settled) return
      settled = true
      reject(error)
    }
    const succeed = (html: string) => {
      clearTimeout(timer)
      if (settled) return
      settled = true
      resolve(html)
    }
    const parts: string[] = []
    const { pipe, abort } = renderToPipeableStream(element as any, {
      onShellError: fail,
      onError: (error) => {
        if (!ignoreError(error) && !boundaryError) boundaryError = { error }
      },
    })
    if (RENDER_TIMEOUT_S !== undefined)
      timer = setTimeout(
        () => {
          const error = new Error(
            `The page did not finish rendering within ${RENDER_TIMEOUT_S} s (GOATLY_RENDER_TIMEOUT). A component inside <Suspense> that suspends on a promise it creates itself (use() of a promise made during render, a query client created in the same component) is rendered again and again by Redact: create the promise or client at module level or in a component above the <Suspense> boundary.`,
          )
          abort(error)
          fail(error)
        },
        Math.min(RENDER_TIMEOUT_S * 1000, 2 ** 31 - 1),
      )
    pipe({
      write: (chunk: string) => void parts.push(chunk),
      end: () => (boundaryError ? fail(boundaryError.error) : succeed(parts.join(""))),
      destroy: (error?: unknown) => fail(error ?? new Error("Rendering the page failed")),
    })
  })
}

/**
 * Renders the whole tree to static markup, waiting for every Suspense boundary (React.lazy,
 * suspending data). Redact streams a boundary that suspended out of order (fallback, then the
 * content in a hidden element with a script that moves it into place), even when everything has
 * resolved before the output is read. A static page should contain its content in place, so the
 * boundaries are put in place here (see suspense-splice.ts), with the resource hints written after
 * the shell for `<head>`. Redact retried only the suspended boundaries, with the state and contexts
 * of their ancestors (e.g. a query client created in a component's state), like React.
 */
async function renderToStringAsync(
  element: ReactNode,
  ignoreError: (error: unknown) => boolean,
): Promise<{ html: string; head: string }> {
  const tree = withBodyStart(element)
  for (let pass = 1; pass <= MAX_SUSPENSE_PASSES; pass++) {
    const html = await renderOnce(tree, ignoreError)
    let out = { html, head: "" }
    if (html.includes(BOUNDARY_REVEAL_RUNTIME)) {
      const spliced = spliceSuspenseBoundaries(html, BOUNDARY_REVEAL_RUNTIME)
      // output of an unknown form (another Redact version?): render again – the lazy components
      // and cached promises it waited for are resolved now, so the next render may complete
      if (!spliced) continue
      out = spliced
    }
    const { hoisted, markup } = splitAtBodyStart(out.html)
    return { html: markup, head: hoisted + out.head }
  }
  throw new Error(
    `The page still suspends after ${MAX_SUSPENSE_PASSES} renders. Components that suspend must cache what they wait for (React.lazy, or use() with a promise created outside of render).`,
  )
}

export const renderBody: RendererServer["renderBody"] = (element, { ignoreError }) =>
  renderToStringAsync(element, ignoreError)

export const splitBody: RendererServer["splitBody"] = (bodyHtml) => {
  // replaceRenderer: its renderToString leaves boundaries that suspended pending
  const html = bodyHtml.includes("<!--$?") ? clientRenderPendingBoundaries(bodyHtml) : bodyHtml
  const { preamble, body } = splitPreamble(html)
  return { html: body, head: preamble }
}

/**
 * The Head export, with `renderToString` without Redact's markers (`renderToStaticMarkup` would
 * also drop `<!--` in scripts). Rendered in a `<head>`, so its `<title>`/`<meta>`/`<link>` stay in
 * the Head markup (they are only hoisted from outside of `<head>`); the resources Redact hoists
 * (e.g. a stylesheet with a precedence) are written right after `<head>`. Those Redact adopts in
 * the browser like the page's: they are not the head sync's elements (`head`, unmarked).
 */
export const renderHead: RendererServer["renderHead"] = (element) => {
  const { hoisted, markup } = splitAtBodyStart(
    renderToString(createElement("head", null, withBodyStart(element)) as any).replace(
      REDACT_MARKERS,
      "",
    ),
  )
  return { html: markup, head: hoisted.replace(/^<head>/, "") }
}

/**
 * html.js gets the page markup with its comments as tokens (see REDACT_MARKERS): the comments
 * hydration needs survive the removal of Redact's own markers from the document.
 */
export const renderDocument: RendererServer["renderDocument"] = (element) => {
  const body: string = (element.props as { body?: string }).body ?? ""
  const comments: string[] = []
  const tokenizedBody = body.replace(
    /<!--[\s\S]*?-->/g,
    (comment) => `__goatly_comment_${comments.push(comment) - 1}__`,
  )
  return renderToString(cloneElement(element, { body: tokenizedBody } as any) as any)
    .replace(REDACT_MARKERS, "")
    .replace(COMMENT_TOKEN, (token, i) => comments[Number(i)] ?? token)
}
