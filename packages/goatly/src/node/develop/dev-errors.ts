import fs from "node:fs"
import { SourceMap } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { ErrorPayload, ViteDevServer } from "vite"
import type { QueryProblem } from "../query/compile"
import {
  DEV_ERRORS_EVENT,
  DEV_ERRORS_FIXED_EVENT,
  RUNTIME_ERROR_EVENT,
} from "../../runtime/dev-errors"

/**
 * Develop: the errors Vite's overlay shows besides its own (see runtime/dev-errors.ts) – the site's
 * query errors, the pages that failed to render on the server, and uncaught errors in the browser,
 * each with the place in the source and a code frame.
 */

type OverlayError = ErrorPayload["err"]

/** lines of code shown around the error's line */
const FRAME_CONTEXT = 2
const MAX_MESSAGE_LENGTH = 10_000
const MAX_STACK_LENGTH = 50_000

/** a position in a stack frame: a URL or path (POSIX, Windows or `file://`), then `:line:column` */
const FRAME_POSITION_RE =
  /((?:https?|file):\/\/[^\s()]+?|(?:[A-Za-z]:[\\/]|\/)[^\s()]*?):(\d+):(\d+)/

const isDependency = (file: string) => /[\\/]node_modules[\\/]|^\/@(?:vite|id)\//.test(file)

/** `line` and `column` 1-based; the frame ends with a newline (Vite's overlay only shows it then) */
export function codeFrame(source: string, line: number, column: number): string {
  const lines = source.split(/\r?\n/)
  if (line < 1 || line > lines.length) return ""
  const first = Math.max(1, line - FRAME_CONTEXT)
  const last = Math.min(lines.length, line + FRAME_CONTEXT)
  const width = String(last).length
  let frame = ""
  for (let n = first; n <= last; n++) {
    const text = lines[n - 1]!
    // (numbers aligned left, like Vite's frames: the overlay trims the frame's first line)
    frame += `${String(n).padEnd(width)} | ${text}\n`
    if (n === line) {
      // (tabs kept, so that the caret is below the column)
      const indent = text.slice(0, Math.max(0, column - 1)).replace(/[^\t]/g, " ")
      frame += `${" ".repeat(width)} | ${indent}^\n`
    }
  }
  return frame
}

function readSource(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8")
  } catch {
    return undefined
  }
}

/** The place in the source of an error: its file, line and column, and a code frame. */
function located(file: string, line?: number, column?: number) {
  const source = line ? readSource(file) : undefined
  return {
    id: file,
    ...(line ? { loc: { file, line, column: column ?? 1 } } : {}),
    ...(source && line ? { frame: codeFrame(source, line, column ?? 1) } : {}),
  }
}

/** The first frame of a stack in the site's own code (a path, not a URL): where to show a frame. */
function firstOwnFrame(stack: string) {
  for (const line of stack.split("\n").slice(1)) {
    const m = FRAME_POSITION_RE.exec(line)
    if (!m || /^https?:/.test(m[1]!)) continue
    const file = m[1]!.startsWith("file:") ? fileURLToPath(m[1]!) : m[1]!
    if (!isDependency(file) && fs.existsSync(file)) return { file, line: +m[2]!, column: +m[3]! }
  }
  return undefined
}

/** Leaves out the frames in dependencies (React's internals): one line says how many. */
function withoutDependencyFrames(stack: string): string {
  const out: string[] = []
  let skipped = 0
  const flush = () => {
    if (skipped) out.push(`    … ${skipped} frame${skipped === 1 ? "" : "s"} in node_modules`)
    skipped = 0
  }
  for (const line of stack.split("\n")) {
    const m = FRAME_POSITION_RE.exec(line)
    if (m && isDependency(m[1]!.replace(/^https?:\/\/[^/]+/, ""))) skipped++
    else {
      flush()
      out.push(line)
    }
  }
  flush()
  return out.join("\n")
}

/** An error with a stack whose positions are in the source files: shown at its first own frame. */
function stackError(plugin: string, message: string, stack: string): OverlayError {
  const own = firstOwnFrame(stack)
  return {
    plugin,
    message,
    stack: withoutDependencyFrames(stack),
    ...(own ? located(own.file, own.line, own.column) : {}),
  }
}

function queryError(problems: QueryProblem[]): OverlayError | undefined {
  const [problem] = problems
  if (!problem) return undefined
  const more =
    problems.length > 1
      ? `\n\n…and ${problems.length - 1} more error${problems.length === 2 ? "" : "s"} in the site's queries (see the terminal).`
      : ""
  return {
    plugin: "goatly:graphql",
    message: `${problem.message}${more}`,
    stack: "",
    ...located(problem.file, problem.line, problem.column),
  }
}

export function createDevErrors(vite: ViteDevServer) {
  const environment = vite.environments.client
  const hot = environment.hot
  /** errors of the whole site, by kind (they break `gatsby build`) */
  const siteErrors = new Map<"queries" | "staticQueries", OverlayError>()
  /** the errors of single pages, by kind and page path */
  const pageErrors = {
    query: new Map<string, OverlayError>(),
    ssr: new Map<string, OverlayError>(),
  }
  const sourceMaps = new WeakMap<object, SourceMap>()

  const errorFor = (pagePath: string) =>
    siteErrors.get("queries") ??
    siteErrors.get("staticQueries") ??
    pageErrors.query.get(pagePath) ??
    pageErrors.ssr.get(pagePath)

  function setSiteError(kind: "queries" | "staticQueries", error: OverlayError | undefined) {
    const before = siteErrors.get(kind)
    if (before?.message === error?.message && before?.loc?.line === error?.loc?.line) return
    if (error) siteErrors.set(kind, error)
    else siteErrors.delete(kind)
    // the site's error now: the new one, or the one that is left. Without one, the overlay of
    // the fixed error closes, and a page that crashed on it starts again.
    const current = siteErrors.get("queries") ?? siteErrors.get("staticQueries")
    if (current) hot.send({ type: "error", err: current })
    else hot.send(DEV_ERRORS_FIXED_EVENT, {})
  }

  /** a position in a module the browser loaded → the position in its source file */
  async function originalPosition(url: string, line: number, column: number) {
    let pathname: string
    try {
      const parsed = new URL(url)
      pathname = parsed.pathname + parsed.search
    } catch {
      return undefined
    }
    const mod = await environment.moduleGraph.getModuleByUrl(pathname).catch(() => undefined)
    const map = mod?.transformResult?.map
    // (a module without a map has `{ mappings: "" }`)
    if (!mod?.file || !map || !("sources" in map) || !map.mappings) return undefined
    let sourceMap = sourceMaps.get(map)
    if (!sourceMap) {
      sourceMap = new SourceMap({
        version: 3,
        file: map.file ?? "",
        sourceRoot: "",
        sourcesContent: [],
        sources: map.sources.map((source) => source ?? ""),
        names: map.names,
        mappings: map.mappings,
      })
      sourceMaps.set(map, sourceMap)
    }
    const entry = sourceMap.findEntry(line - 1, column - 1) as Partial<{
      originalSource: string
      originalLine: number
      originalColumn: number
    }>
    if (entry.originalLine === undefined || !entry.originalSource) return undefined
    const source = entry.originalSource.startsWith("file:")
      ? fileURLToPath(entry.originalSource)
      : path.resolve(path.dirname(mod.file), entry.originalSource)
    return { file: source, line: entry.originalLine + 1, column: (entry.originalColumn ?? 0) + 1 }
  }

  /** A browser's stack with the positions in the source files (absolute paths: Vite links them). */
  async function mapStack(stack: string): Promise<string> {
    const lines = await Promise.all(
      stack.split("\n").map(async (line) => {
        const m = FRAME_POSITION_RE.exec(line)
        // (not the frames of dependencies: withoutDependencyFrames leaves them out anyway, and
        // the source map of a pre-bundled package like react-dom is large)
        if (!m || !/^https?:/.test(m[1]!) || isDependency(m[1]!)) return line
        const position = await originalPosition(m[1]!, +m[2]!, +m[3]!)
        if (!position) return line
        return (
          line.slice(0, m.index) +
          `${position.file}:${position.line}:${position.column}` +
          line.slice(m.index + m[0].length)
        )
      }),
    )
    return lines.join("\n")
  }

  hot.on(DEV_ERRORS_EVENT, (data: any, client) => {
    if (typeof data?.path !== "string") return
    const error = errorFor(data.path)
    if (error) client.send({ type: "error", err: error })
  })

  hot.on(RUNTIME_ERROR_EVENT, async (data: any, client) => {
    if (typeof data?.path !== "string" || typeof data.message !== "string") return
    // an error of the dev server explains the page's error better (e.g. the query that failed)
    if (errorFor(data.path)) return
    const name = typeof data.name === "string" ? data.name : "Error"
    const message = data.message.slice(0, MAX_MESSAGE_LENGTH)
    let stack = typeof data.stack === "string" ? data.stack.slice(0, MAX_STACK_LENGTH) : ""
    try {
      stack = await mapStack(stack)
    } catch {}
    client.send({
      type: "error",
      err: stackError("goatly:browser", `Uncaught ${name}: ${message}`, stack),
    })
  })

  return {
    /**
     * The errors of the site's queries: of their last extraction ("queries"), and of running the
     * static queries ("staticQueries").
     */
    setSiteProblems(kind: "queries" | "staticQueries", problems: QueryProblem[]) {
      setSiteError(kind, queryError(problems))
    },
    pageQueryFailed(pagePath: string, componentPath: string, messages: string[]) {
      pageErrors.query.set(pagePath, {
        plugin: "goatly:graphql",
        message: `The page query of "${pagePath}" failed:\n\n${messages.join("\n")}`,
        stack: "",
        ...located(componentPath),
      })
    },
    serverRenderFailed(pagePath: string, error: unknown) {
      const e = error instanceof Error ? error : new Error(String(error))
      pageErrors.ssr.set(
        pagePath,
        stackError(
          "goatly:ssr",
          `Server-side rendering of "${pagePath}" failed: ${e.message}\n\n\`gatsby build\` fails on this error. In development, the page falls back to rendering in the browser.`,
          e.stack ?? "",
        ),
      )
    },
    /** the page's query ran, or the page rendered on the server, without an error */
    pageSucceeded(kind: "query" | "ssr", pagePath: string) {
      pageErrors[kind].delete(pagePath)
    },
  }
}

export type DevErrors = ReturnType<typeof createDevErrors>
