import { performance } from "node:perf_hooks"
import type { ActivityPart } from "../reporter"
import { formatRate, type TimingSegment } from "../reporter-transports"
import type { QueryWorkersTimings } from "./query-workers"
import type { GuardStats, WorkSpan } from "./query-worker"
import type { PageDataStats } from "./render-worker"

const seconds = (ms: number) => `${(ms / 1000).toFixed(3)}s`
const plural = (n: number, word: string, words = `${word}s`) => `${n} ${n === 1 ? word : words}`

/**
 * The fixed segments of the build's timing breakdown (in this order). They cover the build's
 * wall-clock time. Only segments that really ran at the same time overlap (HTML rendering while
 * the page queries still run in the query workers); other work that runs alongside a segment
 * (bundling while the page queries run) only counts where the build waits for it.
 */
export const BUILD_SEGMENTS = [
  // the bootstrap (its phases: BOOTSTRAP_PHASES)
  { key: "config", label: "load config and plugins" },
  { key: "cache", label: "initialize cache" },
  { key: "preBootstrap", label: "onPluginInit, onPreBootstrap" },
  { key: "schemaCustomization", label: "createSchemaCustomization" },
  { key: "sourcing", label: "source and transform nodes" },
  { key: "schema", label: "build schema" },
  { key: "createPages", label: "createPages" },
  { key: "extractQueries", label: "extract queries" },
  { key: "postBootstrap", label: "onPostBootstrap" },
  { key: "staticQueries", label: "run static queries" },
  { key: "queryWorkers", label: "start query workers" },
  { key: "pageQueries", label: "run page queries" },
  { key: "bundle", label: "wait for JavaScript bundles" },
  { key: "render", label: "build static HTML" },
  { key: "postBuild", label: "onPostBuild" },
  { key: "finalize", label: "save caches and state" },
] as const

export type BuildSegment = (typeof BUILD_SEGMENTS)[number]["key"]

/**
 * Segments shown as one row of the breakdown (in the place of the first one): the page queries and
 * the HTML – with the page-data.json files, written between the pages – run together in the query
 * workers, so their times are not apart on the timeline. The row's time is the time either of them
 * ran.
 */
export const COMBINED_SEGMENTS = [
  {
    key: "queriesAndRender",
    label: "run page queries and build static HTML",
    of: ["pageQueries", "render"] as BuildSegment[],
  },
] as const

export type CombinedSegment = (typeof COMBINED_SEGMENTS)[number]["key"]

/**
 * Splits the build's wall-clock time into the predefined segments: each `until()` attributes the
 * time since the previous checkpoint to a segment, so the segments cover the whole build. A
 * segment that began earlier, alongside the previous ones, passes `from`. `note()` adds a note to
 * a row of the breakdown (e.g. CPU times).
 */
export class SegmentClock {
  private last: number
  private readonly start: number
  /** when each segment ran, in ms since the start */
  private readonly spans = Object.fromEntries(
    BUILD_SEGMENTS.map((s) => [s.key, []]),
  ) as unknown as Record<BuildSegment, Array<[number, number]>>
  private readonly notes: Partial<Record<BuildSegment | CombinedSegment, string>> = {}

  constructor(start = performance.now()) {
    this.start = this.last = start
  }

  /**
   * the time from the previous checkpoint (or from `from`, when the segment began earlier,
   * alongside the previous segments) to `at` (default: now) belongs to `segment`
   */
  until(segment: BuildSegment, at = performance.now(), from?: number) {
    const end = Math.max(this.last, at)
    const begin = from === undefined ? this.last : Math.min(this.last, Math.max(this.start, from))
    this.last = end
    if (end <= begin) return
    const spans = this.spans[segment]
    const previous = spans.at(-1)
    const span: [number, number] = [begin - this.start, end - this.start]
    // (contiguous with its previous span: one span)
    if (previous && previous[1] >= span[0]) previous[1] = Math.max(previous[1], span[1])
    else spans.push(span)
  }

  /** a note shown after the row's bar (replaces an earlier one) */
  note(row: BuildSegment | CombinedSegment, text: string) {
    this.notes[row] = text
  }

  /** milliseconds per segment (segments that ran at the same time both count that time) */
  totals(): Record<BuildSegment, number> {
    return Object.fromEntries(
      BUILD_SEGMENTS.map((s) => [s.key, spanMs(this.spans[s.key])]),
    ) as Record<BuildSegment, number>
  }

  /**
   * the rows of the breakdown: all predefined segments (also the empty ones), in order, with when
   * they ran – those of COMBINED_SEGMENTS as one row
   */
  segments(): TimingSegment[] {
    const rows: TimingSegment[] = []
    const note = (key: BuildSegment | CombinedSegment) =>
      this.notes[key] ? { note: this.notes[key] } : {}
    for (const s of BUILD_SEGMENTS) {
      const combined = COMBINED_SEGMENTS.find((c) => c.of.includes(s.key))
      if (combined && combined.of[0] !== s.key) continue
      const spans = combined
        ? union(combined.of.flatMap((key) => this.spans[key]))
        : this.spans[s.key].map(([a, b]): [number, number] => [a, b])
      rows.push({
        key: combined?.key ?? s.key,
        label: combined?.label ?? s.label,
        ms: spanMs(spans),
        spans,
        ...note(combined?.key ?? s.key),
      })
    }
    return rows
  }
}

const spanMs = (spans: Array<[number, number]>) => spans.reduce((ms, [a, b]) => ms + b - a, 0)

/** the time covered by any of the spans, as spans that don't overlap (in order) */
function union(spans: Array<[number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = []
  for (const [a, b] of [...spans].sort((x, y) => x[0] - y[0])) {
    const previous = out.at(-1)
    if (previous && previous[1] >= a) previous[1] = Math.max(previous[1], b)
    else out.push([a, b])
  }
  return out
}

/** garbage collection shows in a part's status from this share of the workers' busy time (and 1 s) */
const NOTABLE_GC_SHARE = 0.1
const NOTABLE_MS = 1000

/**
 * "workers busy 481.633s in total, 190.214s of it on a CPU", and where else that time went when
 * it was not the work itself: V8's garbage collections (a large heap makes each one slow). The CPU
 * time (where it is measured per thread) is much less than the busy time when the threads wait:
 * for a CPU (more workers than CPUs, a CPU quota), for the disk, or for work done elsewhere (jobs
 * in the main thread, a plugin's native code or requests).
 */
export function busyText(span: WorkSpan): string {
  const parts = [`workers busy ${seconds(span.ms)} in total`]
  const { gcMs = 0, cpuMs } = span
  if (gcMs >= NOTABLE_MS && gcMs >= NOTABLE_GC_SHARE * span.ms)
    parts.push(`${seconds(gcMs)} of it collecting garbage`)
  if (cpuMs !== undefined && span.ms > 0) parts.push(`${seconds(cpuMs)} of it on a CPU`)
  return parts.join(", ")
}

/**
 * What the query workers' heap guards did, for the step's status: "caches dropped 38 times for
 * memory, 29.702s of forced garbage collection" – the time of all the collections they forced
 * (also those after which the caches stayed; between batches: not part of the workers' busy
 * times), from a second. Empty when they did nothing worth a mention.
 */
export function guardText(guard: GuardStats | undefined): string {
  if (!guard) return ""
  return [
    guard.releases > 0 && `caches dropped ${plural(guard.releases, "time")} for memory`,
    guard.ms >= NOTABLE_MS && `${seconds(guard.ms)} of forced garbage collection`,
  ]
    .filter(Boolean)
    .join(", ")
}

/**
 * When HTML rendering of the pipelined worker step began (ms since the epoch), or `undefined` when
 * no page was rendered: never before the workers were ready or the bundles existed (the steps
 * before it), so only the page queries overlap it.
 */
export function pipelinedRenderStart(t: QueryWorkersTimings): number | undefined {
  if (!(t.render.end >= t.render.start)) return undefined
  return Math.max(t.ready, t.renderJob, t.render.start)
}

/**
 * The parts of the pipelined worker step on its timeline: persisting the data for the workers,
 * starting them (each loads the datastore, e.g. the logfile store's index), running the page
 * queries, waiting for the bundles (when the queries were done first) and building the HTML.
 * The first parts follow one another; HTML rendering starts as soon as the bundles exist, often
 * while queries still run, so its part (with its `offset`) overlaps the queries: its time is the
 * whole time it ran, and its status says how much of it was alongside the queries. The page-data.json
 * files are written between the pages, by the threads that render them: their part covers the same
 * time as the HTML's, and the HTML's busy and CPU time are without them. Every part with work says
 * the workers' busy time and their CPU time for it.
 */
export function pipelineParts(o: {
  /** start of the step (ms since the epoch) */
  start: number
  /** end of the step (ms since the epoch) */
  end: number
  /** persisting the datastore, the caches and the inference results before the workers start */
  persistMs: number
  workers: number
  timings: QueryWorkersTimings
  queries: number
  rendered: number
  skipped: number
}): ActivityPart[] {
  const { query, render } = o.timings
  // checkpoints on the step's timeline (each at least the previous one)
  let last = o.start
  const until = (at: number) => {
    const from = last
    last = Math.min(o.end, Math.max(last, at))
    return (last - from) / 1000
  }
  const parts: ActivityPart[] = [
    { text: "persist data for the query workers", elapsed: until(o.start + o.persistMs) },
    {
      text: "start query workers",
      elapsed: until(o.timings.ready),
      status: plural(o.workers, "worker"),
    },
  ]
  const queried = query.end >= query.start
  parts.push({
    text: "run page queries",
    elapsed: until(queried ? query.end : o.timings.ready),
    // (the step's time includes the pages rendered meanwhile: this is the queries' own)
    status: [
      plural(o.queries, "query", "queries"),
      // (the average speed while the workers ran queries)
      queried && o.queries > 0 && formatRate(o.queries, (query.end - query.start) / 1000),
      queried && query.ms > 0 && busyText(query),
    ]
      .filter(Boolean)
      .join(", "),
  })
  const queriesEnd = last
  if (o.timings.renderJob > last) {
    parts.push({ text: "wait for the JavaScript bundles", elapsed: until(o.timings.renderJob) })
  }
  const rendering = render.end >= render.start
  // (rendering from its first page to the end of the step)
  const renderStart = Math.min(o.end, Math.max(o.start, pipelinedRenderStart(o.timings) ?? last))
  const alongside = Math.max(0, queriesEnd - renderStart)
  const after = Math.max(0, o.end - Math.max(renderStart, queriesEnd))
  parts.push({
    text: "build static HTML for pages",
    elapsed: (o.end - renderStart) / 1000,
    offset: (renderStart - o.start) / 1000,
    status: [
      plural(o.rendered, "page"),
      rendering && o.rendered > 0 && formatRate(o.rendered, (render.end - render.start) / 1000),
      o.skipped && `${o.skipped} unchanged`,
      alongside > 0 && `${seconds(alongside)} alongside the queries, ${seconds(after)} after them`,
      rendering && busyText(htmlSpan(render, o.timings.pageData)),
    ]
      .filter(Boolean)
      .join(", "),
  })
  const pageData = o.timings.pageData
  if (pageData?.files) {
    // (written between the pages, by the threads that render them: in the same time)
    parts.push({
      text: "write page-data.json files",
      elapsed: (o.end - renderStart) / 1000,
      offset: (renderStart - o.start) / 1000,
      status: [
        plural(pageData.files, "file"),
        pageData.background > 0 && `${pageData.background} in the background`,
        busyText({ ms: pageData.ms, start: render.start, end: render.end, cpuMs: pageData.cpuMs }),
      ]
        .filter(Boolean)
        .join(", "),
    })
  }
  return parts
}

/** the HTML rendering's own time: the render span without writing the page-data.json files */
export function htmlSpan(render: WorkSpan, pageData: PageDataStats | undefined): WorkSpan {
  if (!pageData) return render
  return {
    ...render,
    ms: Math.max(0, render.ms - pageData.ms),
    cpuMs:
      render.cpuMs === undefined ? undefined : Math.max(0, render.cpuMs - (pageData.cpuMs ?? 0)),
  }
}

/**
 * "page-data.json 3.210s (1.020s on a CPU)" for the status of the main thread's render step, empty
 * when no file was written
 */
export function pageDataText(stats: PageDataStats): string {
  if (!stats.files) return ""
  const cpu = stats.cpuMs === undefined ? "" : ` (${seconds(stats.cpuMs)} on a CPU)`
  return `page-data.json ${seconds(stats.ms)}${cpu}`
}

/**
 * "CPU: queries 16.822s, HTML 2.443s, page-data.json 0.066s" – the threads' CPU time for each kind
 * of work of the combined row of the build's breakdown (without CPU times per thread, e.g. on Bun:
 * their busy times, "busy: …"). Empty when there was none.
 */
export function workNote(work: {
  query?: WorkSpan
  render?: WorkSpan
  /** the page-data.json files of `render` (its HTML's own time is without them) */
  renderPageData?: PageDataStats
  /** all page-data.json files */
  pageData?: PageDataStats
}): string {
  const html = work.render && htmlSpan(work.render, work.renderPageData)
  const parts: Array<[string, { ms: number; cpuMs?: number }]> = []
  if (work.query?.ms) parts.push(["queries", work.query])
  if (html?.ms) parts.push(["HTML", html])
  if (work.pageData?.files) parts.push(["page-data.json", work.pageData])
  if (!parts.length) return ""
  const cpu = parts.every(([, p]) => p.cpuMs !== undefined)
  const text = parts.map(([name, p]) => `${name} ${seconds(cpu ? p.cpuMs! : p.ms)}`).join(", ")
  return `${cpu ? "CPU" : "busy"}: ${text}`
}
