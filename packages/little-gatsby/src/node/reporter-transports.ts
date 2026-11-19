import pc from "picocolors"

/**
 * Pluggable reporter output. The reporter (Gatsby's `reporter` API used by little-gatsby and all
 * plugins) turns every call into log entries and activity events and hands them to its transports.
 * Use the built-in console/JSON transports or route everything into winston, pino, bunyan, consola…
 * with `loggerTransport(logger)`.
 */

export type LogLevel = "error" | "warn" | "info" | "success" | "verbose" | "log"

/** Gatsby structured error details (see `reporter.error(errorMeta, error)`) */
export interface LogEntryError {
  /** Gatsby error id, e.g. "85925" */
  id?: string
  category?: string
  type?: string
  level?: string
  context?: Record<string, unknown>
  filePath?: string
  location?: unknown
  pluginName?: string
  /** message and stack of the underlying `Error` */
  message?: string
  stack?: string
  name?: string
}

export interface ActivityInfo {
  /** unique id of the activity (stable from start to end) */
  id: string
  text: string
  type: "spinner" | "progress"
  /** the text set with `setStatus()` */
  status?: string
  /** progress activities */
  current?: number
  total?: number
  /** seconds since the activity started */
  elapsed: number
  /** end events: how the activity ended */
  outcome?: "success" | "failed"
  /**
   * the activity this one is a part of: a breakdown of the parent's time, reported after the parent
   * ended (e.g. page queries and HTML rendering of the pipelined worker step, which overlap)
   */
  parentId?: string
}

export interface LogEntry {
  level: LogLevel
  /** the message without ANSI colors */
  text: string
  /** milliseconds since the epoch */
  timestamp: number
  /** errors: structured details */
  error?: LogEntryError
  /** success lines of finished activities */
  activity?: ActivityInfo
  /** worker thread id when the entry was logged in a worker thread */
  threadId?: number
}

export interface ReporterTransport {
  /** a log line: info, warn, error, success, verbose (only when verbose output is enabled) or log */
  log(entry: LogEntry): void
  /**
   * An activity (`activityTimer` / `createProgress`) started. Not sent for activities started while
   * the reporter is silent, nor for `phantomActivity()`. Every activity that got `activityStart`
   * gets exactly one `activityEnd`.
   */
  activityStart?(activity: ActivityInfo): void
  /**
   * Status, progress or total of an activity changed – at most one call per 200 ms per activity; the
   * latest state is always delivered (by a later call or by `activityEnd`).
   */
  activityUpdate?(activity: ActivityInfo): void
  /**
   * An activity ended. Transports without this method receive a `success` log entry with the
   * `activity` field set instead.
   */
  activityEnd?(activity: ActivityInfo): void
  /**
   * Activities that have been running for a while, with their current state, in start order: after
   * `reporter.progressInterval` seconds (default 5, LITTLE_GATSBY_PROGRESS_INTERVAL), then whenever
   * max(progressInterval, min(60, elapsed / 4)) seconds passed since the activity's previous report
   * (5, 10, 15, 20, 27, 36, 48, 64 s … then once a minute). Main-thread activities only; never while
   * the reporter is silent. The console transport prints a line per activity.
   */
  heartbeat?(activities: ActivityInfo[]): void
  /** flush buffered output – called before the process exits (e.g. after a panic) */
  flush?(): void | Promise<void>
}

// ------------------------------------------------------------------------------------------------
// console (default)
// ------------------------------------------------------------------------------------------------

export interface ConsoleTransportOptions {
  /** stream for info/success/verbose/log lines (default: process.stdout) */
  stdout?: NodeJS.WritableStream
  /** stream for warnings and errors (default: process.stderr) */
  stderr?: NodeJS.WritableStream
  /** colored output (default: picocolors' detection, i.e. TTY and NO_COLOR/FORCE_COLOR) */
  colors?: boolean
  /** only print errors (default: LITTLE_GATSBY_SILENT) */
  silent?: boolean
}

type Colors = ReturnType<typeof pc.createColors>

/** as wide as the "success " label of the parent line */
const PART_INDENT = " ".repeat(8)
/** activities per heartbeat printed by the console transport (the others are counted) */
const MAX_HEARTBEAT_LINES = 5

const LABELS: Record<LogLevel, (c: Colors) => string> = {
  error: (c) => c.red("error"),
  warn: (c) => c.yellow("warn"),
  info: (c) => c.blue("info"),
  success: (c) => c.green("success"),
  verbose: (c) => c.gray("verbose"),
  log: () => "",
}

/** Human readable output as printed by default (Gatsby style). */
export function consoleTransport(options: ConsoleTransportOptions = {}): ReporterTransport {
  const colors: Colors = options.colors === undefined ? pc : pc.createColors(options.colors)
  return {
    log(entry) {
      const silent = options.silent ?? !!process.env.LITTLE_GATSBY_SILENT
      if (silent && entry.level !== "error") return
      const out =
        entry.level === "error" || entry.level === "warn"
          ? (options.stderr ?? process.stderr)
          : (options.stdout ?? process.stdout)
      let text = entry.text
      if (entry.level === "error" && entry.error?.stack)
        text += `\n\n${colors.gray(entry.error.stack.split("\n").slice(1, 12).join("\n"))}`
      // parts of an activity: below the parent's text, without a label
      if (entry.activity?.parentId) return void out.write(`${PART_INDENT}${text}\n`)
      const label = LABELS[entry.level](colors)
      out.write(`${label ? `${label} ` : ""}${text}\n`)
    },
    heartbeat(activities) {
      const silent = options.silent ?? !!process.env.LITTLE_GATSBY_SILENT
      if (silent || !activities.length) return
      const label = LABELS.info(colors)
      let text = ""
      for (const activity of activities.slice(0, MAX_HEARTBEAT_LINES))
        text += `${label} ${activityRunningText(activity)}\n`
      if (activities.length > MAX_HEARTBEAT_LINES)
        text += `${label} and ${activities.length - MAX_HEARTBEAT_LINES} more activities running\n`
      // (one write: other output can only appear between complete lines)
      ;(options.stdout ?? process.stdout).write(text)
    },
  }
}

// ------------------------------------------------------------------------------------------------
// JSON lines
// ------------------------------------------------------------------------------------------------

export interface JsonTransportOptions {
  /** default: process.stdout */
  stream?: NodeJS.WritableStream
  /** also emit activity start/update events (default: false – only the end events) */
  activityEvents?: boolean
}

/** One JSON object per line – for CI systems and log shippers. */
export function jsonTransport(options: JsonTransportOptions = {}): ReporterTransport {
  const write = (value: unknown) =>
    (options.stream ?? process.stdout).write(`${JSON.stringify(value)}\n`)
  return {
    log: (entry) => write({ type: "log", ...entry }),
    activityStart: options.activityEvents
      ? (activity) => write({ type: "activityStart", timestamp: Date.now(), activity })
      : undefined,
    activityUpdate: options.activityEvents
      ? (activity) => write({ type: "activityUpdate", timestamp: Date.now(), activity })
      : undefined,
    activityEnd: (activity) => write({ type: "activityEnd", timestamp: Date.now(), activity }),
  }
}

// ------------------------------------------------------------------------------------------------
// any logger (winston, pino, bunyan, consola, console, log4js, …)
// ------------------------------------------------------------------------------------------------

type LogFn = (...args: any[]) => unknown

/** The methods `loggerTransport` uses – winston, pino, bunyan, consola and `console` have them. */
export interface LoggerLike {
  error: LogFn
  warn: LogFn
  info: LogFn
  debug?: LogFn
  verbose?: LogFn
  trace?: LogFn
  [key: string]: unknown
}

export interface LoggerTransportOptions {
  /**
   * How the logger takes structured data: `"message-first"` – `logger.info(message, meta)` (winston,
   * consola, console) or `"object-first"` – `logger.info(meta, message)` (pino, bunyan). Detected
   * automatically by default.
   */
  style?: "message-first" | "object-first"
  /** logger level used for `verbose` entries (default: `verbose` when available, else `debug`) */
  verboseLevel?: string
  /** logger level used for `success` entries and finished activities (default: `info`) */
  successLevel?: string
  /** also log activity starts at the verbose level (default: false) */
  activityStarts?: boolean
}

function detectStyle(logger: LoggerLike): "message-first" | "object-first" {
  // pino: `bindings()` + `levels.values`; bunyan: `streams` + `fields`
  const l = logger as any
  if (typeof l.bindings === "function" && l.levels?.values) return "object-first"
  if (Array.isArray(l.streams) && l.fields && typeof l.fields === "object") return "object-first"
  return "message-first"
}

/** structured data of an entry (without undefined values) */
function metaOf(entry: LogEntry): Record<string, unknown> | undefined {
  const meta: Record<string, unknown> = {}
  if (entry.error) meta.error = entry.error
  if (entry.activity) meta.activity = entry.activity
  if (entry.threadId !== undefined) meta.threadId = entry.threadId
  return Object.keys(meta).length ? meta : undefined
}

/**
 * Sends all reporter output to an existing logger, e.g.
 *
 * ```ts
 * import winston from "winston"
 * import { loggerTransport } from "gatsby/reporter"
 * reporter: loggerTransport(winston.createLogger({ transports: [new winston.transports.Console()] }))
 * ```
 */
export function loggerTransport(
  logger: LoggerLike,
  options: LoggerTransportOptions = {},
): ReporterTransport {
  const style = options.style ?? detectStyle(logger)
  const fn = (name: string | undefined, fallback: string): LogFn => {
    const candidate = name ? (logger as any)[name] : undefined
    const method = typeof candidate === "function" ? candidate : (logger as any)[fallback]
    return (method as LogFn).bind(logger)
  }
  const verbose = fn(
    options.verboseLevel ?? (typeof logger.verbose === "function" ? "verbose" : "debug"),
    typeof logger.debug === "function" ? "debug" : "info",
  )
  const methods: Record<LogLevel, LogFn> = {
    error: fn("error", "info"),
    warn: fn("warn", "info"),
    info: fn("info", "info"),
    log: fn("info", "info"),
    success: fn(options.successLevel, "info"),
    verbose,
  }
  const emit = (level: LogLevel, text: string, meta?: Record<string, unknown>) => {
    const method = methods[level]
    if (!meta) method(text)
    else if (style === "object-first") method(meta, text)
    else method(text, meta)
  }
  return {
    log(entry) {
      emit(entry.level, entry.text, metaOf(entry))
    },
    activityStart: options.activityStarts
      ? (activity) => emit("verbose", `${activity.text} started`, { activity })
      : undefined,
    activityEnd(activity) {
      const text = activityEndText(activity)
      emit(activity.outcome === "failed" ? "error" : "success", text, { activity })
    },
  }
}

/** "build schema - 0.123s - 12 nodes" */
export function activityEndText(activity: ActivityInfo): string {
  let text = `${activity.text} - ${activity.elapsed.toFixed(3)}s`
  if (activity.type === "progress") {
    const rate =
      activity.elapsed > 0 ? ` ${((activity.current ?? 0) / activity.elapsed).toFixed(2)}/s` : ""
    text += ` - ${activity.current ?? 0}/${activity.total ?? 0}${rate}`
  }
  if (activity.status) text += ` - ${activity.status}`
  return text
}

/** "run page queries - running for 12s - 4200/8422 49% 350.00/s - 3 workers" (a running activity) */
export function activityRunningText(activity: ActivityInfo): string {
  let text = `${activity.text} - running for ${formatDuration(activity.elapsed)}`
  if (activity.type === "progress") {
    const current = activity.current ?? 0
    const total = activity.total ?? 0
    const parts: string[] = []
    if (total > 0)
      parts.push(`${current}/${total} ${Math.min(100, Math.floor((100 * current) / total))}%`)
    else if (current > 0) parts.push(`${current}`)
    if (current > 0 && activity.elapsed > 0)
      parts.push(`${(current / activity.elapsed).toFixed(2)}/s`)
    if (parts.length) text += ` - ${parts.join(" ")}`
  }
  if (activity.status) text += ` - ${activity.status}`
  return text
}

/** 42s, 3m 07s, 1h 02m */
function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const pad = (n: number) => String(n).padStart(2, "0")
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${pad(s % 60)}s`
  return `${Math.floor(s / 3600)}h ${pad(Math.floor((s % 3600) / 60))}m`
}
