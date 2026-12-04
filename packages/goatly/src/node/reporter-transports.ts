import pc from "picocolors"

/**
 * Pluggable reporter output. The reporter (Gatsby's `reporter` API used by goatly and all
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
  /**
   * parts: when the part ran, as fractions (0–1) of the parent's time: [start, end]. Parts can
   * overlap (e.g. HTML rendering while the page queries still run).
   */
  span?: [number, number]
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
  /**
   * when the segment ran: [start, end] in ms since the start of the timeline (a segment can run
   * more than once). Segments that ran at the same time overlap. Without spans, the segments
   * follow one another.
   */
  spans?: Array<[number, number]>
  /** shown after the segment's bar (e.g. the CPU time of work in threads) */
  note?: string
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
  /** only print errors (default: GOATLY_SILENT) */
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
  /** the parts of an activity printed so far, by the parent's id (until its last part) */
  const pendingParts = new Map<string, LogEntry[]>()
  return {
    log(entry) {
      const silent = options.silent ?? !!process.env.GOATLY_SILENT
      if (silent && entry.level !== "error") return
      const out =
        entry.level === "error" || entry.level === "warn"
          ? (options.stderr ?? process.stderr)
          : (options.stdout ?? process.stdout)
      let text = entry.text
      if (entry.level === "error" && entry.error?.stack)
        text += `\n\n${colors.gray(entry.error.stack.split("\n").slice(1, 12).join("\n"))}`
      // parts of an activity: below the parent's text, without a label, each with its bar on the
      // parent's timeline (laid out together once the last part is there)
      if (entry.activity?.parentId) {
        const parentId = entry.activity.parentId
        const parts = pendingParts.get(parentId) ?? []
        parts.push(entry)
        if (!entry.activity.lastPart) return void pendingParts.set(parentId, parts)
        pendingParts.delete(parentId)
        const withSpans = parts.filter((p) => p.activity!.span)
        const bars = layoutBars(
          withSpans.map((p) => [p.activity!.span!]),
          PART_BAR_WIDTH,
        )
        let lines = ""
        for (const part of parts) {
          const i = withSpans.indexOf(part)
          const branch = colors.gray(part.activity!.lastPart ? PART_LAST : PART_BRANCH)
          const bar = i >= 0 ? `${drawBar(bars[i]!, PART_BAR_WIDTH, colors, "cyan")} ` : ""
          lines += `${PART_INDENT}${branch}${bar}${part.text}\n`
        }
        return void out.write(lines)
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

/** bar colors per segment position */
const SEGMENT_COLORS: Array<keyof Colors> = [
  "cyan",
  "blue",
  "magenta",
  "yellow",
  "green",
  "red",
  "white",
  "gray",
]
const BAR = "█"
const TRACK = "-"
/** characters of the timeline of an activity's parts */
const PART_BAR_WIDTH = 20

/** cells [from, to) of one bar */
export type BarCells = [number, number]

/**
 * Lays out bars on a timeline of `width` cells. Each row has one or more spans ([start, end] as
 * fractions of the timeline, 0–1). A span with time gets at least one cell, and two spans share
 * cells only if they overlap in time: one that starts when (or after) another ended is drawn
 * after it, also when rounding would put them in the same cell.
 */
export function layoutBars(rows: Array<Array<[number, number]>>, width: number): BarCells[][] {
  const clamp = (x: number) => Math.min(1, Math.max(0, x))
  const spans = rows.flatMap((row, r) =>
    row.map(([s, e]) => {
      const start = clamp(s)
      const end = Math.max(start, clamp(e))
      return { r, start, end, from: Math.round(start * width), to: Math.round(end * width) }
    }),
  )
  // (`b` runs after `a`: it starts once `a` ended, up to rounding errors of the fractions)
  const after = (b: (typeof spans)[number], a: (typeof spans)[number]) =>
    a !== b && a.end > a.start && b.start >= a.end - 1e-9
  const order = [...spans].sort((a, b) => a.start - b.start || a.end - b.end)
  // forward: at least a cell each, behind the spans that ended before
  for (const span of order) {
    for (const a of order) if (after(span, a)) span.from = Math.max(span.from, a.to)
    span.to = Math.max(span.to, span.from + (span.end > span.start ? 1 : 0))
  }
  // backward: within the timeline, before the spans that start after
  for (const span of order.toReversed()) {
    let limit = width
    for (const b of order) if (after(b, span)) limit = Math.min(limit, b.from)
    span.to = Math.min(span.to, limit)
    span.from = Math.max(0, Math.min(span.from, span.to - (span.end > span.start ? 1 : 0)))
  }
  return rows.map((_, r) => spans.filter((s) => s.r === r).map((s): BarCells => [s.from, s.to]))
}

/** a row of a timeline: `-----██████---------` (the bars' cells in `color`) */
function drawBar(bars: BarCells[], width: number, colors: Colors, color: keyof Colors): string {
  const filled = Array.from({ length: width }, () => false)
  for (const [from, to] of bars) for (let c = from; c < to; c++) filled[c] = true
  const paint = colors[color] as (s: string) => string
  let out = ""
  for (let c = 0; c < width;) {
    let n = c
    while (n < width && filled[n] === filled[c]) n++
    const run = (filled[c] ? BAR : TRACK).repeat(n - c)
    out += filled[c] ? paint(run) : colors.gray(run)
    c = n
  }
  return out
}

export interface TimingBreakdownFormatOptions {
  /** characters of the timeline (default: 40) */
  width?: number
  /** default: no colors */
  colors?: boolean | Colors
  /** the line the breakdown belongs to (default: "timing breakdown") */
  title?: string
}

/**
 * The breakdown of a line's time as a Gantt chart: one row per segment (as a tree below the line,
 * like the parts of an activity) with its time, its share and its bars on a timeline. Without
 * `spans`, the segments follow one another, each bar starts where the previous one ended:
 *
 * ```
 * Done building 120 pages in 4.21s
 *         ├─ bootstrap              1.203s  29%  ███████████-----------------------------
 *         ├─ run static queries     0.301s   7%  -----------███--------------------------
 *         ├─ run page queries       2.650s  63%  --------------█████████████████████████-
 *         └─ save caches and state  0.050s  <1%  ---------------------------------------█
 * ```
 *
 * With `spans`, segments that ran at the same time overlap (their shares then add up to more than
 * 100%). A segment with time gets at least one cell; segments without time are dimmed.
 */
export function formatTimingBreakdown(
  segments: TimingSegment[],
  options: TimingBreakdownFormatOptions = {},
): string {
  const colors: Colors =
    typeof options.colors === "object" ? options.colors : pc.createColors(!!options.colors)
  const width = Math.max(1, options.width ?? 40)
  // when each segment ran (ms since the start): as given, or one after another
  let elapsed = 0
  const timed = segments.some((s) => s.spans)
  const spans = segments.map((s): Array<[number, number]> => {
    if (timed) return (s.spans ?? []).filter(([a, b]) => b > a)
    const ms = Math.max(0, s.ms)
    elapsed += ms
    return ms > 0 ? [[elapsed - ms, elapsed]] : []
  })
  const total = Math.max(0, ...spans.flat().map(([, end]) => end))
  const labelWidth = Math.max(...segments.map((s) => s.label.length), 0)
  const times = segments.map((s) => `${(s.ms / 1000).toFixed(3)}s`)
  const timeWidth = Math.max(...times.map((t) => t.length), 0)
  const shares = segments.map((s) => {
    const percent = total > 0 ? (Math.max(0, s.ms) / total) * 100 : 0
    // (time that rounds to 0% is not nothing)
    return percent > 0 && percent < 0.5 ? "<1%" : `${Math.round(percent)}%`
  })
  const shareWidth = Math.max(...shares.map((s) => s.length), 0)
  const bars = layoutBars(
    spans.map((row) =>
      total > 0 ? row.map(([a, b]): [number, number] => [a / total, b / total]) : [],
    ),
    width,
  )
  const rows = segments.map((s, i) => {
    const timeline = drawBar(bars[i]!, width, colors, SEGMENT_COLORS[i % SEGMENT_COLORS.length]!)
    const text = `${s.label.padEnd(labelWidth)}  ${times[i]!.padStart(timeWidth)}  ${shares[i]!.padStart(shareWidth)}`
    const branch = colors.gray(i === segments.length - 1 ? PART_LAST : PART_BRANCH)
    const note = s.note ? `  ${colors.dim(s.note)}` : ""
    return `${branch}${s.ms > 0 ? text : colors.dim(text)}  ${timeline}${note}`
  })
  return [options.title ?? "timing breakdown", ...rows].join(`\n${PART_INDENT}`)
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

/**
 * A rough average speed, as Gatsby shows it: "142/s" (whole numbers from 10/s, two significant
 * digits below, e.g. "8.5/s", "0.47/s"). Empty when nothing was done or no time measured.
 */
export function formatRate(count: number, seconds: number): string {
  if (!(seconds > 0) || !(count > 0)) return ""
  const perSecond = count / seconds
  return `${perSecond >= 10 ? Math.round(perSecond) : Number(perSecond.toPrecision(2))}/s`
}

/** "build schema - 0.123s - 12 nodes" */
export function activityEndText(activity: ActivityInfo): string {
  let text = `${activity.text} - ${activity.elapsed.toFixed(3)}s`
  if (activity.share !== undefined) text += ` (${Math.round(activity.share * 100)}%)`
  if (activity.type === "progress") {
    const rate = formatRate(activity.current ?? 0, activity.elapsed)
    text += ` - ${activity.current ?? 0}/${activity.total ?? 0}${rate ? ` ${rate}` : ""}`
  }
  if (activity.status) text += ` - ${activity.status}`
  return text
}
