import pc from "picocolors"
import { performance } from "node:perf_hooks"
import { BroadcastChannel, isMainThread, threadId } from "node:worker_threads"
import {
  activityEndText,
  consoleTransport,
  type ActivityInfo,
  type LogEntry,
  type LogEntryError,
  type LogLevel,
  type ReporterTransport,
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
const BRIDGE_CHANNEL = "little-gatsby:reporter"
/** set for little-gatsby's own worker threads (query/render workers) */
const BRIDGED = !isMainThread && process.env.LITTLE_GATSBY_REPORTER_BRIDGE === "1"
/** env for worker threads whose output should go to the main thread's transports */
export const REPORTER_BRIDGE_ENV = { LITTLE_GATSBY_REPORTER_BRIDGE: "1" }
type BridgeMessage =
  | { kind: "log"; entry: LogEntry }
  | { kind: "activityStart" | "activityUpdate" | "activityEnd"; activity: ActivityInfo }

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
/** the main thread checks running activities this often (they are also checked on each of their updates) */
const PROGRESS_CHECK_MS = 1000
/** seconds until a running activity is reported (heartbeat) */
const DEFAULT_PROGRESS_INTERVAL = 5
/** seconds: longest gap between two reports of a running activity */
const MAX_PROGRESS_GAP = 60

/** LITTLE_GATSBY_PROGRESS_INTERVAL: seconds ≥ 0 (decimals allowed); unset, empty or invalid: undefined */
export function progressIntervalFromEnv(
  value = process.env.LITTLE_GATSBY_PROGRESS_INTERVAL,
): number | undefined {
  const raw = value?.trim()
  if (!raw) return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

/** a visible activity running in this (the main) thread */
interface RunningActivity {
  info: () => ActivityInfo
  end: (outcome: ActivityInfo["outcome"]) => void
  /** performance.now() of its last report (heartbeat) */
  reportedAt?: number
}

/**
 * module-level: local reporters of plugins (`Object.create(reporter)` in api-runner) must not fork
 * it. (The same goes for all state: methods reachable through local reporters never assign
 * `this.<field>`, they only mutate objects created in the constructor.)
 */
let activityCounter = 0
function nextActivityId() {
  return `${isMainThread ? "" : `t${threadId}-`}${++activityCounter}`
}

/**
 * Runs `fn`; when it throws, the activities still running end as failed – they would be reported
 * as running for the rest of the process otherwise (programmatic use, e.g. `build()`).
 */
export async function endActivitiesOnError<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (e) {
    reporter.endRunningActivities("failed")
    throw e
  }
}
// eslint-disable-next-line no-control-regex -- ANSI color codes
const ANSI = /\x1b\[[0-9;]*m/g

class Reporter {
  private errorMaps: ErrorMap = {}
  isVerbose = !!process.env.LITTLE_GATSBY_VERBOSE || !!process.env.GATSBY_VERBOSE
  isBuild = false
  /** When set, panics throw instead of exiting the process (used by tests / programmatic API). */
  throwOnPanic = false
  hasErrors = false
  /** only errors are reported (all transports) */
  silent = !!process.env.LITTLE_GATSBY_SILENT
  stripIndent = stripIndent
  format: ReturnType<typeof pc.createColors> = pc
  private startTime = performance.now()
  private transports: ReporterTransport[] = BRIDGED
    ? [workerBridgeTransport()]
    : [consoleTransport()]
  /** the activities behind trackers (parents of `activityParts()`, `endActivity()`) */
  private trackers = new WeakMap<
    ActivityTracker,
    { id: string; end: (outcome: ActivityInfo["outcome"]) => void }
  >()
  private bridge: BroadcastChannel | undefined
  /**
   * Seconds after which running activities are reported (transport `heartbeat()`), then again every
   * max(progressInterval, min(60, elapsed / 4)) s; 0: never. undefined (default):
   * LITTLE_GATSBY_PROGRESS_INTERVAL (read when checking, so .env files count), else 5.
   */
  progressInterval: number | undefined = undefined
  /** shared state – only mutated (see `nextActivityId`) */
  private readonly live = {
    /** visible running main-thread activities, in start order */
    running: new Map<string, RunningActivity>(),
    timer: undefined as ReturnType<typeof setInterval> | undefined,
    /** ids of visible worker-thread activities (bridged starts that await their end) */
    bridged: new Set<string>(),
  }

  // ---- transports -------------------------------------------------------------------------------

  /**
   * where the transports come from: transports set through the API (`build({ reporter })`,
   * LITTLE_GATSBY_REPORTER, `reporter.setTransports()`) win over `reporter` in gatsby-config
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
    const { bridged } = this.live
    if (message.kind === "activityStart") {
      if (this.silent) return
      bridged.add(activity.id)
      this.each((t) => t.activityStart?.(activity))
    } else if (message.kind === "activityUpdate") {
      if (bridged.has(activity.id)) this.each((t) => t.activityUpdate?.(activity))
    } else this.writeActivityEnd(activity, bridged.delete(activity.id))
  }

  private each(fn: (t: ReporterTransport) => void) {
    for (const t of this.transports) {
      try {
        fn(t)
      } catch (e) {
        // a broken transport must not break the build
        process.stderr.write(
          `little-gatsby: reporter transport failed: ${(e as Error)?.stack ?? e}\n`,
        )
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

  /** `force`: the end of an activity whose start was sent (also while silent) */
  private writeActivityEnd(activity: ActivityInfo, force = false) {
    if (this.silent && activity.outcome !== "failed" && !force) return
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

  /** Ends an activity with the given outcome (trackers only end successfully, or with a panic). */
  endActivity(tracker: ActivityTracker, outcome: ActivityInfo["outcome"]) {
    this.trackers.get(tracker)?.end(outcome)
  }

  /** Ends the visible activities running in this thread (e.g. those of a build that failed). */
  endRunningActivities(outcome: ActivityInfo["outcome"] = "failed") {
    // (ending deletes the activity: entries deleted while iterating a Map are fine)
    for (const activity of this.live.running.values()) activity.end(outcome)
  }

  private track(id: string, activity: RunningActivity) {
    if (!isMainThread) return
    const live = this.live
    live.running.set(id, activity)
    if (!live.timer) {
      live.timer = setInterval(() => this.checkProgress(), PROGRESS_CHECK_MS)
      live.timer.unref?.()
    }
  }

  private untrack(id: string) {
    const live = this.live
    if (!live.running.delete(id) || live.running.size || !live.timer) return
    clearInterval(live.timer)
    live.timer = undefined
  }

  /**
   * Reports the running activities that are due (transport `heartbeat()`). Runs from a timer and on
   * every activity update: timers cannot run while the event loop is busy with promise jobs (e.g.
   * page queries in the main thread), activity updates still happen there.
   */
  private checkProgress() {
    const { running } = this.live
    if (!running.size || this.silent) return
    const interval = this.progressInterval ?? progressIntervalFromEnv() ?? DEFAULT_PROGRESS_INTERVAL
    if (!(interval > 0)) return
    const now = performance.now()
    const due: ActivityInfo[] = []
    for (const activity of running.values()) {
      const info = activity.info()
      const first = activity.reportedAt === undefined
      const since = first ? info.elapsed : (now - activity.reportedAt!) / 1000
      const gap = first
        ? interval
        : Math.max(interval, Math.min(MAX_PROGRESS_GAP, info.elapsed / 4))
      if (since < gap) continue
      activity.reportedAt = now
      due.push(info)
    }
    if (due.length) this.each((t) => t.heartbeat?.(due))
  }

  /** `hidden`: emits nothing unless it fails (`phantomActivity()`) */
  private createActivity(
    text: string,
    type: ActivityInfo["type"],
    total?: number,
    startCount?: number,
    hidden = false,
  ) {
    const id = nextActivityId()
    let start = 0
    let started = false
    let ended = false
    /** decided at start: hidden and silent activities emit nothing (failed ends excepted) */
    let visible = false
    let status: string | undefined
    let current = startCount ?? 0
    let totalValue = total ?? 0
    let lastEmit = 0
    let trailing: ReturnType<typeof setTimeout> | undefined
    const info = (outcome?: ActivityInfo["outcome"]): ActivityInfo => ({
      id,
      text,
      type,
      status,
      ...(type === "progress" ? { current, total: totalValue } : {}),
      elapsed: start ? (performance.now() - start) / 1000 : 0,
      ...(outcome ? { outcome } : {}),
    })
    const clearTrailing = () => {
      if (!trailing) return
      clearTimeout(trailing)
      trailing = undefined
    }
    const emitUpdate = () => {
      clearTrailing()
      lastEmit = performance.now()
      this.each((t) => t.activityUpdate?.(info()))
      this.checkProgress()
    }
    // At most one update per 200 ms, and the latest state always follows (trailing edge). The leading
    // edge fires whenever 200 ms have passed, even with a trailing timer pending: timers cannot run
    // while the event loop is busy with promise jobs (page queries in the main thread), and updates
    // must keep flowing there.
    const changed = () => {
      if (!started || ended || !visible) return
      const wait = lastEmit + UPDATE_INTERVAL_MS - performance.now()
      if (wait <= 0) emitUpdate()
      else if (!trailing) {
        trailing = setTimeout(emitUpdate, wait)
        trailing.unref?.()
      }
    }
    const end = (outcome: ActivityInfo["outcome"] = "success") => {
      if (ended) return
      if (!started) {
        // end() without start()
        start = performance.now()
        visible = !hidden && !this.silent
      }
      ended = true
      clearTrailing()
      this.untrack(id)
      if (visible || outcome === "failed") this.writeActivityEnd(info(outcome), visible)
    }
    return {
      id,
      get total() {
        return totalValue
      },
      setTotal: (value: number) => {
        if (value === totalValue) return
        totalValue = value
        changed()
      },
      start: () => {
        // a second start() and a start() after end() are ignored
        if (started || ended) return
        started = true
        // (the start event counts as an emission)
        start = lastEmit = performance.now()
        visible = !hidden && !this.silent
        if (!visible) return
        this.track(id, { info: () => info(), end })
        this.each((t) => t.activityStart?.(info()))
      },
      setStatus: (s: string) => {
        const next = s || undefined
        if (next === status) return
        status = next
        changed()
      },
      add: (n: number) => {
        if (!n) return
        current += n
        changed()
      },
      set: (n: number) => {
        if (n === current) return
        current = n
        changed()
      },
      end,
    }
  }

  /**
   * Reports the parts of an ended activity whose times were measured elsewhere, e.g. the phases of
   * a pipelined step that overlap in worker threads. Each part is an activity end event with
   * `parentId` set (the console transport prints it indented below its parent).
   */
  activityParts(parent: ActivityTracker, parts: ActivityPart[]) {
    const parentId = this.trackers.get(parent)?.id
    for (const part of parts) {
      const progress = part.current !== undefined || part.total !== undefined
      this.writeActivityEnd({
        id: nextActivityId(),
        text: part.text,
        type: progress ? "progress" : "spinner",
        status: part.status || undefined,
        ...(progress ? { current: part.current ?? 0, total: part.total ?? 0 } : {}),
        elapsed: part.elapsed,
        outcome: "success",
        ...(parentId ? { parentId } : {}),
      })
    }
  }

  activityTimer(
    text: string,
    _activityArgs: ActivityArgs = {},
    _pluginName?: string,
  ): ActivityTracker {
    return this.createTimer(text, false)
  }

  /** like Gatsby's hidden activities: never reported unless it fails */
  phantomActivity(text: string, _activityArgs: ActivityArgs = {}): ActivityTracker {
    return this.createTimer(text, true)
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
    this.trackers.set(tracker, activity)
    return tracker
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
        activity.setTotal(value)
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
    this.trackers.set(tracker, activity)
    return tracker
  }

  pendingActivity() {}
  completeActivity() {}
}

export type { Reporter }
export type { ActivityInfo, LogEntry, LogEntryError, LogLevel, ReporterTransport }
export const reporter: Reporter = new Reporter()
export default reporter
