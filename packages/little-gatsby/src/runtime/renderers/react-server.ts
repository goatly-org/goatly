import { Writable } from "node:stream"
import {
  renderToPipeableStream,
  renderToStaticMarkup,
  renderToString,
  version,
} from "react-dom/server"
import DefaultHtml, { type HtmlProps } from "../default-html"
import { escapeRawText } from "../head-markup"
import { splitPreamble } from "../preamble"
import { renderDefaultDocument } from "./document-template"
import { LEGACY_REACT } from "./react"
import type { RendererServer } from "./types"

const REACT18_VIEW_SIZE = 2048
/** react-dom 19 never writes a completed boundary of at most this many bytes out of place */
const INLINE_BOUNDARY_BYTES = 500
/** the start and end of a completed Suspense boundary */
const BOUNDARY_MARKERS = /<!--(\/?)\$-->/g
/** not a prerelease of react-dom (see `boundariesInPlace`) */
const REACT_RELEASE = /^\d+\.\d+\.\d+$/.test(version)
/**
 * The build's SSR bundle (a define; off in develop, in unit tests and with
 * `LITTLE_GATSBY_SSR_FAST_PATH=false`): the default html.js from a string template.
 */
const FAST_PATH =
  typeof __LITTLE_GATSBY_SSR_FAST_PATH__ !== "undefined" && __LITTLE_GATSBY_SSR_FAST_PATH__
/** the markup `document-template.ts` writes is react-dom 19's */
const DOCUMENT_TEMPLATE = FAST_PATH && !LEGACY_REACT && version.startsWith("19.")

/**
 * Renders the whole tree, waiting for every Suspense boundary (React.lazy, suspending data), with
 * `renderToPipeableStream` – the API Gatsby 5 uses, available in react-dom 18 and 19 (on 19 the
 * output is byte-identical to `prerenderToNodeStream` from react-dom/static, which 18 lacks).
 * Piping only starts in `onAllReady`, so the output has no streaming instructions.
 */
export const renderBody: RendererServer["renderBody"] = (element, { ignoreError }) =>
  new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = []
    let settled = false
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      reject(error)
    }
    const sink = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        // react-dom 18's writeStringChunk flushes its whole 2048-byte view when the next multi-byte
        // character does not fit, so the view ends in up to 3 NUL bytes (fixed in react-dom 19)
        if (LEGACY_REACT && chunk.length === REACT18_VIEW_SIZE) {
          let end = chunk.length
          while (end > chunk.length - 3 && chunk[end - 1] === 0) end--
          if (end !== chunk.length) chunk = chunk.subarray(0, end)
        }
        chunks.push(chunk)
        callback()
      },
      final(callback) {
        if (!settled) {
          settled = true
          resolve(Buffer.concat(chunks).toString("utf8"))
        }
        callback()
      },
    })
    sink.on("error", fail)
    // errors inside a <Suspense> boundary fail the page as well (like Gatsby): React would ship the
    // fallback and the page would be broken without anyone noticing
    let boundaryError: unknown
    const { pipe } = renderToPipeableStream(element, {
      // react-dom 18 also calls onAllReady after onShellError
      onAllReady: () => {
        if (settled) return
        if (boundaryError !== undefined) fail(boundaryError)
        else pipe(sink)
      },
      // errors outside of any <Suspense> – including reach-router redirects (`ignoreError`)
      onShellError: fail,
      onError: (error) => {
        if (!ignoreError(error) && boundaryError === undefined) boundaryError = error
      },
    })
  }).then(splitBody)

/**
 * The fast path of builds: the page in one synchronous `renderToString`, which writes the same
 * markup as `renderBody`'s stream for a page that does not suspend, at a fraction of the cost (no
 * stream, and react-dom never enables its AsyncLocalStorage). `null` – render the page with
 * `renderBody` – when it throws (an error, a router redirect, or a component that suspended
 * outside of any `<Suspense>`) or its boundaries might not be written as the stream writes them
 * (see `boundariesInPlace`).
 */
export const renderBodySync: NonNullable<RendererServer["renderBodySync"]> = (element) => {
  let html: string
  try {
    html = renderToString(element)
  } catch {
    return null
  }
  if (html.includes("<!--$") && !boundariesInPlace(html)) return null
  return splitBody(html)
}

/**
 * Whether `renderBody`'s stream writes the Suspense boundaries of `html` (`renderToString`'s
 * markup) as `renderToString` did: completed, in place. Not when a boundary was left to the client
 * (`<!--$!-->`): something in it suspended or threw.
 *
 * react-dom 18 writes completed boundaries in place. react-dom 19's stream writes one out of place
 * (at the end, moved in by an inline `$RC` script) when it is eligible – more than 500 bytes, or a
 * `<link rel="stylesheet">` with a `precedence` inside – and the bytes before it reach
 * `progressiveChunkSize`. Those bytes include the fallbacks React rendered, which
 * `renderToString`'s markup does not show, so the size of the page says nothing. Hence, with
 * react-dom 19, no boundary may be eligible:
 * - every boundary has at most 500 bytes and no boundary in it (whose fallback would count towards
 *   its size);
 * - no stylesheet has a precedence (React writes them at the start, marked `data-precedence`,
 *   wherever they were rendered);
 * - a react-dom release: prereleases (canary, experimental) also write boundaries with images out of
 *   place.
 *
 * Unbalanced markers (a marker in `dangerouslySetInnerHTML`): not in place.
 */
function boundariesInPlace(html: string): boolean {
  if (html.includes("<!--$!-->") || html.includes("<!--$?-->")) return false
  if (LEGACY_REACT) return true
  if (!REACT_RELEASE || html.includes("data-precedence")) return false
  let start = -1
  BOUNDARY_MARKERS.lastIndex = 0
  for (let match; (match = BOUNDARY_MARKERS.exec(html));) {
    if (!match[1]) {
      if (start !== -1) return false
      start = BOUNDARY_MARKERS.lastIndex
      continue
    }
    if (start === -1) return false
    // (UTF-8: at least one byte per UTF-16 code unit, at most three)
    const length = match.index - start
    if (
      length > INLINE_BOUNDARY_BYTES ||
      (length * 3 > INLINE_BOUNDARY_BYTES &&
        Buffer.byteLength(html.slice(start, match.index)) > INLINE_BOUNDARY_BYTES)
    )
      return false
    start = -1
  }
  return start === -1
}

/** React 19 emits the hoisted Head elements at the start of the body markup; React 18 does not hoist */
export const splitBody: RendererServer["splitBody"] = (html) => {
  if (LEGACY_REACT) return { html, head: "" }
  const { preamble, body } = splitPreamble(html)
  return { html: body, head: preamble }
}

export const renderHead: RendererServer["renderHead"] = (element) => {
  const html = renderToStaticMarkup(element)
  return { html: LEGACY_REACT ? unescapeLegacyRawText(html) : html, head: "" }
}

// exactly what React 18's escapeTextForBrowser produces
const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#x27;": "'",
}
const decode = (text: string) => text.replace(/&(?:amp|lt|gt|quot|#x27);/g, (e) => ENTITIES[e]!)

/**
 * react-dom 18 HTML-escapes text children of `<script>`/`<style>` (`{&quot;@type&quot;…}` would be
 * invalid JSON-LD), but writes `dangerouslySetInnerHTML` as it is; escaped text never contains a
 * raw `<`, `>`, `"` or `'`. Gives each script and style its source text in `escapeRawText`'s form
 * (renderHead's contract). The text is decoded only after its end was found: a decoded
 * `&lt;/script&gt;` would close the element early.
 */
export function unescapeLegacyRawText(html: string): string {
  return html.replace(
    /(<(script|style)(?:\s[^>]*)?>)([\s\S]*?)(<\/\2>)/g,
    (_, open: string, tag: "script" | "style", inner: string, close: string) =>
      open + escapeRawText(/[<>"']/.test(inner) ? inner : decode(inner), tag) + close,
  )
}

export const renderDocument: RendererServer["renderDocument"] = (element) => {
  // builds of sites without src/html.js: a string template, for what it supports
  if (DOCUMENT_TEMPLATE && element.type === DefaultHtml) {
    const html = renderDefaultDocument(element.props as HtmlProps)
    if (html !== null) return html
  }
  return renderToStaticMarkup(element)
}
