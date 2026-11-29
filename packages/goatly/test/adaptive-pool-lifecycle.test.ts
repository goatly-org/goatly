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

const span = () => ({ ms: 0, start: Infinity, end: -Infinity })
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
  spawn: false,
  note: "",
  ...more,
})
const heap = { limitMb: 2048, ladder: [2048, 4096], source: "default" as const }
const pages = (n: number, cached = 0) =>
  Array.from({ length: n }, (_, i) => ({
    page: { path: `/p${i}/`, componentPath: "c", context: {} } as any,
    ...(i >= n - cached ? { resultHash: "r" } : {}),
  }))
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
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
})
afterEach(() => vi.useRealTimers())

describe("adaptive pool lifecycle", () => {
  it("a retiring worker that dies while saving its caches: the main thread builds the rest at once", async () => {
    const decisions: any[] = []
    const qw = createQueryWorkers(2, { directory: "/x" } as any, {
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
    const qw = createQueryWorkers(2, { directory: "/x" } as any, {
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
    const qw = createQueryWorkers(3, { directory: "/x" } as any, {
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
      const work = pages(40 + Math.floor(r() * 200), Math.floor(r() * 30))
      const deferred = new Set<string>()
      if (r() < 0.3)
        for (const it of work) if (!it.resultHash && r() < 0.05) deferred.add(it.page.path)
      let admit = r() < 0.7
      let random = true
      const step = (input: any) => {
        const d: any = noDecision()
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
            d.spawn = true
        }
        for (const w of ws)
          if (!w.unit && !w.starting && r() < 0.2 && w.id !== d.shed?.id) d.ping.push(w.id)
        return d
      }
      let resolveJob!: (j: any) => void
      const job = new Promise<any>((resolve) => (resolveJob = resolve))
      let jobResolved = false
      const qw = createQueryWorkers(1 + Math.floor(r() * 3), { directory: "/x" } as any, {
        heap,
        adaptive: pool(step, () => admit),
      })
      const run = track(qw.run(work, job, progress))
      for (let steps = 0; steps < 4000 && !run.settled; steps++) {
        const alive = FakeWorker.all.filter((w) => !w.terminated)
        const p = r()
        if (p < 0.15) {
          const starting = alive.filter((w) => !w.isReady)
          if (starting.length) ready(pick(starting))
        } else if (p < 0.75) {
          const busy = alive.filter((w) => w.inflight !== undefined)
          if (busy.length) answer(pick(busy), deferred)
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
        else if (busy) answer(busy, deferred)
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
