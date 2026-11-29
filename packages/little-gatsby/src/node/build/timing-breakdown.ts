import { performance } from "node:perf_hooks"
import type { ActivityPart } from "../reporter"
import { formatRate, type TimingSegment } from "../reporter-transports"
import type { QueryWorkersTimings } from "./query-workers"

const seconds = (ms: number) => `${(ms / 1000).toFixed(3)}s`
const plural = (n: number, word: string, words = `${word}s`) => `${n} ${n === 1 ? word : words}`

/**
 * The fixed segments of the build's timing breakdown (in this order). They cover the build's
 * wall-clock time without overlap: work that runs alongside another segment (bundling while the
 * page queries run) only counts where the build waits for it.
 */
export const BUILD_SEGMENTS = [
  { key: "bootstrap", label: "bootstrap" },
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
 * Splits the build's wall-clock time into the predefined segments: each `until()` attributes the
 * time since the previous checkpoint to a segment, so the segments always add up to the total.
 */
export class SegmentClock {
  private last: number
  private readonly ms = Object.fromEntries(BUILD_SEGMENTS.map((s) => [s.key, 0])) as Record<
    BuildSegment,
    number
  >

  constructor(start = performance.now()) {
    this.last = start
  }

  /** the time from the previous checkpoint to `at` (default: now) belongs to `segment` */
  until(segment: BuildSegment, at = performance.now()) {
    const end = Math.max(this.last, at)
    this.ms[segment] += end - this.last
    this.last = end
  }

  /** milliseconds per segment */
  totals(): Record<BuildSegment, number> {
    return { ...this.ms }
  }

  /** all predefined segments (also the empty ones), in order */
  segments(): TimingSegment[] {
    return BUILD_SEGMENTS.map((s) => ({ key: s.key, label: s.label, ms: this.ms[s.key] }))
  }
}

/**
 * The parts of the pipelined worker step on its timeline: persisting the data for the workers,
 * starting them (each loads the datastore, e.g. the logfile store's index), running the page
 * queries, waiting for the bundles (when the queries were done first) and building the HTML.
 * The first parts follow one another; HTML rendering starts as soon as the bundles exist, often
 * while queries still run, so its part (with its `offset`) overlaps the queries: its time is the
 * whole time it ran, and its status says how much of it was alongside the queries.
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
      queried && query.ms > 0 && `workers busy ${seconds(query.ms)} in total`,
    ]
      .filter(Boolean)
      .join(", "),
  })
  const queriesEnd = last
  if (o.timings.renderJob > last) {
    parts.push({ text: "wait for the JavaScript bundles", elapsed: until(o.timings.renderJob) })
  }
  const rendering = render.end >= render.start
  // (rendering from its first page to the end of the step, at the earliest after the workers
  // were ready)
  const renderStart = rendering
    ? Math.min(o.end, Math.max(o.timings.ready, o.start, render.start))
    : queriesEnd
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
      rendering && `workers busy ${seconds(render.ms)} in total`,
    ]
      .filter(Boolean)
      .join(", "),
  })
  return parts
}
