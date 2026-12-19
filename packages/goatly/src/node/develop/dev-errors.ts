import fs from "node:fs"
import { SourceMap } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseSync, type EnvironmentModuleNode, type ErrorPayload, type ViteDevServer } from "vite"
import type { QueryProblem } from "../query/compile"
import {
  DEV_ERRORS_EVENT,
  DEV_ERRORS_FIXED_EVENT,
  DEV_ERRORS_NONE_EVENT,
  RUNTIME_ERROR_EVENT,
} from "../../runtime/dev-errors"

/**
 * Develop: the errors Vite's overlay shows besides its own (see runtime/dev-errors.ts) – the site's
 * query errors, the pages that failed to render on the server, and uncaught errors in the browser,
 * each with the place in the source and a code frame.
 */

/** `goatly`: the kind of the error, by which the page knows the overlays of these errors */
type OverlayError = ErrorPayload["err"] & {
  goatly: "graphql" | "ssr" | "browser"
  /** the site's directory: the page shows the paths of its files without it */
  root: string
}
/** further errors listed below the one that is shown, at most */
const MAX_LISTED = 5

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

interface Position {
  file: string
  line: number
  column: number
  /** the function of the frame, if it has a name */
  fn?: string
}

/** a file of the site's own code that exists: one to show a code frame of */
const isOwnFile = (file: string) => !isDependency(file) && fs.existsSync(file)

/**
 * The position of a stack's line, if the line is a frame: V8's `    at f (file:1:2)`, or
 * Firefox's and Safari's `f@file:1:2` (whose stacks start with a frame; V8's start with the
 * error's message, which may have a position in its text).
 */
function framePosition(line: string) {
  const m = FRAME_POSITION_RE.exec(line)
  if (!m) return undefined
  const before = line.slice(0, m.index)
  return /^\s*at\s/.test(line) || before.endsWith("@") || !before.trim() ? m : undefined
}

/** The name of a frame's function: `Render` of `    at Render (file:1:2)` or `Render@file:1:2`. */
function frameFunction(line: string, m: RegExpExecArray): string | undefined {
  const before = line.slice(0, m.index)
  return (
    /^\s*at (?:async )?(?:new )?([^\s(]+) \($/.exec(before)?.[1] ??
    /([^\s@/<]+)[^\s@]*@$/.exec(before)?.[1]
  )
}

/**
 * The first frame of the dev server's own stack in the site's code (a path, not a URL): where to
 * show a code frame. Only for stacks of this process: it names a file to read.
 */
function firstOwnFrame(stack: string): Position | undefined {
  for (const line of stack.split("\n")) {
    const m = framePosition(line)
    if (!m || /^https?:/.test(m[1]!)) continue
    let file = m[1]!
    try {
      if (file.startsWith("file:")) file = fileURLToPath(file)
    } catch {
      continue
    }
    if (isOwnFile(file)) return { file, line: +m[2]!, column: +m[3]!, fn: frameFunction(line, m) }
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
    // (a frame, not a line of the message that names a file)
    const m = framePosition(line)
    if (m && isDependency(m[1]!.replace(/^https?:\/\/[^/]+/, ""))) skipped++
    else {
      flush()
      out.push(line)
    }
  }
  flush()
  return out.join("\n")
}

/** A hint for an error of GraphQL that a site meets often. */
function queryHint(message: string): string {
  return message.startsWith('Cannot query field "')
    ? "\n\nThe schema has no such field here: browse it in GraphiQL (/___graphql). A field that no node has yet needs a type definition (createSchemaCustomization)."
    : ""
}

/** a file as the messages name it: relative to the site's directory, if it is in it */
export function sitePath(root: string, file: string): string {
  const relative = path.relative(root, file)
  return relative.startsWith("..") || path.isAbsolute(relative)
    ? file
    : relative.replaceAll("\\", "/")
}

/** An import of a name that the module does not export: Rolldown's MISSING_EXPORT, and the importer. */
export const missingExportMessage = (name: string, module: string, importer: string) =>
  `"${name}" is not exported by "${module}", imported by "${importer}".`

/**
 * The browser's message for an import of a name that the module does not export, which fails the
 * linking of the modules (none of them runs): V8's names the module as the import writes it,
 * SpiderMonkey's and JavaScriptCore's only the name.
 */
const MISSING_EXPORT_RE =
  /^The requested module '([^']+)' does not provide an export named '([^']+)'$|^import not found: (\S+)$|^Importing binding name '([^']+)' is not found\.?$/

/** the static imports (and re-exports) of a module's code, and the names it exports */
function moduleRecord(code: string) {
  const { module } = parseSync("module.js", code)
  const name = (n: { kind: string; name: string | null }) =>
    n.kind === "Default" ? "default" : n.kind === "Name" ? n.name : null
  const entries = [
    ...module.staticImports.flatMap((i) =>
      i.entries.map((e) => ({ ...e, moduleRequest: i.moduleRequest })),
    ),
    ...module.staticExports.flatMap((e) => e.entries),
  ]
  return {
    imports: entries.flatMap((e) =>
      e.moduleRequest
        ? [{ from: e.moduleRequest.value, name: name(e.importName), at: e.importName.start ?? 0 }]
        : [],
    ),
    /** (null: `export *`, which may export any name) */
    exports: module.staticExports.flatMap((e) => e.entries.map((x) => name(x.exportName))),
  }
}

/** how long after the dev server's answer a page's own error still counts as following from it */
const ANSWERED_RECENTLY_MS = 2000

/**
 * @param pagePathOf the path of the page that a URL's pathname shows (a client-only route, a
 *   URL without its trailing slash, the 404 page of an unknown URL), if any
 */
export function createDevErrors(
  vite: ViteDevServer,
  pagePathOf: (pathname: string) => string | undefined,
  /** prints an error in the terminal */
  logError: (text: string) => void,
) {
  const environment = vite.environments.client
  const hot = environment.hot
  const { root } = vite.config
  /** a file of the site as the messages name it: relative to the site's directory */
  const short = (file: string) => sitePath(root, file)
  /** ` in Render (src/pages/index.tsx:4)`: the place of an error, for its message */
  const place = (own: Position | undefined) =>
    !own
      ? ""
      : own.fn
        ? ` in ${own.fn} (${short(own.file)}:${own.line})`
        : ` in ${short(own.file)}:${own.line}`

  /** The first of the site's query errors, shown at its place; the others are listed below it. */
  function queryError(problems: QueryProblem[]): OverlayError | undefined {
    // (an error in a fragment is one of each query that uses the fragment: listed once)
    const [problem, ...others] = [
      ...new Map(problems.map((p) => [`${p.file}:${p.line}:${p.column}:${p.message}`, p])).values(),
    ]
    if (!problem) return undefined
    const list = others
      .slice(0, MAX_LISTED)
      .map((p) => `${p.message.split("\n")[0]}\n    at ${p.file}:${p.line ?? 1}:${p.column ?? 1}`)
    if (others.length > list.length)
      list.push(`… ${others.length - list.length} more (see the terminal)`)
    return {
      goatly: "graphql",
      root,
      message: `Query error in ${short(problem.file)}${problem.line ? `:${problem.line}` : ""}\n\n${problem.message}${queryHint(problem.message)}`,
      stack: others.length
        ? `${others.length} more error${others.length === 1 ? "" : "s"} in the site's queries:\n\n${list.join("\n")}`
        : "",
      ...located(problem.file, problem.line, problem.column),
    }
  }

  /** errors of the whole site, by kind (they break `gatsby build`) */
  const siteErrors = new Map<"queries" | "staticQueries", OverlayError>()
  /** the errors of single pages, by kind and page path */
  const pageErrors = {
    query: new Map<string, OverlayError>(),
    ssr: new Map<string, OverlayError>(),
  }
  const sourceMaps = new WeakMap<object, SourceMap>()
  /** when a browser last got an error as the answer to its question (DEV_ERRORS_EVENT) */
  const answered = new WeakMap<object, number>()
  /** the errors a browser reported that its overlay shows: the first, and the ones after it */
  const reported = new WeakMap<
    object,
    {
      errors: {
        key: string
        title: string
        /** the stack, mapped; and another title (of an error that the dev server explains) */
        mapped: Promise<{ title?: string; stack: string; own?: Position }>
      }[]
      sent: number
    }
  >()

  const siteError = () => siteErrors.get("queries") ?? siteErrors.get("staticQueries")
  /** `pathname` is a browser's text: any string */
  const errorFor = (pathname: string) => {
    let pagePath: string | undefined
    try {
      if (pathname.startsWith("/")) pagePath = pagePathOf(pathname)
    } catch {}
    return (
      siteError() ??
      (pagePath === undefined
        ? undefined
        : (pageErrors.query.get(pagePath) ?? pageErrors.ssr.get(pagePath)))
    )
  }

  function setSiteError(kind: "queries" | "staticQueries", error: OverlayError | undefined) {
    const before = siteErrors.get(kind)
    if (before?.message === error?.message && before?.loc?.line === error?.loc?.line) return
    if (error) siteErrors.set(kind, error)
    else siteErrors.delete(kind)
    // The site's error now: the new one, or the one that is left. Without one, the overlay of
    // the fixed error closes, and a page that crashed on it starts again. (An error that is
    // still there after Vite's client closed its overlay for an update: the page asks.)
    const current = siteError()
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
    return mod && sourcePosition(mod, line, column)
  }

  /** a position in a module's code → the position in its source file */
  function sourcePosition(mod: EnvironmentModuleNode, line: number, column: number) {
    const map = mod.transformResult?.map
    // (a module without a map has `{ mappings: "" }`)
    if (!mod.file || !map || !("sources" in map) || !map.mappings) return undefined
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

  /**
   * A browser's stack with the positions in the source files (absolute paths: Vite links them),
   * and the first of them in the site's own code. Only positions in modules that Vite served
   * count: the stack is the browser's text, and must not name the file that is read for the
   * code frame.
   */
  async function mapStack(stack: string): Promise<{ stack: string; own?: Position }> {
    const frames = await Promise.all(
      stack.split("\n").map(async (line) => {
        const m = framePosition(line)
        // (not the frames of dependencies: withoutDependencyFrames leaves them out anyway, and
        // the source map of a pre-bundled package like react-dom is large)
        if (!m || !/^https?:/.test(m[1]!) || isDependency(m[1]!)) return { line }
        const position = await originalPosition(m[1]!, +m[2]!, +m[3]!)
        if (!position) return { line }
        return {
          line:
            line.slice(0, m.index) +
            `${position.file}:${position.line}:${position.column}` +
            line.slice(m.index + m[0].length),
          position: { ...position, fn: frameFunction(line, m) },
        }
      }),
    )
    return {
      stack: frames.map((f) => f.line).join("\n"),
      own: frames.find((f) => f.position && isOwnFile(f.position.file))?.position,
    }
  }

  /**
   * A browser's error for an import of a name that the module does not export (MISSING_EXPORT_RE),
   * as the build reports it: the import in a module the browser loaded of the name from the
   * module that V8 names, or else from a module that does not export it. Printed in the terminal
   * too. Otherwise the stack, mapped.
   */
  async function describeLinkError(message: string, stack: string) {
    const m = MISSING_EXPORT_RE.exec(message)
    if (!m) return mapStack(stack)
    const from = m[1]
    const name = (m[2] ?? m[3] ?? m[4])!
    const mayExport = async (url: string) => {
      const target = await environment.moduleGraph.getModuleByUrl(url).catch(() => undefined)
      const code = target?.transformResult?.code
      const exports = code ? moduleRecord(code).exports : [null]
      return exports.includes(name) || exports.includes(null)
    }
    for (const mod of environment.moduleGraph.idToModuleMap.values()) {
      const code = mod.transformResult?.code
      if (!mod.file || !code?.includes(name) || (from && !code.includes(from))) continue
      for (const i of moduleRecord(code).imports) {
        if (i.name !== name || (from ? i.from !== from : await mayExport(i.from))) continue
        const target = await environment.moduleGraph.getModuleByUrl(i.from).catch(() => undefined)
        // (a pre-bundled dependency: its file in node_modules, as the build names it)
        const optimized = Object.values(environment.depsOptimizer?.metadata.optimized ?? {}).find(
          (d) => d.file === target?.file,
        )
        const text = missingExportMessage(
          name,
          short(optimized?.src ?? target?.file ?? i.from),
          short(mod.file),
        )
        const before = code.slice(0, i.at)
        const own = sourcePosition(mod, before.split("\n").length, i.at - before.lastIndexOf("\n"))
        const frame = own && located(own.file, own.line, own.column).frame
        logError(
          own ? `${text}\n\n${short(own.file)}:${own.line}:${own.column}\n${frame ?? ""}` : text,
        )
        return { title: `SyntaxError: ${text}`, stack, own }
      }
    }
    return mapStack(stack)
  }

  hot.on(DEV_ERRORS_EVENT, (data: any, client) => {
    if (typeof data?.path !== "string") return
    const error = errorFor(data.path)
    // (none: an overlay with the error of another page, or of data that changed, closes)
    if (!error) return client.send(DEV_ERRORS_NONE_EVENT, {})
    answered.set(client, Date.now())
    client.send({ type: "error", err: error })
  })

  hot.on(RUNTIME_ERROR_EVENT, async (data: any, client) => {
    if (typeof data?.path !== "string" || typeof data.message !== "string") return
    try {
      await answerRuntimeError(data, client)
    } catch {
      // (a report that cannot be answered: the error is in the browser's console all the same)
    }
  })
  async function answerRuntimeError(
    data: any,
    client: { send(payload: ErrorPayload): void },
  ): Promise<void> {
    // (`first`: no overlay is open in the page; otherwise the error follows the one it shows)
    const first = data.first !== false
    // An error of the dev server that the page just got explains the page's error better (e.g.
    // the query that failed): the page crashed on it before the answer was there. Later errors
    // of the page are its own.
    if (
      first &&
      errorFor(data.path) &&
      Date.now() - (answered.get(client) ?? 0) < ANSWERED_RECENTLY_MS
    ) {
      reported.delete(client)
      return
    }
    let state = reported.get(client)
    if (first) reported.set(client, (state = { errors: [], sent: 0 }))
    if (!state || state.errors.length > MAX_LISTED) return
    const name = typeof data.name === "string" ? data.name : "Error"
    const title = `${name}: ${data.message.slice(0, MAX_MESSAGE_LENGTH)}`
    const stack = typeof data.stack === "string" ? data.stack.slice(0, MAX_STACK_LENGTH) : ""
    // (React reports some errors twice)
    const key = `${title}\n${stack}`
    if (state.errors.some((e) => e.key === key)) return
    state.errors.push({
      key,
      title,
      mapped: (name === "SyntaxError"
        ? describeLinkError(data.message, stack)
        : mapStack(stack)
      ).catch(() => ({ stack })),
    })
    const sent = ++state.sent
    const { errors } = state
    const mapped = await Promise.all(errors.map((e) => e.mapped))
    if (sent !== state.sent) return // (a later report sends them all)
    const main = mapped[0]!
    const others = errors.slice(1).map((e, i) => {
      const { own, title = e.title } = mapped[i + 1]!
      return own
        ? `${title}\n    at ${own.fn ? `${own.fn} (${own.file}:${own.line}:${own.column})` : `${own.file}:${own.line}:${own.column}`}`
        : title
    })
    client.send({
      type: "error",
      err: {
        goatly: "browser",
        root,
        message: `Unhandled runtime error${place(main.own)}\n\n${main.title ?? errors[0]!.title}`,
        stack:
          withoutDependencyFrames(main.stack) +
          (others.length
            ? `\n\n${others.length} more error${others.length === 1 ? "" : "s"} after this one:\n\n${others.join("\n")}`
            : ""),
        ...(main.own ? located(main.own.file, main.own.line, main.own.column) : {}),
      },
    })
  }

  return {
    /**
     * The errors of the site's queries: of their last extraction ("queries"), and of running the
     * static queries ("staticQueries").
     */
    setSiteProblems(kind: "queries" | "staticQueries", problems: QueryProblem[]) {
      setSiteError(kind, queryError(problems))
    },
    /**
     * A source file changed, which may fix a page that failed to render on the server: the page
     * says so when it is rendered again (an update in the browser does not ask for its document).
     */
    sourceChanged() {
      pageErrors.ssr.clear()
    },
    pageQueryFailed(pagePath: string, componentPath: string, messages: string[]) {
      pageErrors.query.set(pagePath, {
        goatly: "graphql",
        root,
        message: `The page query of "${pagePath}" failed (${short(componentPath)})\n\n${messages.join("\n")}`,
        stack: "",
        ...located(componentPath),
      })
    },
    serverRenderFailed(pagePath: string, error: unknown) {
      const e = error instanceof Error ? error : new Error(String(error))
      const own = firstOwnFrame(e.stack ?? "")
      pageErrors.ssr.set(pagePath, {
        goatly: "ssr",
        root,
        message: `Server rendering of "${pagePath}" failed${place(own)}\n\n${e.name}: ${e.message}\n\n\`gatsby build\` fails on this error. In development, the page falls back to rendering in the browser.`,
        stack: withoutDependencyFrames(e.stack ?? ""),
        ...(own ? located(own.file, own.line, own.column) : {}),
      })
    },
    /** the page's query ran, or the page rendered on the server, without an error */
    pageSucceeded(kind: "query" | "ssr", pagePath: string) {
      pageErrors[kind].delete(pagePath)
    },
  }
}

export type DevErrors = ReturnType<typeof createDevErrors>
