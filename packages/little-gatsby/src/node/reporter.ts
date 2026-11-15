import pc from "picocolors"
import { performance } from "node:perf_hooks"

export interface ActivityArgs {
  parentSpan?: unknown
  id?: string
  tags?: Record<string, unknown>
}

export interface ActivityTracker {
  start(): void
  end(): void
  done(): void
  span: Span
  setStatus(status: string): void
  panic(errorMeta: unknown, error?: unknown): never
  panicOnBuild(errorMeta: unknown, error?: unknown): void
}

export interface ProgressActivityTracker extends ActivityTracker {
  tick(increment?: number): void
  total: number
  updateProgress?(value: number): void
}

class Span {
  tags: Record<string, unknown> = {}
  setTag(key: string, value: unknown) {
    this.tags[key] = value
    return this
  }
  finish() {}
  context() {
    return {}
  }
  log() {
    return this
  }
}

export const noopTracer = {
  startSpan: () => new Span(),
}

type ErrorMap = Record<
  string,
  { text: (context: any) => string; level?: string; type?: string; category?: string }
>

function stripIndent(strings: TemplateStringsArray | string, ...values: unknown[]): string {
  const raw =
    typeof strings === "string"
      ? strings
      : strings.reduce((acc, s, i) => acc + s + (i < values.length ? String(values[i]) : ""), "")
  const lines = raw.replace(/^\n/, "").split("\n")
  const indents = lines.filter((l) => l.trim()).map((l) => l.match(/^\s*/)![0].length)
  const min = indents.length ? Math.min(...indents) : 0
  return lines
    .map((l) => l.slice(min))
    .join("\n")
    .trimEnd()
}

export class PanicError extends Error {
  isPanic = true
}

class Reporter {
  private errorMaps: ErrorMap = {}
  isVerbose = !!process.env.LITTLE_GATSBY_VERBOSE || !!process.env.GATSBY_VERBOSE
  isBuild = false
  /** When set, panics throw instead of exiting the process (used by tests / programmatic API). */
  throwOnPanic = false
  hasErrors = false
  silent = !!process.env.LITTLE_GATSBY_SILENT
  stripIndent = stripIndent
  format = pc
  private startTime = performance.now()

  setVerbose(isVerbose = true) {
    this.isVerbose = isVerbose
  }
  setNoColor(_noColor = true) {}
  setErrorMap(map: ErrorMap) {
    Object.assign(this.errorMaps, map)
  }
  _setStage() {}
  _registerAdditionalDiagnosticOutputHandler() {}

  private print(level: string, msg: string) {
    if (this.silent && level !== "error") return
    const out = level === "error" || level === "warn" ? process.stderr : process.stdout
    out.write(`${msg}\n`)
  }

  log(text = "") {
    this.print("log", text)
  }
  info(text: string) {
    this.print("info", `${pc.blue("info")} ${text}`)
  }
  success(text: string) {
    this.print("success", `${pc.green("success")} ${text}`)
  }
  warn(text: string) {
    this.print("warn", `${pc.yellow("warn")} ${text}`)
  }
  verbose(text: string) {
    if (this.isVerbose) this.print("verbose", `${pc.gray("verbose")} ${text}`)
  }
  uptime(prefix: string) {
    this.verbose(`${prefix}: ${((performance.now() - this.startTime) / 1000).toFixed(3)}s`)
  }

  /** Converts Gatsby structured error metadata to a readable message. */
  formatError(errorMeta: unknown, error?: unknown): string {
    let message = ""
    let err: any = error
    if (typeof errorMeta === "string") message = errorMeta
    else if (errorMeta instanceof Error) {
      err = errorMeta
      message = errorMeta.message
    } else if (Array.isArray(errorMeta)) {
      return errorMeta.map((e) => this.formatError(e)).join("\n")
    } else if (errorMeta && typeof errorMeta === "object") {
      const meta = errorMeta as any
      const mapped = meta.id ? this.errorMaps[meta.id] : undefined
      if (mapped) {
        try {
          message = mapped.text(meta.context ?? {})
        } catch {
          message = JSON.stringify(meta.context)
        }
      } else {
        message =
          meta.context?.sourceMessage ??
          meta.context?.message ??
          meta.text ??
          meta.message ??
          (meta.id
            ? `Error ${meta.id}: ${JSON.stringify(meta.context ?? {})}`
            : JSON.stringify(meta))
      }
      if (meta.context?.pluginName && meta.context?.api) {
        message = `"${meta.context.pluginName}" threw an error while running the ${meta.context.api} lifecycle:\n\n${message}`
      }
      if (meta.filePath)
        message += `\n\n  File: ${meta.filePath}${meta.location?.start ? `:${meta.location.start.line}:${meta.location.start.column ?? 0}` : ""}`
      if (meta.context?.codeFrame) message += `\n\n${meta.context.codeFrame}`
      err = err ?? meta.error
    }
    if (err && err instanceof Error) {
      if (!message.includes(err.message)) message += `\n\n${err.message}`
      if (err.stack) message += `\n\n${pc.gray(err.stack.split("\n").slice(1, 12).join("\n"))}`
    }
    return message
  }

  error(errorMeta: unknown, error?: unknown) {
    this.hasErrors = true
    this.print("error", `${pc.red("error")} ${this.formatError(errorMeta, error)}`)
  }

  panic(errorMeta: unknown, error?: unknown): never {
    this.error(errorMeta, error)
    if (this.throwOnPanic) {
      const e = new PanicError(this.formatError(errorMeta, error))
      throw e
    }
    process.exit(1)
  }

  panicOnBuild(errorMeta: unknown, error?: unknown): void {
    if (this.isBuild) this.panic(errorMeta, error)
    this.error(errorMeta, error)
  }

  activityTimer(
    text: string,
    _activityArgs: ActivityArgs = {},
    _pluginName?: string,
  ): ActivityTracker {
    let start = 0
    let status = ""
    let ended = false
    const span = new Span()
    const tracker: ActivityTracker = {
      span,
      start: () => {
        start = performance.now()
        this.verbose(`start ${text}`)
      },
      end: () => {
        if (ended) return
        ended = true
        const secs = ((performance.now() - (start || performance.now())) / 1000).toFixed(3)
        this.success(`${text} - ${secs}s${status ? ` - ${status}` : ""}`)
      },
      done: () => tracker.end(),
      setStatus: (s: string) => {
        status = s
      },
      panic: (meta, err) => this.panic(meta, err),
      panicOnBuild: (meta, err) => this.panicOnBuild(meta, err),
    }
    return tracker
  }

  phantomActivity(text: string, activityArgs: ActivityArgs = {}): ActivityTracker {
    const t = this.activityTimer(text, activityArgs)
    return { ...t, end: () => {}, done: () => {} }
  }

  createProgress(
    text: string,
    total = 0,
    startCount = 0,
    _activityArgs: ActivityArgs = {},
  ): ProgressActivityTracker {
    let current = startCount
    let start = 0
    let status = ""
    let ended = false
    const span = new Span()
    const tracker: ProgressActivityTracker = {
      span,
      total,
      start: () => {
        start = performance.now()
      },
      tick: (inc = 1) => {
        current += inc
      },
      updateProgress: (v: number) => {
        current = v
      },
      setStatus: (s: string) => {
        status = s
      },
      end: () => {
        if (ended) return
        ended = true
        const secs = (performance.now() - (start || performance.now())) / 1000
        const rate = secs > 0 ? ` ${(current / secs).toFixed(2)}/s` : ""
        const t = tracker.total || total
        this.success(
          `${text} - ${secs.toFixed(3)}s - ${current}/${t}${rate}${status ? ` - ${status}` : ""}`,
        )
      },
      done: () => tracker.end(),
      panic: (meta, err) => this.panic(meta, err),
      panicOnBuild: (meta, err) => this.panicOnBuild(meta, err),
    }
    return tracker
  }

  pendingActivity() {}
  completeActivity() {}
}

export type { Reporter }
export const reporter: Reporter = new Reporter()
export default reporter
