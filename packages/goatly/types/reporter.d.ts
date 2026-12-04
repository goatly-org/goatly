export interface ActivityTracker {
  start(): void
  end(): void
  done(): void
  span: Record<string, unknown>
  setStatus(status: string): void
  panic(errorMeta: string | object, error?: object): never
  panicOnBuild(errorMeta: string | object, error?: object): void
}

export interface ProgressActivityTracker extends ActivityTracker {
  tick(increment?: number): void
  total: number
}

export interface ActivityArgs {
  parentSpan?: object
  id?: string
  tags?: Record<string, unknown>
}

export interface Reporter {
  stripIndent(strings: TemplateStringsArray | string, ...values: unknown[]): string
  format: Record<string, (text: string) => string>
  setVerbose(isVerbose?: boolean): void
  setNoColor(noColor?: boolean): void
  setErrorMap(
    map: Record<
      string,
      { text: (context: any) => string; level?: string; type?: string; category?: string }
    >,
  ): void
  panic(errorMeta: unknown, error?: unknown): never
  panicOnBuild(errorMeta: unknown, error?: unknown): void
  error(errorMeta: unknown, error?: unknown): void
  uptime(prefix: string): void
  verbose(text: string): void
  success(text: string): void
  info(text: string): void
  warn(text: string): void
  log(text?: string): void
  /** a line with the breakdown of its time below it: a Gantt chart of the segments */
  timingBreakdown(title: string, segments: TimingSegment[], level?: "info" | "success"): void
  activityTimer(text: string, activityArgs?: ActivityArgs, pluginName?: string): ActivityTracker
  phantomActivity(text: string, activityArgs?: ActivityArgs): ActivityTracker
  createProgress(
    text: string,
    total?: number,
    start?: number,
    activityArgs?: ActivityArgs,
  ): ProgressActivityTracker
}

export type LogLevel = "error" | "warn" | "info" | "success" | "verbose" | "log"

/** Gatsby structured error details (see `reporter.error(errorMeta, error)`) */
export interface LogEntryError {
  id?: string
  category?: string
  type?: string
  level?: string
  context?: Record<string, unknown>
  filePath?: string
  location?: unknown
  pluginName?: string
  message?: string
  stack?: string
  name?: string
}

export interface ActivityInfo {
  id: string
  text: string
  type: "spinner" | "progress"
  status?: string
  current?: number
  total?: number
  /** seconds since the activity started */
  elapsed: number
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
  error?: LogEntryError
  /** success lines of finished activities */
  activity?: ActivityInfo
  /** worker thread id for entries logged in a worker thread */
  threadId?: number
  /** timing breakdowns (e.g. at the end of a build): the segments of the total time, in order */
  breakdown?: { title: string; segments: TimingSegment[] }
}

/** a segment of a timing breakdown */
export interface TimingSegment {
  key: string
  label: string
  /** milliseconds */
  ms: number
  /** shown after the segment's bar (e.g. the CPU time of work in threads) */
  note?: string
}

export interface TimingBreakdownFormatOptions {
  /** characters of the timeline (default: 40) */
  width?: number
  /** default: no colors */
  colors?: boolean
  /** the line the breakdown belongs to (default: "timing breakdown") */
  title?: string
}

/** Where reporter output goes. All methods but `log` are optional. */
export interface ReporterTransport {
  log(entry: LogEntry): void
  activityStart?(activity: ActivityInfo): void
  activityUpdate?(activity: ActivityInfo): void
  /** transports without it receive a `success` log entry with `activity` set */
  activityEnd?(activity: ActivityInfo): void
  flush?(): void | Promise<void>
}

export interface ConsoleTransportOptions {
  stdout?: NodeJS.WritableStream
  stderr?: NodeJS.WritableStream
  colors?: boolean
  silent?: boolean
}
export interface JsonTransportOptions {
  stream?: NodeJS.WritableStream
  activityEvents?: boolean
}
export interface LoggerLike {
  error: (...args: any[]) => unknown
  warn: (...args: any[]) => unknown
  info: (...args: any[]) => unknown
  debug?: (...args: any[]) => unknown
  verbose?: (...args: any[]) => unknown
  [key: string]: unknown
}
export interface LoggerTransportOptions {
  /** `logger.info(message, meta)` (winston, consola, console) or `logger.info(meta, message)` (pino, bunyan); detected by default */
  style?: "message-first" | "object-first"
  verboseLevel?: string
  successLevel?: string
  activityStarts?: boolean
}

/** Gatsby style console output (the default) */
export declare function consoleTransport(options?: ConsoleTransportOptions): ReporterTransport
/** one JSON object per line */
export declare function jsonTransport(options?: JsonTransportOptions): ReporterTransport
/** all output to an existing logger: winston, pino, bunyan, consola, console, … */
export declare function loggerTransport(
  logger: LoggerLike,
  options?: LoggerTransportOptions,
): ReporterTransport
export declare function activityEndText(activity: ActivityInfo): string
/** the segments as a Gantt chart: a row per segment with its time, share and bar on a timeline */
export declare function formatTimingBreakdown(
  segments: TimingSegment[],
  options?: TimingBreakdownFormatOptions,
): string

export interface ReporterControl {
  /** replaces the transports (overrides `reporter` in gatsby-config) */
  setTransports(transports: ReporterTransport | ReporterTransport[]): void
  addTransport(transport: ReporterTransport): void
  getTransports(): ReporterTransport[]
  /** resolves when asynchronous transports wrote their output */
  flush(): Promise<void>
  isVerbose: boolean
}

export declare const reporter: Reporter & ReporterControl
export default reporter
