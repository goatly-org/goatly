import { describe, expect, it } from "vitest"
import type { WorkSpan } from "../src/node/build/query-worker"
import { mergeRunResults, type QueryWorkersRunResult } from "../src/node/build/query-workers"
import { createWorkClock } from "../src/node/build/work-clock"

describe("work clock", () => {
  const span = (): WorkSpan => ({ ms: 0, start: Infinity, end: -Infinity })
  /** a thread whose clock and CPU time the test moves */
  const thread = (cpuMeasured = true) => {
    const state = { t: 0, cpu: 0 }
    const clock = createWorkClock({
      epoch: () => 1_000_000 + state.t,
      now: () => state.t,
      cpu: () => (cpuMeasured ? state.cpu : undefined),
    })
    /** `ms` pass, `busy` of them on a CPU */
    const pass = (ms: number, busy = ms) => {
      state.t += ms
      state.cpu += busy
    }
    return { state, clock, pass }
  }

  it("adds up the time, the CPU time and the span of a kind of work", () => {
    const { clock, pass } = thread()
    const query = span()
    pass(100)
    let work = clock.begin(query)
    pass(50, 40)
    clock.end(work)
    pass(10)
    work = clock.begin(query)
    pass(30, 30)
    clock.end(work)
    expect(query).toEqual({ ms: 80, start: 1_000_100, end: 1_000_190, cpuMs: 70, gcMs: 0 })
  })

  it("leaves out work that turned out to be none", () => {
    const { clock, pass } = thread()
    const query = span()
    const work = clock.begin(query)
    pass(50)
    clock.end(work, false)
    expect(query).toEqual(span())
  })

  it("counts work within other work once, for its own kind", () => {
    const { clock, pass } = thread()
    const query = span()
    const render = span()
    const rendering = clock.begin(render)
    pass(20, 20)
    const querying = clock.begin(query)
    pass(30, 10)
    clock.end(querying)
    pass(50, 50)
    clock.end(rendering)
    expect(query).toMatchObject({ ms: 30, cpuMs: 10 })
    expect(render).toMatchObject({ ms: 70, cpuMs: 70, start: 1_000_000, end: 1_000_100 })
  })

  it("matches a collection to the work that ran when it began", () => {
    const { clock, pass } = thread()
    const query = span()
    const render = span()
    // a batch: queries (0–100), then rendering (100–300) with a query in it (150–170)
    const querying = clock.begin(query)
    pass(100)
    clock.end(querying)
    const rendering = clock.begin(render)
    pass(50)
    // (reported while later work runs: the collections of the queries)
    clock.collected(10, 5)
    clock.collected(90, 20)
    const again = clock.begin(query)
    pass(20)
    clock.end(again)
    pass(130)
    clock.collected(120, 7)
    clock.collected(160, 3)
    clock.end(rendering)
    // (…and after it ended: the collections of the rendering; between batches: nobody's)
    pass(40)
    clock.collected(250, 11)
    clock.collected(320, 99)
    expect(query.gcMs).toBe(5 + 20 + 3)
    expect(render.gcMs).toBe(7 + 11)
    // the time of a span includes its collections
    expect(query.ms).toBe(120)
    expect(render.ms).toBe(180)
  })

  it("works without a CPU time per thread", () => {
    const { clock, pass } = thread(false)
    const render = span()
    const work = clock.begin(render)
    pass(40)
    clock.end(work)
    expect(render).toEqual({ ms: 40, start: 1_000_000, end: 1_000_040, gcMs: 0 })
  })
})

describe("merged run results", () => {
  it("add up where the workers' time went, and what their heap guards did", () => {
    const run = (timings: QueryWorkersRunResult["timings"]): QueryWorkersRunResult => ({
      queryErrors: [],
      queries: [],
      render: { rendered: 0, skipped: 0, digests: {}, errors: [] },
      timings,
      unfinished: [],
      deferred: [],
      sitePagesRead: false,
      recovered: 0,
      workers: { initial: 2, min: 2, peak: 2, added: 0, retired: 0, shed: 0 },
    })
    const merged = mergeRunResults(
      run({
        query: { ms: 100, start: 10, end: 60, gcMs: 20, cpuMs: 90 },
        render: { ms: 200, start: 30, end: 90, gcMs: 5 },
        guard: { ms: 1500, releases: 2 },
        ready: 10,
        handled: 60,
        renderJob: 20,
      }),
      run({
        query: { ms: 10, start: 100, end: 110, gcMs: 1, cpuMs: 9 },
        render: { ms: 20, start: 105, end: 120, gcMs: 2, cpuMs: 18 },
        guard: { ms: 500, releases: 1 },
        ready: 95,
        handled: 110,
        renderJob: 0,
      }),
    )
    expect(merged.timings.query).toEqual({ ms: 110, start: 10, end: 110, gcMs: 21, cpuMs: 99 })
    // (the CPU time of the first run's rendering was not measured: what is known adds up)
    expect(merged.timings.render).toEqual({ ms: 220, start: 30, end: 120, gcMs: 7, cpuMs: 18 })
    expect(merged.timings.guard).toEqual({ ms: 2000, releases: 3 })
  })
})
