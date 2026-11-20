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
   * ended (e.g. page queries and HTML rendering of the pipelined worker step)
   */
  parentId?: string
  /** parts: the fraction of the parent's time (0–1) */
  share?: number
  /** parts: the last part of the parent */
  lastPart?: boolean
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
  /** timing breakdowns (e.g. at the end of a build): the segments of the total time, in order */
  breakdown?: { title: string; segments: TimingSegment[] }
}

/** a segment of a timing breakdown (see `reporter.timingBreakdown()`) */
export interface TimingSegment {
  key: string
  label: string
  /** milliseconds */
  ms: number
}

export interface ReporterTransport {
  /** a log line: info, warn, error, success, verbose (only when verbose output is enabled) or log */
  log(entry: LogEntry): void
  /** an activity (`activityTimer` / `createProgress`) started */
  activityStart?(activity: ActivityInfo): void
  /** status or progress of an activity changed (throttled) */
  activityUpdate?(activity: ActivityInfo): void
  /**
   * An activity ended. Transports without this method receive a `success` log entry with the
   * `activity` field set instead.
   */
  activityEnd?(activity: ActivityInfo): void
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
/** tree connectors of the parts below their parent line */
const PART_BRANCH = "├─ "
const PART_LAST = "└─ "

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
      if (entry.activity?.parentId) {
        const branch = colors.gray(entry.activity.lastPart ? PART_LAST : PART_BRANCH)
        return void out.write(`${PART_INDENT}${branch}${text}\n`)
      }
      if (entry.breakdown)
        text = formatTimingBreakdown(entry.breakdown.segments, {
          colors,
          title: entry.breakdown.title,
        })
      const label = LABELS[entry.level](colors)
      out.write(`${label ? `${label} ` : ""}${text}\n`)
    },
  }
}

// ------------------------------------------------------------------------------------------------
// timing breakdown bar
// ------------------------------------------------------------------------------------------------

/** per segment position: a color and a fill character (readable without colors as well) */
const SEGMENT_STYLES: Array<{ color: keyof Colors; glyph: string }> = [
  { color: "cyan", glyph: "█" },
  { color: "blue", glyph: "▓" },
  { color: "magenta", glyph: "▒" },
  { color: "yellow", glyph: "░" },
  { color: "green", glyph: "▚" },
  { color: "red", glyph: "▞" },
  { color: "white", glyph: "▬" },
  { color: "gray", glyph: "▪" },
]

export interface TimingBreakdownFormatOptions {
  /** characters of the bar (default: 50) */
  width?: number
  /** default: no colors */
  colors?: boolean | Colors
  /** the line the breakdown belongs to (default: "timing breakdown") */
  title?: string
}

/** cells per segment (largest remainder: they add up to `width`) */
function segmentCells(segments: TimingSegment[], total: number, width: number): number[] {
  if (total <= 0) return segments.map(() => 0)
  const exact = segments.map((s) => (Math.max(0, s.ms) / total) * width)
  const cells = exact.map(Math.floor)
  let rest = width - cells.reduce((a, b) => a + b, 0)
  const byRemainder = exact
    .map((x, i) => [x - Math.floor(x), i] as const)
    .filter(([r]) => r > 0)
    .sort((a, b) => b[0] - a[0])
  for (const [, i] of byRemainder) {
    if (rest <= 0) break
    cells[i]!++
    rest--
  }
  return cells
}

/**
 * The breakdown of a line's time: its segments as a tree (like the parts of an activity) with their
 * share, and a stacked bar of them below:
 *
 * ```
 * Done building 120 pages in 4.21s
 *         ├─ █ bootstrap              1.203s (29%)
 *         ├─ ▓ run static queries     0.301s  (7%)
 *         …
 *         └─ ▪ save caches and state  0.050s  (1%)
 *            ███████████▓▓▓▒▒▒▒▒▒▒▒▒▒▒░░▚▚▚▚▚▚▚▚▚▚▚▚▚▚▞▪▪
 * ```
 *
 * Segments without time are dimmed.
 */
export function formatTimingBreakdown(
  segments: TimingSegment[],
  options: TimingBreakdownFormatOptions = {},
): string {
  const colors: Colors =
    typeof options.colors === "object" ? options.colors : pc.createColors(!!options.colors)
  const width = Math.max(1, options.width ?? 50)
  const total = segments.reduce((sum, s) => sum + Math.max(0, s.ms), 0)
  const cells = segmentCells(segments, total, width)
  const style = (i: number) => SEGMENT_STYLES[i % SEGMENT_STYLES.length]!
  const paint = (i: number, text: string) => (colors[style(i).color] as (s: string) => string)(text)
  const bar =
    total > 0
      ? cells.map((n, i) => (n ? paint(i, style(i).glyph.repeat(n)) : "")).join("")
      : colors.gray("·".repeat(width))
  const labelWidth = Math.max(...segments.map((s) => s.label.length), 0)
  const shares = segments.map((s) => {
    const percent = total > 0 ? (Math.max(0, s.ms) / total) * 100 : 0
    // (time that rounds to 0% is not nothing)
    return percent > 0 && percent < 0.5 ? "(<1%)" : `(${Math.round(percent)}%)`
  })
  const shareWidth = Math.max(...shares.map((s) => s.length), 0)
  const tree = segments.map((s, i) => {
    const branch = colors.gray(i === segments.length - 1 ? PART_LAST : PART_BRANCH)
    const line = `${paint(i, style(i).glyph)} ${s.label.padEnd(labelWidth)}  ${(s.ms / 1000).toFixed(3)}s ${shares[i]!.padStart(shareWidth)}`
    return `${branch}${s.ms > 0 ? line : colors.dim(line)}`
  })
  // the bar below the glyphs of the tree
  const barIndent = " ".repeat(PART_BRANCH.length)
  return [options.title ?? "timing breakdown", ...tree, `${barIndent}${bar}`].join(
    `\n${PART_INDENT}`,
  )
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
  if (activity.share !== undefined) text += ` (${Math.round(activity.share * 100)}%)`
  if (activity.type === "progress") {
    const rate =
      activity.elapsed > 0 ? ` ${((activity.current ?? 0) / activity.elapsed).toFixed(2)}/s` : ""
    text += ` - ${activity.current ?? 0}/${activity.total ?? 0}${rate}`
  }
  if (activity.status) text += ` - ${activity.status}`
  return text
}
