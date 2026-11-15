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
  activityTimer(text: string, activityArgs?: ActivityArgs, pluginName?: string): ActivityTracker
  phantomActivity(text: string, activityArgs?: ActivityArgs): ActivityTracker
  createProgress(
    text: string,
    total?: number,
    start?: number,
    activityArgs?: ActivityArgs,
  ): ProgressActivityTracker
}

export declare const reporter: Reporter
export default reporter
