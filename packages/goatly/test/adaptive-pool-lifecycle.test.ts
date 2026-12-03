import { EventEmitter } from "node:events"
import { performance } from "node:perf_hooks"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * The adaptive pool's worker lifecycle (src/node/build/query-workers.ts) with fake workers: the
 * governor's decisions (retire, stop, start, budgets) come from a script or at random, the workers
 * answer, run out of memory or crash at random. Every page must end up exactly once – built, left
 * to the main thread or deferred –, the run must settle without a tick holding it, and no message
 * may reach a stopped or finished worker. Also: which worker gets pages before the bundles exist,
 * by what it tells of its heap and of the results it keeps, and what the pool tells the governor
 * and the user of the workers.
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
  /**
   * told with every reply: the results it keeps for rendering (bytes, as it estimates them), and
   * the share of its heap in use
   */
  bufferedBytes = 0
  heapRatio = 0.1
  /** told with the answer to a request to collect: how long the collection took (ms) */
  collectMs = 0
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
const { reporter } = await import("../src/node/reporter")

const MB = 1024 * 1024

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
    bufferedBytes: w.bufferedBytes,
    heapRatio: w.heapRatio,
    timings: { query: span(), render: span() },
    queries: [] as any[],
    queryErrors: [],
    render: { rendered: 0, skipped: 0, digests: {} as Record<string, string>, errors: [] },
    deferred: [] as string[],
    sitePagesRead: false,
  }
  if (msg.type === "query") {
    if (msg.check) Object.assign(reply, { collectMs: w.collectMs })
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
/**
 * what a worker tells in its control word (MB): its heap in use, that heap as last collected
 * (`live`) and how much of it was not results kept for rendering then (`own`: all of it, unless
 * given), its engine's memory and what the type the engine loads right now will still take
 */
const tells = (
  w: FakeWorker,
  told: { heap?: number; live?: number; own?: number; engine?: number; ahead?: number },
) => {
  const ctl = new Int32Array(w.opts.workerData.control)
  const { heap, live, own = live, engine, ahead } = told
  if (heap !== undefined) Atomics.store(ctl, WorkerControl.HEAP, heap)
  if (live !== undefined) Atomics.store(ctl, WorkerControl.LIVE, live)
  if (own !== undefined) Atomics.store(ctl, WorkerControl.OWN, own)
  if (engine !== undefined) Atomics.store(ctl, WorkerControl.ENGINE, engine)
  if (ahead !== undefined) Atomics.store(ctl, WorkerControl.AHEAD, ahead)
}
/** the heap budget (MB) the pool wrote into a worker's control word */
const budgetOf = (w: FakeWorker) =>
  Atomics.load(new Int32Array(w.opts.workerData.control), WorkerControl.BUDGET)
/** the pages a worker was sent and has not answered (0: it waits, or was asked something else) */
const pagesInFlight = (w: FakeWorker): number =>
  w.inflight !== undefined && w.last.type === "query" ? w.last.items.length : 0
/** the requests to collect its garbage a worker was sent */
const collects = (w: FakeWorker) => w.sent.filter((msg) => msg.check)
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
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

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

  it("there are at most 50 pilot pages: the first pages of further page queries go out like any other page", async () => {
    const inputs: any[] = []
    // 60 templates with a page query each
    const queries = Object.fromEntries(Array.from({ length: 60 }, (_, t) => [`t${t}`, t]))
    const qw = createQueryWorkers(2, { directory: "/x", componentQueries: queries } as any, {
      heap,
      adaptive: pool((input) => (inputs.push(input), noDecision())),
    })
    const work = templated(180, 60)
    const pilot = pilotOf(work, queries)
    expect(pilot).toEqual(Array.from({ length: 50 }, (_, i) => `/p${i}/`))
    const run = track(qw.run(work, new Promise(() => {}), progress))
    const [a, b] = FakeWorker.all
    await flush()
    ready(a!)
    ready(b!)
    // the first worker's batches – of 10 pages, then of the 40 left (a batch holds up to 50) –
    // are the pilot pages; the other worker starts with the first pages of the ten page queries
    // beyond them
    expect(paths(a!.last)).toEqual(pilot.slice(0, 10))
    expect(paths(b!.last)).toEqual(Array.from({ length: 10 }, (_, i) => `/p${i + 50}/`))
    // (the pilot pages' queries run one at a time: one that reads SitePage nodes next to the
    // first page of every other page query had the worker leave all their pages to a second pass)
    expect(a!.last.serial).toBe(true)
    expect(b!.last.serial).toBeUndefined()
    answer(a!)
    expect(paths(a!.last)).toEqual(pilot.slice(10))
    expect(a!.last.serial).toBe(true)
    vi.advanceTimersByTime(250)
    expect(inputs.at(-1).sampled).toBe(false)
    // (answered: that is the measurement – it does not wait for those ten)
    answer(a!)
    vi.advanceTimersByTime(250)
    expect(inputs.at(-1).sampled).toBe(true)
    expect(run.settled).toBe(false)
    expect(FakeWorker.violations).toEqual([])
  })

  it("the worker with the pilot pages stops: the run measures nothing, and builds every page", async () => {
    const inputs: any[] = []
    const qw = createQueryWorkers(2, { directory: "/x", componentQueries } as any, {
      heap,
      adaptive: pool((input) => (inputs.push(input), noDecision())),
    })
    const work = templated(130, 13)
    const run = track(qw.run(work, Promise.resolve({} as any), progress))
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
    // (the pilot pages that were not handed out yet go to any worker now – still as a batch
    // whose queries run one at a time: it is one page of every page query)
    const serial = FakeWorker.all.flatMap((w) => w.sent).filter((msg) => msg.serial)
    expect(serial.flatMap(paths)).toEqual(pilotOf(work, componentQueries))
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

  it("before the bundles exist: a worker gets the pages that fit into the buffer's quarter of its budget – none once its results fill it, and no request to collect", async () => {
    const qw = createQueryWorkers(1, { directory: "/x", componentQueries: {} } as any, {
      heap,
      adaptive: pool(() => noDecision()),
    })
    const run = track(qw.run(pages(300), new Promise(() => {}), progress))
    const [a] = FakeWorker.all
    await flush()
    // a budget of 1024 MB: 256 MB of it are the buffer's. (The heap is not what keeps pages from
    // this worker: 500 MB in use, 150 MB as last collected – 60% of the budget are 614 MB.)
    expect(budgetOf(a!)).toBe(1024)
    tells(a!, { heap: 500, live: 150 })
    ready(a!)
    expect(pagesInFlight(a!)).toBe(10)
    // 20,000 bytes short of the 256 MB: 20 pages, by the 1000 bytes a page its first reply told
    a!.bufferedBytes = 256 * MB - 20_000
    answer(a!)
    expect(pagesInFlight(a!)).toBe(20)
    // (a byte short of them: a page)
    a!.bufferedBytes = 256 * MB - 1
    answer(a!)
    expect(pagesInFlight(a!)).toBe(1)
    a!.bufferedBytes = 256 * MB
    answer(a!)
    expect(a!.inflight).toBeUndefined()
    // it waits for the bundles, not for its heap – a collection frees no results: none is asked
    // for, also not when the heap reads full as well (900 MB)
    vi.advanceTimersByTime(1000)
    tells(a!, { heap: 900, live: 150 })
    vi.advanceTimersByTime(1000)
    expect(a!.inflight).toBeUndefined()
    expect(collects(a!)).toEqual([])
    expect(run.settled).toBe(false)
    expect(FakeWorker.violations).toEqual([])
  })

  it("before the bundles exist: a worker waits once its heap holds a quarter of its budget on top of its own heap – and 60% of the budget at least", async () => {
    const qw = createQueryWorkers(2, { directory: "/x", componentQueries: {} } as any, {
      heap,
      adaptive: pool(() => noDecision()),
    })
    const run = track(qw.run(pages(1300), new Promise(() => {}), progress))
    const [a, b] = FakeWorker.all
    await flush()
    // budgets of 1024 MB. a's own heap nearly fills its: 780 MB as last collected. With 800 MB
    // in use it gets pages: its heap is its own, not buffered results – a quarter of the budget
    // is the buffer's (256 MB on top of the 780 MB)
    expect(budgetOf(a!)).toBe(1024)
    tells(a!, { heap: 800, live: 780 })
    tells(b!, { heap: 100, live: 90 })
    ready(a!)
    ready(b!)
    expect(pagesInFlight(a!)).toBe(10)
    tells(a!, { heap: 1030, live: 780 })
    answer(a!)
    expect(pagesInFlight(a!)).toBeGreaterThan(0)
    // 1040 MB: that is more than its heap and the buffer's share – it waits for the bundles.
    // (It is asked to collect its garbage, once: nothing else collects it while it waits.)
    tells(a!, { heap: 1040, live: 780 })
    answer(a!)
    expect(a!.last).toMatchObject({ type: "query", items: [], check: true })
    answer(a!)
    expect(a!.inflight).toBeUndefined()
    // (garbage it was, collected later: with what is left it gets pages again)
    tells(a!, { heap: 800, live: 790 })
    vi.advanceTimersByTime(250)
    expect(pagesInFlight(a!)).toBeGreaterThan(0)
    // b's heap is far below its budget: by the share of the budget in use, as before (60%:
    // 614 MB, not the 346 MB a quarter of the budget on top of its 90 MB would be)
    tells(b!, { heap: 610, live: 90 })
    answer(b!)
    expect(pagesInFlight(b!)).toBeGreaterThan(0)
    tells(b!, { heap: 620, live: 90 })
    answer(b!)
    expect(b!.last).toMatchObject({ type: "query", items: [], check: true })
    answer(b!)
    expect(b!.inflight).toBeUndefined()
    expect(run.settled).toBe(false)
    expect(FakeWorker.violations).toEqual([])
  })

  it("before the bundles exist: a worker's own heap is its heap as last collected without the results it held then – results buffered since are not taken off it", async () => {
    const qw = createQueryWorkers(1, { directory: "/x", componentQueries: {} } as any, {
      heap,
      adaptive: pool(() => noDecision()),
    })
    const run = track(qw.run(pages(300), new Promise(() => {}), progress))
    const [a] = FakeWorker.all
    await flush()
    // a budget of 1024 MB; collected before it kept any result: all 780 MB are its own, it
    // waits from 1036 MB on
    tells(a!, { heap: 800, live: 780 })
    ready(a!)
    expect(pagesInFlight(a!)).toBe(10)
    // 200 MB of results since (the buffer's share is 256 MB): they are in the 1000 MB in use,
    // not in the 780 MB – taken off those, it would wait from 836 MB on
    a!.bufferedBytes = 200 * MB
    tells(a!, { heap: 1000, live: 780 })
    answer(a!)
    expect(pagesInFlight(a!)).toBeGreaterThan(0)
    // collected again, with these results: 980 MB, 780 MB of them its own – still from 1036 MB
    // on (not from 1236 MB)
    tells(a!, { heap: 1030, live: 980, own: 780 })
    answer(a!)
    expect(pagesInFlight(a!)).toBeGreaterThan(0)
    tells(a!, { heap: 1040, live: 980, own: 780 })
    answer(a!)
    expect(a!.last).toMatchObject({ type: "query", items: [], check: true })
    expect(run.settled).toBe(false)
    expect(FakeWorker.violations).toEqual([])
  })

  it("before the bundles exist: a heap never collected, or smaller than when it last was, is the worker's own but for its results – it gets pages until its buffer is full", async () => {
    const qw = createQueryWorkers(1, { directory: "/x", componentQueries: {} } as any, {
      heap,
      adaptive: pool(() => noDecision()),
    })
    const run = track(qw.run(pages(300), new Promise(() => {}), progress))
    const [a] = FakeWorker.all
    await flush()
    // nothing tells how much of its 700 MB (of a budget of 1024 MB) is garbage: no page is kept
    // from it for them, nor for 1000 MB with 100 MB of results
    tells(a!, { heap: 700 })
    ready(a!)
    expect(pagesInFlight(a!)).toBe(10)
    a!.bufferedBytes = 100 * MB
    tells(a!, { heap: 1000 })
    answer(a!)
    expect(pagesInFlight(a!)).toBeGreaterThan(0)
    // 900 MB, less than when it was last collected (950 MB): what it told then is not what it
    // holds now. (To show it, 600 MB of the 950 MB were its own here – more results than it has
    // now, which no worker tells: going by that it would wait from 856 MB on.)
    tells(a!, { heap: 900, live: 950, own: 600 })
    answer(a!)
    expect(pagesInFlight(a!)).toBeGreaterThan(0)
    a!.bufferedBytes = 256 * MB
    answer(a!)
    expect(a!.inflight).toBeUndefined()
    expect(collects(a!)).toEqual([])
    expect(run.settled).toBe(false)
    expect(FakeWorker.violations).toEqual([])
  })

  it("before the bundles exist: a worker that waits for its heap is asked to collect its garbage once – again only when it got pages since", async () => {
    // (the pool's clock, so that time passes with the ticks)
    let now = performance.now()
    vi.spyOn(performance, "now").mockImplementation(() => now)
    const passes = (ms: number) => {
      for (let t = 0; t < ms; t += 250) {
        now += 250
        vi.advanceTimersByTime(250)
      }
    }
    const decisions: any[] = []
    const qw = createQueryWorkers(1, { directory: "/x", componentQueries: {} } as any, {
      heap,
      adaptive: pool(() => decisions.shift() ?? noDecision()),
    })
    const run = track(qw.run(pages(300), new Promise(() => {}), progress))
    const [a] = FakeWorker.all
    await flush()
    // 780 MB of its own in a budget of 1024 MB: it waits from 1036 MB on
    tells(a!, { heap: 800, live: 780 })
    ready(a!)
    expect(pagesInFlight(a!)).toBe(10)
    tells(a!, { heap: 1040, live: 780 })
    answer(a!)
    expect(a!.last).toMatchObject({ type: "query", items: [], check: true })
    // it had no garbage (the same 1040 MB with its answer): a second collection would find
    // none either – nothing more is asked of it, however long it waits
    answer(a!)
    expect(a!.inflight).toBeUndefined()
    passes(10_000)
    expect(a!.inflight).toBeUndefined()
    expect(collects(a!)).toHaveLength(1)
    // (nor is the governor's empty batch for an idle worker – its budget, to apply now – such a
    // request: the worker's heap guard decides what to do for that one)
    decisions.push(noDecision({ ping: [0] }))
    passes(250)
    expect(a!.last).toEqual({ type: "query", id: a!.inflight, items: [] })
    answer(a!)
    expect(a!.inflight).toBeUndefined()
    // (V8 collects an idle heap after a while: pages again, at the next tick)
    tells(a!, { heap: 800, live: 790 })
    passes(250)
    expect(pagesInFlight(a!)).toBeGreaterThan(0)
    // full again with their results: asked again – and what that collection leaves (810 MB)
    // has room for pages, with its answer
    tells(a!, { heap: 1050, live: 790 })
    answer(a!)
    expect(a!.last).toMatchObject({ type: "query", items: [], check: true })
    expect(collects(a!)).toHaveLength(2)
    tells(a!, { heap: 810, live: 810 })
    answer(a!)
    expect(pagesInFlight(a!)).toBeGreaterThan(0)
    expect(run.settled).toBe(false)
    expect(FakeWorker.violations).toEqual([])
  })

  it("before the bundles exist: a worker is asked to collect again only once the last collection's time is 5% of the time since – it waits meanwhile", async () => {
    // (whole milliseconds: the sums below are exact)
    let now = Math.round(performance.now())
    vi.spyOn(performance, "now").mockImplementation(() => now)
    const passes = (ms: number) => {
      for (let t = 0; t < ms; t += 250) {
        now += 250
        vi.advanceTimersByTime(250)
      }
    }
    const qw = createQueryWorkers(1, { directory: "/x", componentQueries: {} } as any, {
      heap,
      adaptive: pool(() => noDecision()),
    })
    const run = track(qw.run(pages(300), new Promise(() => {}), progress))
    const [a] = FakeWorker.all
    await flush()
    // 780 MB of its own in a budget of 1024 MB: asked to collect at 1040 MB
    tells(a!, { heap: 800, live: 780 })
    ready(a!)
    tells(a!, { heap: 1040, live: 780 })
    answer(a!)
    expect(collects(a!)).toHaveLength(1)
    // the collection takes 400 ms, as the worker tells – its answer is read a second later (the
    // main thread bundles), which is no time the worker collected – and leaves 800 MB: pages again
    now += 1000
    a!.collectMs = 400
    tells(a!, { heap: 800, live: 800 })
    answer(a!)
    expect(pagesInFlight(a!)).toBeGreaterThan(0)
    // their garbage fills the heap again, and the buffer's share is not full: close to its end
    // every batch does that, and a collection per batch took a worker 6 s for pages whose
    // queries take half a second. The next request waits until those 400 ms are 5% of the time
    // since: 8 s
    tells(a!, { heap: 1070, live: 800 })
    answer(a!)
    expect(a!.inflight).toBeUndefined()
    passes(7750)
    expect(a!.inflight).toBeUndefined()
    expect(collects(a!)).toHaveLength(1)
    passes(250)
    expect(a!.last).toMatchObject({ type: "query", items: [], check: true })
    expect(collects(a!)).toHaveLength(2)
    expect(run.settled).toBe(false)
    expect(FakeWorker.violations).toEqual([])
  })

  it("before the bundles exist: the pilot pages go to their worker whatever its heap holds – a worker that is not theirs waits for its heap meanwhile, and theirs after them", async () => {
    const qw = createQueryWorkers(2, { directory: "/x", componentQueries } as any, {
      heap,
      adaptive: pool(() => noDecision()),
    })
    const work = templated(1300, 13)
    const pilot = pilotOf(work, componentQueries)
    const run = track(qw.run(work, new Promise(() => {}), progress))
    const [a, b] = FakeWorker.all
    await flush()
    // budgets of 1024 MB: both heaps read full before the workers ran a query – a's 1100 MB
    // (780 MB as last collected), b's 700 MB (90 MB). The pilot pages are a's in any case: the
    // workers the start left out wait for their answer.
    tells(a!, { heap: 1100, live: 780 })
    tells(b!, { heap: 700, live: 90 })
    ready(a!)
    ready(b!)
    expect(paths(a!.last)).toEqual(pilot.slice(0, 10))
    // (b is not their worker: no pages for it while the last pilot page waits – it is asked to
    // collect, like any worker that waits for its heap)
    expect(b!.last).toMatchObject({ type: "query", items: [], check: true })
    answer(b!)
    expect(b!.inflight).toBeUndefined()
    answer(a!)
    expect(paths(a!.last)).toEqual(pilot.slice(10))
    // the pilot pages are answered: now a waits for its heap like any worker
    answer(a!)
    expect(a!.last).toMatchObject({ type: "query", items: [], check: true })
    // then other pages, with 800 MB in use: its heap is its own, not buffered results
    tells(a!, { heap: 800, live: 780 })
    answer(a!)
    expect(pagesInFlight(a!)).toBeGreaterThan(0)
    expect(paths(a!.last).some((path) => pilot.includes(path))).toBe(false)
    expect(b!.inflight).toBeUndefined()
    expect(run.settled).toBe(false)
    expect(FakeWorker.violations).toEqual([])
  })

  it("before the bundles exist: the budget a worker's results are measured against is the one the governor gave it last", async () => {
    const decisions: any[] = []
    const qw = createQueryWorkers(1, { directory: "/x", componentQueries: {} } as any, {
      heap,
      adaptive: pool(() => decisions.shift() ?? noDecision()),
    })
    const run = track(qw.run(pages(300), new Promise(() => {}), progress))
    const [a] = FakeWorker.all
    await flush()
    // 128 MB of results: half the buffer's quarter of its 1024 MB. (Its heap keeps no pages from
    // it with either budget: 250 MB in use, 100 MB as last collected.)
    tells(a!, { heap: 250, live: 100 })
    ready(a!)
    a!.bufferedBytes = 128 * MB
    answer(a!)
    expect(pagesInFlight(a!)).toBeGreaterThan(0)
    // the governor halves the budget: of 512 MB they are the whole quarter
    decisions.push(noDecision({ budgets: new Map([[0, 512]]) }))
    vi.advanceTimersByTime(250)
    expect(budgetOf(a!)).toBe(512)
    answer(a!)
    expect(a!.inflight).toBeUndefined()
    expect(collects(a!)).toEqual([])
    expect(run.settled).toBe(false)
    expect(FakeWorker.violations).toEqual([])
  })

  it("once the bundles exist a worker renders what it kept, then gets pages whatever its heap holds", async () => {
    const qw = createQueryWorkers(1, { directory: "/x", componentQueries: {} } as any, {
      heap,
      adaptive: pool(() => noDecision()),
    })
    let resolveJob!: (j: any) => void
    const run = track(qw.run(pages(300), new Promise((r) => (resolveJob = r)), progress))
    const [a] = FakeWorker.all
    await flush()
    // it waits with a full buffer (256 MB of a budget of 1024 MB) and a heap that reads full,
    // too: 900 MB, 150 MB as last collected
    tells(a!, { heap: 500, live: 150 })
    ready(a!)
    a!.bufferedBytes = 256 * MB
    tells(a!, { heap: 900, live: 150 })
    answer(a!)
    expect(a!.inflight).toBeUndefined()
    resolveJob({})
    await flush()
    expect(a!.last.type).toBe("render")
    answer(a!)
    expect(a!.last).toMatchObject({ type: "flush", paths: paths(a!.sent[0]) })
    // (rendered, its results are gone; the heap still reads 900 MB – but a page's results now
    // stay only until the page is rendered: nothing waits for the heap any more)
    a!.bufferedBytes = 0
    answer(a!)
    expect(pagesInFlight(a!)).toBe(50)
    expect(collects(a!)).toEqual([])
    expect(run.settled).toBe(false)
    expect(FakeWorker.violations).toEqual([])
  })

  it("an answered request to collect is no answered query batch: the governor sees a worker that answered none, and the run has measured nothing", async () => {
    const inputs: any[] = []
    const qw = createQueryWorkers(1, { directory: "/x", componentQueries: {} } as any, {
      heap,
      adaptive: pool((input) => (inputs.push(input), noDecision())),
    })
    const run = track(qw.run(pages(300), new Promise(() => {}), progress))
    const [a] = FakeWorker.all
    await flush()
    // its heap reads full before it ran a query (700 MB of a budget of 1024 MB, 120 MB as last
    // collected): the first thing it is sent is the request to collect
    tells(a!, { heap: 700, live: 120 })
    ready(a!)
    expect(a!.last).toMatchObject({ type: "query", items: [], check: true })
    answer(a!)
    vi.advanceTimersByTime(250)
    expect(inputs.at(-1)).toMatchObject({
      sampled: false,
      pending: 300,
      queriedPerSec: 0,
      workers: [{ answered: false }],
    })
    // (garbage it was: the pages it gets then are a batch, and without a page query to run the
    // measurement)
    tells(a!, { heap: 300, live: 120 })
    vi.advanceTimersByTime(250)
    expect(pagesInFlight(a!)).toBe(10)
    answer(a!)
    vi.advanceTimersByTime(250)
    expect(inputs.at(-1)).toMatchObject({ sampled: true, workers: [{ answered: true }] })
    expect(run.settled).toBe(false)
    expect(FakeWorker.violations).toEqual([])
  })

  it("the governor sees what a worker tells of its heap, its engine and its buffered results, and what heap and budget it had when its batch was sent", async () => {
    const inputs: any[] = []
    const qw = createQueryWorkers(1, { directory: "/x", componentQueries: {} } as any, {
      heap,
      adaptive: pool((input) => (inputs.push(input), noDecision())),
    })
    const run = track(qw.run(pages(300), new Promise(() => {}), progress))
    const [a] = FakeWorker.all
    await flush()
    /** the worker as the governor sees it at the next tick */
    const seen = () => {
      vi.advanceTimersByTime(250)
      return inputs.at(-1).workers[0]
    }
    expect(seen()).toMatchObject({ id: 0, starting: true, budgetMb: 1024, capMb: 1024 })
    // its first queries: the engine loads a type – 640 MB so far, about 200 MB to come
    ready(a!)
    tells(a!, { heap: 300, live: 120, engine: 640, ahead: 200 })
    expect(seen()).toMatchObject({
      starting: false,
      heapMb: 300,
      liveMb: 120,
      engineMb: 640,
      aheadMb: 200,
      bufferedMb: 0,
      unit: "query",
    })
    // loaded – and 64 MB of results kept for rendering, as its reply says. Its next batch is sent
    // with 400 MB in use and a budget of 1024 MB (by them the governor tells whether a batch is
    // what filled a heap)
    tells(a!, { heap: 400, engine: 840, ahead: 0 })
    a!.bufferedBytes = 64 * MB
    answer(a!)
    expect(seen()).toMatchObject({
      heapMb: 400,
      liveMb: 120,
      engineMb: 840,
      aheadMb: 0,
      bufferedMb: 64,
      unitHeapMb: 400,
      unitBudgetMb: 1024,
    })
    // a heap smaller than when it was last collected, or never collected: all of it may be live
    tells(a!, { heap: 100 })
    expect(seen()).toMatchObject({ heapMb: 100, liveMb: 100, unitHeapMb: 400 })
    tells(a!, { heap: 300, live: 0 })
    expect(seen()).toMatchObject({ heapMb: 300, liveMb: 300, unitHeapMb: 400 })
    expect(run.settled).toBe(false)
    expect(FakeWorker.violations).toEqual([])
  })

  it("workers started together get the budget of a pool with the workers there will be – without one that retires", async () => {
    const inputs: any[] = []
    const decisions: any[] = []
    const adaptive = pool((input) => (inputs.push(input), decisions.shift() ?? noDecision()))
    // (the governor's share of the free memory: here 1200 MB among the workers it is asked for)
    const initialBudget = vi.fn((_sample: unknown, workers: number) => 1200 / workers)
    adaptive.governor.initialBudget = initialBudget
    const qw = createQueryWorkers(2, { directory: "/x", componentQueries: {} } as any, {
      heap,
      adaptive,
    })
    const run = track(qw.run(pages(600), new Promise(() => {}), progress))
    const [a, b] = FakeWorker.all
    await flush()
    ready(a!)
    ready(b!)
    // a retires – it still has its first batch to answer and to render – then two workers
    // start: with b that is 3 workers, each asked for with that count, the most a worker may
    // get (1024 MB) and that the bundles do not exist
    decisions.push(noDecision({ retire: [0] }), noDecision({ spawn: 2 }))
    vi.advanceTimersByTime(500)
    expect(FakeWorker.all).toHaveLength(4)
    expect(a!.terminated).toBe(false)
    // (what the governor saw when it decided the start: a as a worker that retires)
    expect(inputs.at(-1).workers).toMatchObject([
      { id: 0, retiring: true },
      { id: 1, retiring: false },
    ])
    expect(initialBudget.mock.calls.map(([, ...rest]) => rest)).toEqual([
      [3, 1024, false],
      [3, 1024, false],
    ])
    expect(FakeWorker.all.slice(2).map(budgetOf)).toEqual([400, 400])
    expect(run.settled).toBe(false)
    expect(FakeWorker.violations).toEqual([])
  })

  it("the warning for a stopped worker says what takes the memory: the nodes the workers load right now, else that it is nearly exhausted", async () => {
    const warn = vi.spyOn(reporter, "warn")
    /** the warnings of a run whose first worker is stopped – with its first 10 pages – by `shed` */
    const stopped = async (availMb: number, shed: object) => {
      FakeWorker.all.length = 0
      warn.mockClear()
      const decisions: any[] = []
      const adaptive = pool(() => decisions.shift() ?? noDecision())
      adaptive.sample = () => ({ availMb, ownMb: 500, limitMb: 16000, ageMs: 0 })
      const qw = createQueryWorkers(2, { directory: "/x", componentQueries: {} } as any, {
        heap,
        adaptive,
      })
      track(qw.run(pages(100), new Promise(() => {}), progress))
      const [a, b] = FakeWorker.all
      await flush()
      ready(a!)
      ready(b!)
      decisions.push(noDecision({ zone: "red", shed: { id: 0, own: false, ...shed } }))
      vi.advanceTimersByTime(250)
      expect(a!.terminated).toBe(true)
      await qw.close()
      return warn.mock.calls.map(([text]) => text)
    }
    // (memory is still free then – but not for what the engines are about to take)
    expect(await stopped(1500, { loadingMb: 1200 })).toEqual([
      "The nodes the query workers load right now would leave too little memory free (1.5 GB free, about 1.2 GB still to load): stopped a query worker – its 10 page(s) are built again.",
    ])
    expect(await stopped(300, {})).toEqual([
      "Memory is nearly exhausted (300 MB free): stopped a query worker – its 10 page(s) are built again.",
    ])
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

// (for contrast: what the adaptive pool does not go by, and does not do)
describe("fixed pool", () => {
  it("before the bundles exist: a worker waits once its reply tells 60% of its heap in use, and is not asked to collect", async () => {
    const qw = createQueryWorkers(1, { directory: "/x", componentQueries: {} } as any, { heap })
    const run = track(qw.run(pages(300), new Promise(() => {}), progress))
    const [a] = FakeWorker.all
    await flush()
    ready(a!)
    expect(pagesInFlight(a!)).toBe(10)
    a!.heapRatio = 0.59
    answer(a!)
    expect(pagesInFlight(a!)).toBeGreaterThan(0)
    // (no control word: its heap is what its last reply told, as a share of its limit of
    // 2048 MB – and nothing is asked of a worker that waits for it)
    a!.heapRatio = 0.6
    answer(a!)
    expect(a!.inflight).toBeUndefined()
    expect(collects(a!)).toEqual([])
    expect(run.settled).toBe(false)
    expect(FakeWorker.violations).toEqual([])
  })
})
