import { Writable } from "node:stream"
import { renderToPipeableStream, renderToStaticMarkup } from "react-dom/server"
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

/** React 19 emits the hoisted Head elements at the start of the body markup; React 18 does not hoist */
export const splitBody: RendererServer["splitBody"] = (html) => {
  if (LEGACY_REACT) return { html, head: "" }
  const { preamble, body } = splitPreamble(html)
  return { html: body, head: preamble }
}

export const renderHead: RendererServer["renderHead"] = (element) => ({
  html: renderToStaticMarkup(element),
  head: "",
})

export const renderDocument: RendererServer["renderDocument"] = (element) =>
  renderToStaticMarkup(element)
