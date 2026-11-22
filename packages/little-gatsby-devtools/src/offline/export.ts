import { once } from "node:events"
import fs from "node:fs"
import path from "node:path"
import type { OfflineSource } from "./open"
import { exportLines, type QueryTarget } from "./queries"

// `export`: the nodes as NDJSON, to stdout or to a new file (never next to the store or inside the
// input: the target is checked on its real path before it is created, with "wx" unless --force).

/** an export target that is refused (the CLI exits with 2) */
export class ExportError extends Error {
  override name = "ExportError"
}

/** realpath of a path that may not exist yet (its directory must) */
function realTarget(file: string): string {
  const abs = path.resolve(file)
  let dir: string
  try {
    dir = fs.realpathSync(path.dirname(abs))
  } catch {
    throw new ExportError(`${file}: the directory ${path.dirname(abs)} does not exist`)
  }
  const target = path.join(dir, path.basename(abs))
  try {
    // (an existing link: where it points)
    return fs.realpathSync(target)
  } catch {
    return target
  }
}

function realOr(file: string): string {
  try {
    return fs.realpathSync(file)
  } catch {
    return path.resolve(file)
  }
}

const inside = (file: string, dir: string) => {
  const rel = path.relative(dir, file)
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

/**
 * The real path an export may write to: not inside the store's directory, not inside the input
 * (a directory) and not the input itself (a file). Throws ExportError.
 */
export function exportTarget(file: string, source: OfflineSource): string {
  const target = realTarget(file)
  const location = realOr(source.location)
  const input = realOr(source.input)
  let inputIsDir = false
  try {
    inputIsDir = fs.statSync(input).isDirectory()
  } catch {}
  if (inside(target, location))
    throw new ExportError(`${file}: refusing to write inside the store's directory (${location})`)
  if (inputIsDir ? inside(target, input) : target === input)
    throw new ExportError(
      `${file}: refusing to write ${inputIsDir ? "inside " : "over "}the input (${input})`,
    )
  return target
}

export interface ExportOptions {
  type?: string
  /** a node's JSON over this is written as a stub (default 5 MB) */
  maxBytes?: number
  /** a file (null: `stdout`) */
  out: string | null
  /** overwrite an existing `out` */
  force?: boolean
  stdout: NodeJS.WritableStream
  /** diagnostics: a stub for a node over maxBytes */
  warn: (message: string) => void
}

export interface ExportResult {
  lines: number
  truncated: number
  /** the file written (null: stdout) */
  file: string | null
}

/** writes the nodes as NDJSON (throws ExportError for a refused or existing target) */
export async function writeExport(
  target: QueryTarget,
  options: ExportOptions,
): Promise<ExportResult> {
  let stream = options.stdout
  let file: string | null = null
  if (options.out !== null) {
    file = exportTarget(options.out, target.source)
    let fd: number
    try {
      fd = fs.openSync(file, options.force ? "w" : "wx", 0o644)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      throw new ExportError(
        code === "EEXIST"
          ? `${options.out}: the file exists (--force overwrites it)`
          : `${options.out}: ${(error as Error).message}`,
      )
    }
    stream = fs.createWriteStream(file, { fd })
  }
  let lines = 0
  let truncated = 0
  const rows = (function* () {
    for (const line of exportLines(target, { type: options.type, maxBytes: options.maxBytes })) {
      lines++
      if (line.truncated) {
        truncated++
        options.warn(
          `${line.id}: the node's JSON is over ${options.maxBytes ?? "5 MB"} bytes: written as a stub with "$truncated" (--max-node-bytes)`,
        )
      }
      yield line.line
    }
  })()
  try {
    await writeLines(stream, rows)
  } finally {
    if (file !== null) {
      const ended = once(stream, "close")
      stream.end()
      await ended
    }
  }
  return { lines, truncated, file }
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
