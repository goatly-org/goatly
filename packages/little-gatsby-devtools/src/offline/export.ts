import { once } from "node:events"
import { nodeJsonLine } from "../handlers"
import { readValue, UnreadableNode, type QueryTarget } from "./queries"

// `export`: the nodes as NDJSON on stdout (a redirect writes the file).

export interface ExportOptions {
  type?: string
  /** a node's JSON over this is written as a stub with "$truncated" (valid JSON) */
  maxBytes: number
  stdout: NodeJS.WritableStream
  /** diagnostics: a stub for a node over maxBytes */
  warn: (message: string) => void
  /** a node whose value cannot be read (written as a stub with "$error") */
  error: (message: string) => void
}

/**
 * Writes the nodes (of a type) as JSON lines, in the store's order (insertion order). Resolves
 * with the number of nodes that could not be read.
 */
export async function writeExport(target: QueryTarget, options: ExportOptions): Promise<number> {
  const { store } = target
  const { maxBytes } = options
  const ids = options.type ? store.getNodeIdsByType(options.type) : store.inspect().ids()
  let unreadable = 0
  const lines = function* () {
    for (const id of ids) {
      let value: unknown
      try {
        value = readValue(target, id)
      } catch (error) {
        if (!(error instanceof UnreadableNode)) throw error
        unreadable++
        options.error(`${id}: ${error.reason}: written as a stub with "$error" (check --decode)`)
        yield JSON.stringify({
          id,
          internal: { type: error.meta.type },
          $error: `the value cannot be read: ${error.reason}`,
        })
        continue
      }
      if (value === undefined) continue
      const { json, truncated } = nodeJsonLine(value, maxBytes)
      if (!truncated) {
        yield json
        continue
      }
      options.warn(
        `${id}: the node's JSON is over ${maxBytes} bytes: written as a stub with "$truncated" (--max-node-bytes)`,
      )
      yield JSON.stringify({
        id,
        internal: { type: store.getNodeType(id) ?? null },
        $truncated: `the node's JSON is over ${maxBytes} bytes`,
      })
    }
  }
  await writeLines(options.stdout, lines())
  return unreadable
}

/** the most bytes buffered before a write */
const CHUNK = 64 * 1024

/**
 * Writes lines (each followed by a newline) in chunks, waiting for "drain"; stops quietly when the
 * reader went away (EPIPE: e.g. `| head`, or the stream already closed by it), rejects on other
 * stream errors.
 */
export async function writeLines(
  stream: NodeJS.WritableStream,
  lines: Iterable<string>,
): Promise<void> {
  if ((stream as { destroyed?: boolean }).destroyed) return
  let failed: Error | undefined
  const onError = (error: Error) => (failed ??= error)
  stream.on("error", onError)
  try {
    let chunk = ""
    const flush = async () => {
      const text = chunk
      chunk = ""
      let ok: boolean
      try {
        ok = stream.write(text)
      } catch (error) {
        // (Bun throws EPIPE here)
        failed ??= error as Error
        return
      }
      // (an error while waiting rejects: `failed` has it)
      if (!ok && !failed) await once(stream, "drain").catch(() => {})
    }
    for (const line of lines) {
      if (failed) break
      chunk += `${line}\n`
      if (chunk.length >= CHUNK) await flush()
    }
    if (chunk && !failed) await flush()
  } finally {
    stream.off("error", onError)
  }
  if (failed && !isClosedPipe(failed)) throw failed
}

/** the reader of a stream went away (or it was destroyed after that) */
export function isClosedPipe(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code
  return code === "EPIPE" || code === "ERR_STREAM_DESTROYED"
}
