import pc from "picocolors"
import { performance } from "node:perf_hooks"
import { BroadcastChannel, isMainThread, threadId } from "node:worker_threads"
import { compatEnv } from "./utils/env"
import {
  activityEndText,
  consoleTransport,
  formatTimingBreakdown,
  type ActivityInfo,
  type LogEntry,
  type LogEntryError,
  type LogLevel,
  type ReporterTransport,
  type TimingSegment,
} from "./reporter-transports"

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

/** a part of an activity, measured elsewhere (see `reporter.activityParts()`) */
export interface ActivityPart {
  text: string
  /** seconds */
  elapsed: number
  status?: string
  /** progress parts: done / total (with the rate per second) */
  current?: number
  total?: number
  /**
   * seconds after the parent's start when the part began (default: when the previous part ended),
   * for parts that overlap another one
   */
  offset?: number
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

/** worker threads send their output to the main thread (one channel per process) */
const BRIDGE_CHANNEL = "goatly:reporter"
/**
 * goatly's child processes (the bundler, see build/bundle-process.ts): their output goes to the
 * parent process over the IPC channel
 */
const PROCESS_BRIDGED =
  process.env.GOATLY_REPORTER_BRIDGE === "process" && typeof process.send === "function"
/** set for goatly's own worker threads (query/render workers) and child processes */
const BRIDGED = (!isMainThread && process.env.GOATLY_REPORTER_BRIDGE === "1") || PROCESS_BRIDGED
/** env for worker threads whose output should go to the main thread's transports */
export const REPORTER_BRIDGE_ENV = { GOATLY_REPORTER_BRIDGE: "1" }
/** env for child processes whose output should go to the parent's transports */
export const REPORTER_PROCESS_BRIDGE_ENV = { GOATLY_REPORTER_BRIDGE: "process" }
export type BridgeMessage =
  | { kind: "log"; entry: LogEntry }
  | { kind: "activityStart" | "activityUpdate" | "activityEnd"; activity: ActivityInfo }
/** a child process's output, as it sends it to its parent (see receiveChildOutput) */
export interface ReporterProcessMessage {
  type: "goatly:reporter"
  message: BridgeMessage
}

/** transport used in child processes: forwards everything to the parent process */
function processBridgeTransport(): ReporterTransport {
  const post = (message: BridgeMessage) => {
    // (the parent may be gone: the child stops on the disconnect)
    if (process.connected)
      process.send!(
        { type: "goatly:reporter", message } satisfies ReporterProcessMessage,
        undefined,
        undefined,
        () => {},
      )
  }
  return {
    log: (entry) => post({ kind: "log", entry }),
    activityStart: (activity) => post({ kind: "activityStart", activity }),
    activityUpdate: (activity) => post({ kind: "activityUpdate", activity }),
    activityEnd: (activity) => post({ kind: "activityEnd", activity }),
  }
}

/** transport used in worker threads: forwards everything to the main thread */
function workerBridgeTransport(): ReporterTransport {
  let channel: BroadcastChannel | undefined
  const post = (message: BridgeMessage) => {
    if (!channel) {
      channel = new BroadcastChannel(BRIDGE_CHANNEL)
      ;(channel as any).unref?.()
    }
    channel.postMessage(message)
  }
  return {
    log: (entry) => post({ kind: "log", entry: { ...entry, threadId } }),
    activityStart: (activity) => post({ kind: "activityStart", activity }),
    activityUpdate: (activity) => post({ kind: "activityUpdate", activity }),
    activityEnd: (activity) => post({ kind: "activityEnd", activity }),
  }
}

const UPDATE_INTERVAL_MS = 200
/** seconds: activities running this long are reported (then less often, at least once a minute) */
const PROGRESS_AFTER = 5

/** a main-thread activity that has not ended (for the progress lines) */
interface RunningActivity {
  info: () => ActivityInfo
  /** performance.now() of its last progress line */
  reportedAt?: number
}

/** "run page queries - running for 12s - 4200/8422 49% - 3 workers" */
function runningText(activity: ActivityInfo): string {
  let text = `${activity.text} - running for ${Math.floor(activity.elapsed)}s`
  if (activity.type === "progress") {
    const { current = 0, total = 0 } = activity
    text += ` - ${current}/${total}`
    if (total > 0) text += ` ${Math.min(100, Math.floor((100 * current) / total))}%`
  }
  if (activity.status) text += ` - ${activity.status}`
  return text
}
// eslint-disable-next-line no-control-regex -- ANSI color codes
const ANSI = /\x1b\[[0-9;]*m/g

class Reporter {
  private errorMaps: ErrorMap = {}
  isVerbose = !!compatEnv("GOATLY_VERBOSE")
  isBuild = false
  /** When set, panics throw instead of exiting the process (used by tests / programmatic API). */
  throwOnPanic = false
  hasErrors = false
  /** only errors are reported (all transports) */
  silent = !!process.env.GOATLY_SILENT
  stripIndent = stripIndent
  format: ReturnType<typeof pc.createColors> = pc
  private startTime = performance.now()
  private transports: ReporterTransport[] = PROCESS_BRIDGED
    ? [processBridgeTransport()]
    : BRIDGED
      ? [workerBridgeTransport()]
      : [consoleTransport()]
  private activityCounter = 0
  /** the activities behind trackers (parents of `activityParts()`, `endActivity()`) */
  private activities = new WeakMap<
    ActivityTracker,
    { id: string; elapsed(): number; end(outcome?: ActivityInfo["outcome"]): void }
  >()
  /** (an object: local reporters of plugins, `Object.create(reporter)`, share it) */
  private readonly running = {
    activities: new Set<RunningActivity>(),
    timer: undefined as ReturnType<typeof setInterval> | undefined,
  }
  private bridge: BroadcastChannel | undefined

  // ---- transports -------------------------------------------------------------------------------

  /**
   * where the transports come from: transports set through the API (`build({ reporter })`,
   * GOATLY_REPORTER, `reporter.setTransports()`) win over `reporter` in gatsby-config
   */
  transportSource: "default" | "config" | "api" = "default"

  /** Replaces the transports all output goes to (default: the console transport). */
  setTransports(
    transports: ReporterTransport | ReporterTransport[],
    source: "config" | "api" = "api",
  ) {
    const list = Array.isArray(transports) ? transports : [transports]
    for (const t of list) {
      if (!t || typeof t.log !== "function")
        throw new TypeError("A reporter transport needs a log(entry) method")
    }
    this.transports = list
    this.transportSource = source
  }
  addTransport(transport: ReporterTransport) {
    this.setTransports(
      [...this.transports, transport],
      this.transportSource === "config" ? "config" : "api",
    )
  }
  getTransports(): ReporterTransport[] {
    return [...this.transports]
  }

  /**
   * Main thread: receive the output of worker threads started with `REPORTER_BRIDGE_ENV` (they
   * forward it over a BroadcastChannel). Stays open for the process lifetime (unref'd), so output
   * arriving after a worker finished is not lost.
   */
  receiveWorkerOutput() {
    if (!isMainThread || this.bridge) return
    const channel = new BroadcastChannel(BRIDGE_CHANNEL)
    ;(channel as any).unref?.()
    channel.addEventListener("message", (event: any) =>
      this.dispatchFromWorker(event.data as BridgeMessage),
    )
    this.bridge = channel
  }

  /** whether this thread's output goes to the main thread or the parent process */
  get bridged(): boolean {
    return BRIDGED
  }

  /**
   * Main thread: a message of a child process started with `REPORTER_PROCESS_BRIDGE_ENV` (its
   * output); false when it is none
   */
  receiveChildOutput(message: unknown): boolean {
    const m = message as ReporterProcessMessage | undefined
    if (!m || typeof m !== "object" || m.type !== "goatly:reporter") return false
    this.dispatchFromWorker(m.message)
    return true
  }

  private dispatchFromWorker(message: BridgeMessage) {
    if (!message || typeof message !== "object") return
    if (message.kind === "log") {
      const { entry } = message
      if (entry.level === "error") this.hasErrors = true
      if (entry.level === "verbose" && !this.isVerbose) return
      this.write(entry)
      return
    }
    const activity = { ...message.activity, id: `${message.activity.id}` }
    if (message.kind === "activityEnd") this.writeActivityEnd(activity)
    else this.each((t) => t[message.kind]?.(activity))
  }

  private each(fn: (t: ReporterTransport) => void) {
    for (const t of this.transports) {
      try {
        fn(t)
      } catch (e) {
        // a broken transport must not break the build
        process.stderr.write(`goatly: reporter transport failed: ${(e as Error)?.stack ?? e}\n`)
      }
    }
  }

  private write(entry: LogEntry) {
    if (this.silent && entry.level !== "error") return
    this.each((t) => t.log(entry))
  }

  private emit(level: LogLevel, text: string, extra?: Partial<LogEntry>) {
    this.write({ level, text: text.replace(ANSI, ""), timestamp: Date.now(), ...extra })
  }

  private writeActivityEnd(activity: ActivityInfo) {
    if (this.silent && activity.outcome !== "failed") return
    this.each((t) => {
      if (t.activityEnd) t.activityEnd(activity)
      else
        t.log({
          level: activity.outcome === "failed" ? "error" : "success",
          text: activityEndText(activity),
          timestamp: Date.now(),
          activity,
        })
    })
  }

  /** flushes all transports; resolves when asynchronous transports are done (max. 3 s) */
  flush(): Promise<void> {
    const pending: Promise<unknown>[] = []
    this.each((t) => {
      const result = t.flush?.()
      if (result && typeof (result as Promise<void>).then === "function") pending.push(result)
    })
    if (!pending.length) return Promise.resolve()
    return Promise.race([
      Promise.allSettled(pending).then(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, 3000).unref()),
    ])
  }

  // ---- Gatsby reporter API -------------------------------------------------------------------------

  setVerbose(isVerbose = true) {
    this.isVerbose = isVerbose
  }
  setNoColor(noColor = true) {
    if (noColor) this.format = pc.createColors(false)
  }
  setErrorMap(map: ErrorMap) {
    Object.assign(this.errorMaps, map)
  }
  _setStage() {}
  _registerAdditionalDiagnosticOutputHandler() {}

  log(text = "") {
    this.emit("log", String(text))
  }
  info(text: string) {
    this.emit("info", String(text))
  }
  success(text: string) {
    this.emit("success", String(text))
  }
  warn(text: string) {
    this.emit("warn", String(text))
  }
  verbose(text: string) {
    // worker threads forward verbose output, the main thread decides
    if (this.isVerbose || BRIDGED) this.emit("verbose", String(text))
  }
  /**
   * A line (`title`) with the breakdown of its time below it: a Gantt chart of the segments, one
   * row each with its time, share and bar (e.g. the build's phases). Other transports get the
   * `breakdown` field of the log entry.
   */
  timingBreakdown(title: string, segments: TimingSegment[], level: "info" | "success" = "info") {
    this.emit(level, formatTimingBreakdown(segments, { title }), {
      breakdown: { title, segments: segments.map((s) => ({ ...s })) },
    })
  }
  uptime(prefix: string) {
    this.verbose(`${prefix}: ${((performance.now() - this.startTime) / 1000).toFixed(3)}s`)
  }

  /** Converts Gatsby structured error metadata to a message and structured details. */
  private describeError(
    errorMeta: unknown,
    error?: unknown,
  ): { text: string; error?: LogEntryError } {
    let message = ""
    let err: any = error
    const details: LogEntryError = {}
    if (typeof errorMeta === "string") message = errorMeta
    else if (errorMeta instanceof Error) {
      err = errorMeta
      message = errorMeta.message
    } else if (Array.isArray(errorMeta)) {
      const parts = errorMeta.map((e) => this.describeError(e))
      return { text: parts.map((p) => p.text).join("\n"), error: parts[0]?.error }
    } else if (errorMeta && typeof errorMeta === "object") {
      const meta = errorMeta as any
      const mapped = meta.id ? this.errorMaps[meta.id] : undefined
      if (meta.id !== undefined) details.id = String(meta.id)
      if (meta.context && typeof meta.context === "object") details.context = meta.context
      details.category = meta.category ?? mapped?.category
      details.type = meta.type ?? mapped?.type
      details.level = meta.level ?? mapped?.level
      if (meta.filePath) details.filePath = meta.filePath
      if (meta.location) details.location = meta.location
      if (meta.pluginName ?? meta.context?.pluginName)
        details.pluginName = meta.pluginName ?? meta.context?.pluginName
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
      details.message = err.message
      details.name = err.name
      details.stack = err.stack
    }
    for (const key of Object.keys(details) as Array<keyof LogEntryError>)
      if (details[key] === undefined) delete details[key]
    return { text: message, error: Object.keys(details).length ? details : undefined }
  }

  /** The message of Gatsby structured error metadata (incl. the stack trace, colored). */
  formatError(errorMeta: unknown, error?: unknown): string {
    const { text, error: details } = this.describeError(errorMeta, error)
    return details?.stack
      ? `${text}\n\n${pc.gray(details.stack.split("\n").slice(1, 12).join("\n"))}`
      : text
  }

  error(errorMeta: unknown, error?: unknown) {
    this.hasErrors = true
    const { text, error: details } = this.describeError(errorMeta, error)
    this.emit("error", text, details ? { error: details } : undefined)
  }

  panic(errorMeta: unknown, error?: unknown): never {
    this.error(errorMeta, error)
    if (this.throwOnPanic || !isMainThread) {
      throw new PanicError(this.describeError(errorMeta, error).text)
    }
    const flushed = this.flush()
    if (this.transports.some((t) => t.flush)) {
      // asynchronous transports (e.g. log files): exit once they are written
      process.exitCode = 1
      void flushed.finally(() => process.exit(1))
      throw new PanicError(this.describeError(errorMeta, error).text)
    }
    process.exit(1)
  }

  panicOnBuild(errorMeta: unknown, error?: unknown): void {
    if (this.isBuild) this.panic(errorMeta, error)
    this.error(errorMeta, error)
  }

  /**
   * Logs a line for each activity that has been running for 5 s, then again whenever a quarter of
   * its running time (5 s to 60 s) has passed. Runs every second and on activity updates: timers
   * do not run while page queries in the main thread keep the event loop busy.
   */
  private reportRunning() {
    const now = performance.now()
    for (const activity of this.running.activities) {
      const info = activity.info()
      const since =
        activity.reportedAt === undefined ? info.elapsed : (now - activity.reportedAt) / 1000
      const gap =
        activity.reportedAt === undefined
          ? PROGRESS_AFTER
          : Math.max(PROGRESS_AFTER, Math.min(60, info.elapsed / 4))
      if (since < gap) continue
      activity.reportedAt = now
      this.info(runningText(info))
    }
  }

  /** `hidden`: no progress lines (phantom activities) */
  private createActivity(
    text: string,
    type: ActivityInfo["type"],
    total?: number,
    startCount?: number,
    hidden = false,
  ) {
    const id = this.nextActivityId()
    let start = 0
    let status: string | undefined
    let current = startCount ?? 0
    let ended = false
    let lastUpdate = 0
    let endElapsed: number | undefined
    const elapsed = () => endElapsed ?? (start ? (performance.now() - start) / 1000 : 0)
    const running: RunningActivity = { info: () => info() }
    const live = this.running.activities
    const info = (outcome?: ActivityInfo["outcome"]): ActivityInfo => ({
      id,
      text,
      type,
      status: status || undefined,
      ...(type === "progress" ? { current, total: state.total } : {}),
      elapsed: elapsed(),
      ...(outcome ? { outcome } : {}),
    })
    const state = {
      id,
      elapsed,
      total: total ?? 0,
      start: () => {
        start = performance.now()
        this.each((t) => t.activityStart?.(info()))
        if (hidden || !isMainThread || ended) return
        live.add(running)
        if (!this.running.timer) {
          this.running.timer = setInterval(() => this.reportRunning(), 1000)
          this.running.timer.unref?.()
        }
      },
      update: (force = false) => {
        if (ended || !start) return
        const now = performance.now()
        if (!force && now - lastUpdate < UPDATE_INTERVAL_MS) return
        lastUpdate = now
        this.each((t) => t.activityUpdate?.(info()))
        this.reportRunning()
      },
      setStatus: (s: string) => {
        status = s
        state.update(true)
      },
      add: (n: number) => {
        current += n
        state.update()
      },
      set: (n: number) => {
        current = n
        state.update()
      },
      end: (outcome: ActivityInfo["outcome"] = "success") => {
        if (ended) return
        if (!start) start = performance.now()
        ended = true
        endElapsed = elapsed()
        if (live.delete(running) && !live.size) {
          clearInterval(this.running.timer)
          this.running.timer = undefined
        }
        this.writeActivityEnd(info(outcome))
      },
    }
    return state
  }

  private nextActivityId() {
    return `${isMainThread ? "" : `t${threadId}-`}${++this.activityCounter}`
  }

  /**
   * Reports the parts of an ended activity whose times were measured elsewhere, e.g. the phases of
   * a pipelined step in worker threads. Each part is an activity end event with `parentId`, its
   * `share` of the parent's time, its `span` on the parent's timeline and `lastPart` set (the
   * console transport prints the parts as a tree below their parent, each with its bar).
   */
  activityParts(parent: ActivityTracker, parts: ActivityPart[]) {
    const activity = this.activities.get(parent)
    const parentId = activity?.id
    const parentElapsed = activity?.elapsed() ?? 0
    // (where the previous part ended, in seconds since the parent's start)
    let previousEnd = 0
    parts.forEach((part, i) => {
      const start = part.offset ?? previousEnd
      previousEnd = start + part.elapsed
      const progress = part.current !== undefined || part.total !== undefined
      this.writeActivityEnd({
        id: this.nextActivityId(),
        text: part.text,
        type: progress ? "progress" : "spinner",
        status: part.status || undefined,
        ...(progress ? { current: part.current ?? 0, total: part.total ?? 0 } : {}),
        elapsed: part.elapsed,
        outcome: "success",
        ...(parentId ? { parentId } : {}),
        ...(parentElapsed > 0
          ? {
              share: Math.min(1, part.elapsed / parentElapsed),
              span: [
                Math.min(1, start / parentElapsed),
                Math.min(1, previousEnd / parentElapsed),
              ] as [number, number],
            }
          : {}),
        ...(i === parts.length - 1 ? { lastPart: true } : {}),
      })
    })
  }

  /** Ends an activity with the given outcome (trackers only end successfully, or with a panic). */
  endActivity(tracker: ActivityTracker, outcome: ActivityInfo["outcome"]) {
    this.activities.get(tracker)?.end(outcome)
  }

  activityTimer(
    text: string,
    _activityArgs: ActivityArgs = {},
    _pluginName?: string,
  ): ActivityTracker {
    return this.createTimer(text, false)
  }

  private createTimer(text: string, hidden: boolean): ActivityTracker {
    const activity = this.createActivity(text, "spinner", undefined, undefined, hidden)
    const tracker: ActivityTracker = {
      span: new Span(),
      start: () => activity.start(),
      end: () => activity.end(),
      done: () => activity.end(),
      setStatus: (s: string) => activity.setStatus(s),
      panic: (meta, err) => {
        activity.end("failed")
        return this.panic(meta, err)
      },
      panicOnBuild: (meta, err) => {
        if (this.isBuild) activity.end("failed")
        this.panicOnBuild(meta, err)
      },
    }
    this.activities.set(tracker, activity)
    return tracker
  }

  phantomActivity(text: string, _activityArgs: ActivityArgs = {}): ActivityTracker {
    const t = this.createTimer(text, true)
    return { ...t, end: () => {}, done: () => {} }
  }

  createProgress(
    text: string,
    total = 0,
    startCount = 0,
    _activityArgs: ActivityArgs = {},
  ): ProgressActivityTracker {
    const activity = this.createActivity(text, "progress", total, startCount)
    const tracker: ProgressActivityTracker = {
      span: new Span(),
      get total() {
        return activity.total
      },
      set total(value: number) {
        activity.total = value
      },
      start: () => activity.start(),
      tick: (inc = 1) => activity.add(inc),
      updateProgress: (v: number) => activity.set(v),
      setStatus: (s: string) => activity.setStatus(s),
      end: () => activity.end(),
      done: () => activity.end(),
      panic: (meta, err) => {
        activity.end("failed")
        return this.panic(meta, err)
      },
      panicOnBuild: (meta, err) => {
        if (this.isBuild) activity.end("failed")
        this.panicOnBuild(meta, err)
      },
    }
    this.activities.set(tracker, activity)
    return tracker
  }

  pendingActivity() {}
  completeActivity() {}
}

export type { Reporter }
export type { ActivityInfo, LogEntry, LogEntryError, LogLevel, ReporterTransport, TimingSegment }
export const reporter: Reporter = new Reporter()
export default reporter
