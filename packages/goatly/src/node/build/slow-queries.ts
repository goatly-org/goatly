import { performance } from "node:perf_hooks"

/**
 * Fewer page queries than the threshold of query workers run in the main thread, until it would
 * work this long (ms) on those not started: these move to query workers. Resolvers that work on a
 * CPU (syntax highlighting with type checking: the 384 queries of a site took 174 s) keep the main
 * thread from serving the bundler's process, too; with 3 workers its queries took 85 s. Workers
 * take about 2 s to start and a heap each, and the time is projected from a sample: 10 s leaves a
 * margin.
 */
const SLOW_QUERIES_MS = 10_000
/** a sample for that projection lasts until the first query that ends this long (ms) after its start */
const QUERY_SAMPLE_MS = 1000
/** the share of a sample the main thread must have worked for queries to be slow, not waiting */
const QUERY_BUSY_SHARE = 0.5
/** a sample that has waited more than that share for this long (ms) ends the sampling */
export const QUERY_WAIT_MS = 250

type LoopUse = ReturnType<typeof performance.eventLoopUtilization>

/** the time and the event loop's work of the thread (tests set them) */
export interface SampleClock {
  now(): number
  loopUse(since?: LoopUse): LoopUse
}

/**
 * Tells whether the page queries the main thread has not started are slow (see SLOW_QUERIES_MS),
 * from samples of those it runs.
 *
 * A sample counts the time the thread worked. Queries that mostly wait (for a file, an image, the
 * network) gain nothing from workers: they are not slow, and `waits` tells so before any of them
 * ends. (Bun reports no working time: no queries are slow there.)
 * The first sample only tells that queries are not slow: it also builds indexes and loads what
 * the resolvers need – which every worker does again, so the queries left must take twice that.
 * (The indexes of another template, built in a later sample, count as time of its queries.)
 */
export function sampleSlowQueries(
  clock: SampleClock = {
    now: () => performance.now(),
    loopUse: (since) => performance.eventLoopUtilization(since),
  },
) {
  let start = clock.now()
  let loopStart = clock.loopUse()
  let ended = 0
  /** the time (ms) the thread worked in the first sample */
  let firstMs: number | undefined
  return {
    /** whether the thread mostly waited in this sample: its queries are not slow */
    waits: () =>
      clock.now() - start >= QUERY_WAIT_MS &&
      clock.loopUse(loopStart).utilization < QUERY_BUSY_SHARE,
    /**
     * A query ended and `left` have not started: whether those are slow – undefined while the
     * sample goes on, or another one is needed
     */
    queryEnded(left: number): boolean | undefined {
      ended++
      const now = clock.now()
      if (now - start < QUERY_SAMPLE_MS) return undefined
      const { active, utilization } = clock.loopUse(loopStart)
      const slow =
        utilization >= QUERY_BUSY_SHARE &&
        (active / ended) * left >= Math.max(SLOW_QUERIES_MS, 2 * (firstMs ?? 0))
      if (!slow || firstMs !== undefined) return slow
      firstMs = active
      start = now
      loopStart = clock.loopUse()
      ended = 0
      return undefined
    },
  }
}
