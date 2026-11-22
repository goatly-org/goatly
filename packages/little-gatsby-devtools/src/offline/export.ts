import { once } from "node:events"
import { nodeJsonLine, readNode } from "../handlers"
import type { QueryTarget } from "./queries"

// `export`: the nodes as NDJSON on stdout (a redirect writes the file).

export interface ExportOptions {
  type?: string
  /** a node's JSON over this is written as a stub with "$truncated" (valid JSON) */
  maxBytes: number
  stdout: NodeJS.WritableStream
  /** diagnostics: a stub for a node over maxBytes */
  warn: (message: string) => void
}

/** writes the nodes (of a type) as JSON lines, in the store's order (insertion order) */
export async function writeExport(target: QueryTarget, options: ExportOptions): Promise<void> {
  const { store } = target
  const { maxBytes } = options
  const ids = options.type ? store.getNodeIdsByType(options.type) : store.inspect().ids()
  const lines = function* () {
    for (const id of ids) {
      const value = readNode(store, id)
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
}

/** the most bytes buffered before a write */
const CHUNK = 64 * 1024

/**
 * Writes lines (each followed by a newline) in chunks, waiting for "drain"; stops quietly when the
 * reader went away (EPIPE: e.g. `| head`), rejects on other stream errors.
 */
export async function writeLines(
  stream: NodeJS.WritableStream,
  lines: Iterable<string>,
): Promise<void> {
  let failed: Error | undefined
  const onError = (error: Error) => (failed ??= error)
  stream.on("error", onError)
  try {
    let chunk = ""
    const flush = async () => {
      const text = chunk
      chunk = ""
      // (an error while waiting rejects: `failed` has it)
      if (!stream.write(text) && !failed) await once(stream, "drain").catch(() => {})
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
  if (failed && (failed as NodeJS.ErrnoException).code !== "EPIPE") throw failed
}
