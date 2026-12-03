import { EventEmitter } from "node:events"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * The adaptive pool's worker lifecycle (src/node/build/query-workers.ts) with fake workers: the
 * governor's decisions (retire, stop, start, budgets) come from a script or at random, the workers
 * answer, run out of memory or crash at random. Every page must end up exactly once – built, left
 * to the main thread or deferred –, the run must settle without a tick holding it, and no message
 * may reach a stopped or finished worker.
 */

class FakeWorker extends EventEmitter {
  static all: FakeWorker[] = []
  static violations: string[] = []
  sent: any[] = []
  terminated = false
  jobReceived = false
  finishedSent = false
  isReady = false
  /** id of the message not answered yet */
  inflight: number | undefined
  workerId: number
  constructor(
    public file: string,
    public opts: any,
  ) {
    super()
    this.workerId = opts.workerData.workerId
    FakeWorker.all.push(this)
  }
  postMessage(msg: any) {
    if (this.terminated)
      FakeWorker.violations.push(`${msg.type} to stopped worker ${this.workerId}`)
    if (this.finishedSent)
      FakeWorker.violations.push(`${msg.type} to finished worker ${this.workerId}`)
    if (this.inflight !== undefined)
      FakeWorker.violations.push(
        `${msg.type} to worker ${this.workerId} with ${this.inflight} in flight`,
      )
    this.inflight = msg.id
    this.sent.push(msg)
  }
  terminate() {
    this.terminated = true
    return Promise.resolve(0)
  }
  get last() {
    return this.sent[this.sent.length - 1]
  }
}

vi.mock("node:worker_threads", async (orig) => ({ ...(await orig<any>()), Worker: FakeWorker }))
vi.mock("../src/node/reporter", async (orig) => {
  const actual: any = await orig()
  actual.reporter.warn = () => {}
  actual.reporter.verbose = () => {}
  return actual
})

const { createQueryWorkers } = await import("../src/node/build/query-workers")
const { WorkerControl } = await import("../src/node/build/memory-governor")

const span = () => ({ ms: 0, start: Infinity, end: -Infinity })
/** the workers that answered a page's query batch, by page path */
const answerers = new Map<string, Set<FakeWorker>>()
const ready = (w: FakeWorker) => {
  w.isReady = true
  w.emit("message", { type: "ready" })
}
/** answers the message in flight (`deferred`: pages left to the main thread) */
function answer(w: FakeWorker, deferred: Set<string> = new Set()) {
  const msg = w.last
  w.inflight = undefined
  if (msg.type === "finish") {
    w.finishedSent = true
    w.emit("message", { type: "finished", id: msg.id, timings: { query: span(), render: span() } })
    return
  }
  const reply = {
    type: "batch",
    id: msg.id,
    buffered: false,
    bytes: 0,
    bufferedBytes: 0,
    heapRatio: 0.1,
    timings: { query: span(), render: span() },
    queries: [] as any[],
    queryErrors: [],
    render: { rendered: 0, skipped: 0, digests: {} as Record<string, string>, errors: [] },
    deferred: [] as string[],
    sitePagesRead: false,
  }
  if (msg.type === "query") {
    for (const it of msg.items) {
      const by = answerers.get(it.page.path) ?? new Set()
      answerers.set(it.page.path, by.add(w))
    }
    const built = msg.items.filter((it: any) => !deferred.has(it.page.path))
    reply.deferred = msg.items
      .filter((it: any) => deferred.has(it.page.path))
      .map((it: any) => it.page.path)
    reply.queries = built
      .filter((it: any) => it.resultHash === undefined)
      .map((it: any) => [it.page.path, "h", [], []])
    reply.bytes = built.length * 1000
    if (!w.jobReceived) reply.buffered = true
    else {
      reply.render.rendered = built.length
      for (const it of built) reply.render.digests[it.page.path] = "d"
    }
  } else if (msg.type === "render") w.jobReceived = true
  else if (msg.type === "flush") {
    reply.render.rendered = msg.paths.length
    for (const p of msg.paths) reply.render.digests[p] = "d"
  }
  w.emit("message", reply)
}
const die = (w: FakeWorker, oom: boolean) => {
  w.inflight = undefined
  w.emit(
    "error",
    oom
      ? Object.assign(new Error("out of memory"), { code: "ERR_WORKER_OUT_OF_MEMORY" })
      : new Error("crash"),
  )
}
const noDecision = (more: object = {}) => ({
  zone: "green",
  budgets: new Map(),
  ping: [],
  retire: [],
  spawn: 0,
  note: "",
  ...more,
})
const heap = { limitMb: 2048, ladder: [2048, 4096], source: "default" as const }
const pages = (n: number, cached = 0) =>
  Array.from({ length: n }, (_, i) => ({
    page: { path: `/p${i}/`, componentPath: "c", context: {} } as any,
    ...(i >= n - cached ? { resultHash: "r" } : {}),
  }))
/** pages of several templates, in turn: page i has the template `t${i % templates}` */
const templated = (n: number, templates: number, cached = 0) =>
  Array.from({ length: n }, (_, i) => ({
    page: { path: `/p${i}/`, componentPath: `t${i % templates}`, context: {} } as any,
    ...(i >= n - cached ? { resultHash: "r" } : {}),
  }))
/** the pilot pages: the first page to query of each page query, at most 50 */
const pilotOf = (work: any[], componentQueries: Record<string, number>) => {
  const seen = new Set<number>()
  const paths: string[] = []
  for (const it of work) {
    const query = componentQueries[it.page.componentPath]
    if (it.resultHash !== undefined || query === undefined || seen.has(query)) continue
    seen.add(query)
    paths.push(it.page.path)
    if (paths.length === 50) break
  }
  return paths
}
const paths = (msg: any): string[] => msg.items.map((it: any) => it.page.path)
const flush = () => new Promise((r) => setImmediate(r))
const progress = { onQueried() {}, onRendered() {} }

function pool(step: (input: any) => any, admit: () => boolean = () => true) {
  return {
    governor: {
      state: undefined,
      cooldown: 20,
      initialCount: () => 1,
      initialBudget: () => 512,
      admitRespawn: admit,
      step,
    } as any,
    sample: () => ({ availMb: 4000, ownMb: 500, limitMb: 16000, ageMs: 0 }),
    maxWorkers: 4,
    capMb: () => 1024,
    timeScale: 1,
  }
}
function track(p: Promise<any>) {
  const state: { settled: boolean; value?: any; error?: unknown } = { settled: false }
  p.then(
    (value) => Object.assign(state, { settled: true, value }),
    (error) => Object.assign(state, { settled: true, error }),
  )
  return state
}

beforeEach(() => {
  FakeWorker.all.length = 0
  FakeWorker.violations.length = 0
  answerers.clear()
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
})
afterEach(() => vi.useRealTimers())

describe("adaptive pool lifecycle", () => {
  it("a retiring worker that dies while saving its caches: the main thread builds the rest at once", async () => {
    const decisions: any[] = []
    const qw = createQueryWorkers(2, { directory: "/x", componentQueries: {} } as any, {
      heap,
      adaptive: pool(
        () => decisions.shift() ?? noDecision(),
        () => false,
      ),
    })
    const run = track(qw.run(pages(100), Promise.resolve({} as any), progress))
    const [a, b] = FakeWorker.all
    await flush()
    ready(a!)
    ready(b!)
    answer(a!)
    answer(b!)
    // a retires while its batch is in flight, then b is stopped: a is left, saving its caches
    decisions.push(noDecision({ retire: [0] }))
    vi.advanceTimersByTime(250)
    answer(a!)
    expect(a!.last.type).toBe("finish")
    decisions.push(noDecision({ shed: { id: 1, own: false } }))
    vi.advanceTimersByTime(250)
    expect(b!.terminated).toBe(true)
    die(a!, true)
    await flush()
    // (without a tick: the process would exit otherwise)
    expect(run.settled).toBe(true)
    expect(run.value.unfinished.length).toBeGreaterThan(0)
    expect(FakeWorker.violations).toEqual([])
  })

  it("a worker stopped after every page was built: the run still ends", async () => {
    const decisions: any[] = []
    const qw = createQueryWorkers(2, { directory: "/x", componentQueries: {} } as any, {
      heap,
      adaptive: pool(() => decisions.shift() ?? noDecision()),
    })
    const run = track(qw.run(pages(10), Promise.resolve({} as any), progress))
    const [a, b] = FakeWorker.all
    await flush()
    ready(a!)
    ready(b!)
    answer(a!) // render job
    answer(a!) // every page
    expect(a!.last.type).toBe("finish")
    answer(a!)
    // b still loads the renderer when memory runs out: it is stopped
    expect(b!.last.type).toBe("render")
    expect(run.settled).toBe(false)
    decisions.push(noDecision({ zone: "red", shed: { id: b!.workerId, own: false } }))
    vi.advanceTimersByTime(250)
    await flush()
    expect(run.settled).toBe(true)
    expect(Object.keys(run.value.render.digests)).toHaveLength(10)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("workers trimmed before the run (fewer fit in JS) get no pages; the others build them", async () => {
    const qw = createQueryWorkers(3, { directory: "/x", componentQueries: {} } as any, {
      heap,
      adaptive: pool(() => noDecision()),
    })
    const [a, b, c] = FakeWorker.all
    ready(b!)
    qw.trim(1)
    expect(qw.size).toBe(1)
    expect([a!.terminated, b!.terminated, c!.terminated]).toEqual([false, true, true])
    const run = track(qw.run(pages(10), Promise.resolve({} as any), progress))
    await flush()
    ready(a!)
    answer(a!) // render job
    answer(a!) // every page
    answer(a!) // finish
    await flush()
    expect(run.settled).toBe(true)
    expect(Object.keys(run.value.render.digests)).toHaveLength(10)
    expect(b!.sent.length + c!.sent.length).toBe(0)
    expect(FakeWorker.violations).toEqual([])
    // (once the run started it changes nothing)
    qw.trim(0)
    expect(a!.terminated).toBe(false)
  })

  // 13 templates: t0–t10 with a page query each, t11 with t0's, t12 without one
  const componentQueries = Object.fromEntries(
    Array.from({ length: 12 }, (_, t) => [`t${t}`, t === 11 ? 0 : t]),
  )

  it("the pilot pages – one of every page query – go to one worker, in batches of the usual size", async () => {
    const inputs: any[] = []
    const qw = createQueryWorkers(2, { directory: "/x", componentQueries } as any, {
      heap,
      adaptive: pool((input) => (inputs.push(input), noDecision())),
    })
    const work = templated(130, 13)
    const pilot = pilotOf(work, componentQueries)
    expect(pilot).toEqual(Array.from({ length: 11 }, (_, i) => `/p${i}/`))
    let resolveJob!: (j: any) => void
    const run = track(qw.run(work, new Promise((r) => (resolveJob = r)), progress))
    const [a, b] = FakeWorker.all
    await flush()
    ready(a!)
    ready(b!)
    // (the first batches are of 10 pages: the first worker's of pilot pages, the other's not)
    expect(paths(a!.last)).toEqual(pilot.slice(0, 10))
    expect(paths(b!.last)).toEqual(Array.from({ length: 10 }, (_, i) => `/p${i + 11}/`))
    vi.advanceTimersByTime(250)
    expect(inputs.at(-1).sampled).toBe(false)
    // (pages not handed out: neither the pilot pages a worker has nor those waiting are lost)
    expect(inputs.at(-1).pending).toBe(110)
    answer(b!)
    expect(paths(b!.last).some((path) => pilot.includes(path))).toBe(false)
    answer(a!)
    expect(paths(a!.last)).toEqual(pilot.slice(10))
    vi.advanceTimersByTime(250)
    expect(inputs.at(-1).sampled).toBe(false)
    answer(a!)
    vi.advanceTimersByTime(250)
    expect(inputs.at(-1).sampled).toBe(true)
    expect(inputs.at(-1).pending).toBe(130 - new Set([...a!.sent, ...b!.sent].flatMap(paths)).size)
    resolveJob({})
    await flush()
    for (let k = 0; k < 200 && !run.settled; k++) {
      for (const w of [a!, b!]) if (w.inflight !== undefined) answer(w)
      await flush()
    }
    expect(run.settled).toBe(true)
    expect(Object.keys(run.value.render.digests)).toHaveLength(130)
    expect(FakeWorker.violations).toEqual([])
  })

  it("the worker with the pilot pages stops: the run measures nothing, and builds every page", async () => {
    const inputs: any[] = []
    const qw = createQueryWorkers(2, { directory: "/x", componentQueries } as any, {
      heap,
      adaptive: pool((input) => (inputs.push(input), noDecision())),
    })
    const run = track(qw.run(templated(130, 13), Promise.resolve({} as any), progress))
    const [a, b] = FakeWorker.all
    await flush()
    ready(a!)
    ready(b!)
    answer(a!) // render job
    answer(b!)
    expect(paths(a!.last)).toHaveLength(10)
    // (out of memory in its first pilot pages: they are built again, the rest by any worker)
    die(a!, true)
    await flush()
    for (let k = 0; k < 400 && !run.settled; k++) {
      for (const w of FakeWorker.all.filter((o) => !o.terminated)) {
        if (!w.isReady) ready(w)
        else if (w.inflight !== undefined) answer(w)
      }
      vi.advanceTimersByTime(250)
      await flush()
    }
    expect(run.settled).toBe(true)
    expect(Object.keys(run.value.render.digests)).toHaveLength(130)
    expect(inputs.length).toBeGreaterThan(3)
    expect(inputs.some((input) => input.sampled)).toBe(false)
    expect(FakeWorker.violations).toEqual([])
  })

  it("without a page query to run, the first answered batch is the measurement", async () => {
    const inputs: any[] = []
    const qw = createQueryWorkers(1, { directory: "/x", componentQueries: {} } as any, {
      heap,
      adaptive: pool((input) => (inputs.push(input), noDecision())),
    })
    const run = track(qw.run(pages(100), new Promise(() => {}), progress))
    const [a] = FakeWorker.all
    await flush()
    vi.advanceTimersByTime(250)
    // (not while the worker starts: it holds nothing yet)
    expect(inputs.at(-1).sampled).toBe(false)
    ready(a!)
    vi.advanceTimersByTime(250)
    expect(inputs.at(-1).sampled).toBe(false)
    answer(a!)
    vi.advanceTimersByTime(250)
    expect(inputs.at(-1).sampled).toBe(true)
    expect(run.settled).toBe(false)
  })

  it("before the bundles exist: a budget the worker's own heap fills keeps no pages from it, a full buffer does", async () => {
    const qw = createQueryWorkers(2, { directory: "/x", componentQueries } as any, {
      heap,
      adaptive: pool(() => noDecision()),
    })
    const work = templated(1300, 13)
    const pilot = pilotOf(work, componentQueries)
    const run = track(qw.run(work, new Promise(() => {}), progress))
    const [a, b] = FakeWorker.all
    await flush()
    /**
     * what a worker tells of its heap (MB): in use, as last collected, and how much of that was
     * not results it keeps for rendering
     */
    const tells = (w: FakeWorker, heapMb: number, liveMb: number, ownMb = liveMb) => {
      const ctl = new Int32Array(w.opts.workerData.control)
      Atomics.store(ctl, WorkerControl.HEAP, heapMb)
      Atomics.store(ctl, WorkerControl.LIVE, liveMb)
      Atomics.store(ctl, WorkerControl.OWN, ownMb)
    }
    // budgets of 1024 MB: a's heap reads 1100 MB (780 MB as last collected) before it ran a
    // query. The pilot pages are its in any case: the other workers wait for their answer.
    expect(Atomics.load(new Int32Array(a!.opts.workerData.control), WorkerControl.BUDGET)).toBe(
      1024,
    )
    tells(a!, 1100, 780)
    tells(b!, 100, 90)
    ready(a!)
    ready(b!)
    expect(paths(a!.last)).toEqual(pilot.slice(0, 10))
    answer(a!)
    expect(paths(a!.last)).toEqual(pilot.slice(10))
    // then other pages, with 800 MB in use: its heap is its own, not buffered results – a
    // quarter of the budget is the buffer's (256 MB on top of the 780 MB)
    tells(a!, 800, 780)
    answer(a!)
    expect(a!.last.items.length).toBeGreaterThan(0)
    expect(paths(a!.last).some((path) => pilot.includes(path))).toBe(false)
    tells(a!, 1030, 780)
    answer(a!)
    expect(a!.last.items.length).toBeGreaterThan(0)
    // 1040 MB: that is more than its heap and the buffer's share – it waits for the bundles.
    // (It is asked to collect its garbage, once: nothing else collects it while it waits.)
    tells(a!, 1040, 780)
    answer(a!)
    expect(a!.last).toMatchObject({ type: "query", items: [], check: true })
    answer(a!)
    expect(a!.inflight).toBeUndefined()
    // (garbage it was: with what is left it gets pages again)
    tells(a!, 800, 790)
    vi.advanceTimersByTime(250)
    expect(a!.last.items.length).toBeGreaterThan(0)
    // a heap far below its budget: by the share of the budget in use, as before (60%)
    tells(b!, 610, 90)
    answer(b!)
    expect(b!.last.items.length).toBeGreaterThan(0)
    tells(b!, 620, 90)
    answer(b!)
    expect(b!.last).toMatchObject({ type: "query", items: [], check: true })
    answer(b!)
    expect(b!.inflight).toBeUndefined()
    expect(run.settled).toBe(false)
    expect(FakeWorker.violations).toEqual([])
  })

  it("a retiring worker with results to render drops its engine once; one that has its engine is kept working", async () => {
    const decisions: any[] = []
    const qw = createQueryWorkers(3, { directory: "/x", componentQueries: {} } as any, {
      heap,
      adaptive: pool(() => decisions.shift() ?? noDecision()),
    })
    let resolveJob!: (j: any) => void
    const run = track(qw.run(pages(300), new Promise((r) => (resolveJob = r)), progress))
    const [a, b, c] = FakeWorker.all
    await flush()
    for (const w of [a!, b!, c!]) ready(w)
    // a and b retire while their batches are in flight
    decisions.push(noDecision({ retire: [0, 1] }))
    vi.advanceTimersByTime(250)
    answer(a!)
    expect(a!.last).toMatchObject({ type: "query", items: [], release: true })
    answer(a!)
    // (nothing more until the bundles exist)
    expect(a!.inflight).toBeUndefined()
    // the last working worker is stopped: b, which still has its engine, builds the pages
    decisions.push(noDecision({ zone: "red", shed: { id: 2, own: false } }))
    vi.advanceTimersByTime(250)
    expect(c!.terminated).toBe(true)
    answer(b!)
    expect(b!.last.type).toBe("query")
    expect(b!.last.items.length).toBeGreaterThan(0)
    expect(a!.inflight).toBeUndefined()
    resolveJob({})
    await flush()
    for (let k = 0; k < 400 && !run.settled; k++) {
      for (const w of [a!, b!]) if (w.inflight !== undefined) answer(w)
      await flush()
    }
    expect(run.settled).toBe(true)
    expect(Object.keys(run.value.render.digests)).toHaveLength(300)
    expect(a!.sent.filter((msg) => msg.release)).toHaveLength(1)
    expect(b!.sent.filter((msg) => msg.release)).toHaveLength(0)
    expect(FakeWorker.violations).toEqual([])
  })

  it("random lifecycles keep every page exactly once", async () => {
    const problems: string[] = []
    const SEEDS = Number(process.env.LIFECYCLE_SEEDS ?? 1500)
    for (let seed = 1; seed <= SEEDS; seed++) {
      FakeWorker.all.length = 0
      FakeWorker.violations.length = 0
      let x = seed * 2654435761
      const r = () => {
        x ^= x << 13
        x >>>= 0
        x ^= x >>> 17
        x ^= x << 5
        x >>>= 0
        return x / 4294967296
      }
      const pick = (xs: any[]): any => xs[Math.floor(r() * xs.length)]
      answerers.clear()
      // (templates with a page query each, some sharing one, some without)
      const templates = 1 + Math.floor(r() * (r() < 0.2 ? 70 : 8))
      const queries: Record<string, number> = {}
      for (let t = 0; t < templates; t++) if (r() < 0.8) queries[`t${t}`] = r() < 0.2 ? 0 : t
      const work = templated(40 + Math.floor(r() * 200), templates, Math.floor(r() * 30))
      const pilot = pilotOf(work, queries)
      let answeredAny = false
      const deferred = new Set<string>()
      if (r() < 0.3)
        for (const it of work) if (!it.resultHash && r() < 0.05) deferred.add(it.page.path)
      let admit = r() < 0.7
      let random = true
      const step = (input: any) => {
        const d: any = noDecision()
        // (measured: one worker answered every pilot page – without one, any query batch)
        if (input.sampled) {
          const by = [...(answerers.get(pilot[0]!) ?? [])]
          const one = by.some((w) => pilot.every((path) => answerers.get(path)?.has(w)))
          if (pilot.length ? !one : !answeredAny)
            problems.push(`seed ${seed}: measured before a worker answered the pilot pages`)
        }
        if (!random) return d
        const ws = input.workers
        const p = r()
        if (p < 0.15) {
          const candidates = ws.filter((w: any) => w.unit !== "finish" && !w.finalAttempt)
          if (candidates.length) d.shed = { id: pick(candidates).id, own: r() < 0.3 }
        } else if (p < 0.35) {
          const order = ws.filter((w: any) => !w.retiring && !w.finalAttempt && w.id !== d.shed?.id)
          if (order.length >= 2) d.retire = [pick(order).id]
        } else if (p < 0.55) {
          if (ws.filter((w: any) => !w.retiring).length < 4 && !ws.some((w: any) => w.starting))
            d.spawn = r() < 0.3 ? 2 : 1
        }
        for (const w of ws)
          if (!w.unit && !w.starting && r() < 0.2 && w.id !== d.shed?.id) d.ping.push(w.id)
        return d
      }
      let resolveJob!: (j: any) => void
      const job = new Promise<any>((resolve) => (resolveJob = resolve))
      let jobResolved = false
      const qw = createQueryWorkers(
        1 + Math.floor(r() * 3),
        { directory: "/x", componentQueries: queries } as any,
        {
          heap,
          adaptive: pool(step, () => admit),
        },
      )
      const run = track(qw.run(work, job, progress))
      const answerOne = (w: FakeWorker) => {
        if (w.last.type === "query" && w.last.items.length) answeredAny = true
        // (dropping the engine: only a retiring worker is told to, with nothing else to do)
        if (w.last.release && w.last.items.length) problems.push(`seed ${seed}: release with pages`)
        answer(w, deferred)
      }
      for (let steps = 0; steps < 4000 && !run.settled; steps++) {
        const alive = FakeWorker.all.filter((w) => !w.terminated)
        const p = r()
        if (p < 0.15) {
          const starting = alive.filter((w) => !w.isReady)
          if (starting.length) ready(pick(starting))
        } else if (p < 0.75) {
          const busy = alive.filter((w) => w.inflight !== undefined)
          if (busy.length) answerOne(pick(busy))
        } else if (p < 0.79) {
          const ws = alive.filter((w) => w.isReady || r() < 0.3)
          if (ws.length) die(pick(ws), true)
        } else if (p < 0.82) {
          // (a crash while saving its caches)
          const finishing = alive.filter(
            (w) => w.inflight !== undefined && w.last.type === "finish",
          )
          if (finishing.length) die(pick(finishing), false)
        } else if (p < 0.95) {
          vi.advanceTimersByTime(250)
        } else if (!jobResolved && r() < 0.3) {
          jobResolved = true
          resolveJob({})
        }
        await flush()
        if (!run.settled && FakeWorker.all.every((w) => w.terminated)) {
          problems.push(`seed ${seed}: no worker left, the run waits for a tick`)
          break
        }
      }
      // the rest: workers answer, no more deaths or decisions
      admit = true
      random = false
      if (!jobResolved) resolveJob({})
      await flush()
      for (let k = 0; k < 5000 && !run.settled; k++) {
        const alive = FakeWorker.all.filter((w) => !w.terminated)
        const starting = alive.find((w) => !w.isReady)
        const busy = alive.find((w) => w.inflight !== undefined)
        if (starting) ready(starting)
        else if (busy) answerOne(busy)
        else vi.advanceTimersByTime(250)
        if (k % 20 === 0) await flush()
      }
      await flush()
      if (!run.settled) {
        problems.push(`seed ${seed}: hangs`)
        continue
      }
      if (FakeWorker.violations.length)
        problems.push(`seed ${seed}: ${[...new Set(FakeWorker.violations)].slice(0, 3).join("; ")}`)
      if (run.error) continue
      const v = run.value
      const seen = new Map<string, string[]>()
      const add = (path: string, how: string) => seen.set(path, [...(seen.get(path) ?? []), how])
      for (const path of Object.keys(v.render.digests)) add(path, "built")
      for (const it of v.unfinished) add(it.page.path, "unfinished")
      for (const it of v.deferred) add(it.page.path, "deferred")
      const records = new Set(v.queries.map((q: any) => q[0]))
      for (const it of work) {
        const how = seen.get(it.page.path)
        if (!how || how.length !== 1)
          problems.push(`seed ${seed}: ${it.page.path} ${JSON.stringify(how)}`)
        else if (how[0] === "built" && !it.resultHash && !records.has(it.page.path))
          problems.push(`seed ${seed}: ${it.page.path} built without its query record`)
        else if (how[0] !== "built" && records.has(it.page.path))
          problems.push(`seed ${seed}: ${it.page.path} ${how[0]}, with a query record`)
      }
      if (vi.getTimerCount() !== 0) problems.push(`seed ${seed}: ${vi.getTimerCount()} timers left`)
    }
    expect(problems.slice(0, 20)).toEqual([])
  })
})
