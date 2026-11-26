import { Writable } from "node:stream"
import { renderToPipeableStream, renderToStaticMarkup } from "react-dom/server"
import { escapeRawText } from "../head-markup"
import { splitPreamble } from "../preamble"
import { LEGACY_REACT } from "./react"
import type { RendererServer } from "./types"

const REACT18_VIEW_SIZE = 2048

/**
 * Renders the whole tree, waiting for every Suspense boundary (React.lazy, suspending data), with
 * `renderToPipeableStream` – the API Gatsby 5 uses, available in react-dom 18 and 19 (on 19 the
 * output is byte-identical to `prerenderToNodeStream` from react-dom/static, which 18 lacks).
 * Piping only starts in `onAllReady`, so the output has no streaming instructions.
 */
export const renderBody: RendererServer["renderBody"] = (element, { ignoreError }) =>
  new Promise<string>((resolve, reject) => {
    const chunks: Array<Buffer | string> = []
    let bytes = false
    let settled = false
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      reject(error)
    }
    const sink = new Writable({
      // (react-dom's Bun build writes the markup as strings, hundreds of short ones per page: a
      // Buffer for each, concatenated and decoded again, was a large part of the render time)
      decodeStrings: false,
      write(chunk: Buffer | string, _encoding, callback) {
        if (typeof chunk === "string") {
          chunks.push(chunk)
          return callback()
        }
        bytes = true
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
          // (the Node build writes Uint8Array views, and long strings as they are)
          resolve(
            bytes
              ? Buffer.concat(
                  chunks.map((c) => (typeof c === "string" ? Buffer.from(c) : c)),
                ).toString("utf8")
              : chunks.join(""),
          )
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

export const renderDocument: RendererServer["renderDocument"] = (element) =>
  renderToStaticMarkup(element)
