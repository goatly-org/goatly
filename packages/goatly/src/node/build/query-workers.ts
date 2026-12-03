import { performance } from "node:perf_hooks"
import { Worker } from "node:worker_threads"
import fs from "node:fs"
import { REPORTER_BRIDGE_ENV, reporter } from "../reporter"
import { createJobV2, isReportedJobError } from "../actions/jobs"
import { createMemorySampler } from "../utils/memory-signals"
import {
  CONTROL_SLOTS,
  createMemoryGovernor,
  WorkerControl,
  type GovernorInput,
  type GovernorSample,
  type MemoryGovernor,
  type WorkerView,
} from "./memory-governor"
import { fileURLToPath } from "node:url"
import path from "node:path"
import {
  availableMemoryMb,
  FORCED_GC_SHARE,
  RUNTIME,
  type QueryWorkerPlan,
  outOfMemoryHint,
  workerBudgetMb,
  workerLimitMb,
  type WorkerHeap,
} from "../utils/memory"
import type {
  FromWorker,
  GuardStats,
  JobReply,
  QueryError,
  QueryRecord,
  QueryWorkerData,
  ToWorker,
  WorkerRenderJob,
  WorkerRenderResult,
  WorkerTimings,
  WorkItem,
  WorkSpan,
} from "./query-worker"

const workerFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "query-worker.js")
const MB = 1024 * 1024
/**
 * Pages per query batch, by attempt: a page whose worker ran out of memory is tried again in a
 * smaller batch (at most 3 times – the last time alone).
 */
const QUERY_BATCH = [50, 10, 1]
const MAX_ATTEMPTS = QUERY_BATCH.length
/** buffered pages rendered per message once the bundles exist */
const FLUSH_CHUNK = 64
/**
 * Share of a worker's heap limit its buffered results may take before the bundles exist (then it
 * gets no more pages until they do), and the share the results of one batch may take.
 */
const BUFFER_SHARE = 0.25
const BATCH_SHARE = 0.1
/** pages in the first batches: result sizes are unknown until a worker replied */
const FIRST_BATCH = 10
/**
 * The pilot pages of the adaptive pool: one page of each of the first PILOT_BATCH page queries,
 * the first pages one worker gets (in batches of the usual size). A worker's engine loads every
 * node of a type with the first query that filters or sorts it – so once it answered them that
 * worker holds about what any worker will: the pool starts the workers the start left out by it
 * (see memory-governor.ts). When that worker stops before, the run measures nothing.
 */
const PILOT_BATCH = 50
/**
 * Before the bundles exist a worker also gets no more pages once this share of its heap is in use
 * (measured – the buffer's size is only estimated; it includes garbage not collected yet). The
 * adaptive pool counts the buffer's share on top of the worker's own heap where that is more, and
 * has the worker collect its garbage before it waits (see heapFull).
 */
const HEAP_PARK_RATIO = 0.6
/** heap assumed for budgets when workers have no limit (on Bun: their budget, see planWorkerHeap) */
const UNLIMITED_HEAP_MB = 2048
const OOM = "ERR_WORKER_OUT_OF_MEMORY"

/** where the time of a run went (times in ms since the epoch) */
export interface QueryWorkersTimings extends WorkerTimings {
  /** all workers started (datastores loaded) */
  ready: number
  /** every page query ran (pages are rendered when the bundles exist) */
  handled: number
  /** the render job (i.e. the bundles) was sent to the workers */
  renderJob: number
}

export interface QueryWorkersRunResult {
  queryErrors: QueryError[]
  /** the queries that ran, with their data dependencies */
  queries: QueryRecord[]
  render: WorkerRenderResult
  /** query and render time of all workers (busy time summed up, spans merged) */
  timings: QueryWorkersTimings
  /** items no worker built because none could be started any more: build them in the main thread */
  unfinished: WorkItem[]
  /**
   * items the workers left because their queries read SitePage nodes the workers' nodes don't have
   * (see `createSitePageDeferrals`): build them once the main thread created the nodes
   */
  deferred: WorkItem[]
  /** SitePage nodes were read in a worker */
  sitePagesRead: boolean
  /** workers that ran out of memory and whose pages were built again */
  recovered: number
  /** how many workers ran (adaptive pool: the count followed the free memory) */
  workers: WorkerStats
}

export interface WorkerStats {
  initial: number
  /** fewest and most at a time */
  min: number
  peak: number
  /** started because memory was free, retired or stopped because it was not */
  added: number
  retired: number
  shed: number
}

/**
 * The adaptive pool: a governor (memory-governor.ts) samples the free memory every tick and adjusts
 * the workers' budgets and their number to it
 */
export interface AdaptivePool {
  governor: MemoryGovernor
  sample(progress: { queried: number }): GovernorSample
  /** the most query workers */
  maxWorkers: number
  /** the most budget (MB) a worker with this heap limit may get */
  capMb(limitMb: number | undefined): number
  /** scales the tick (tests) */
  timeScale?: number
  /** a CSV line per tick (internal: GOATLY_GOVERNOR_TRACE) */
  traceFile?: string
}

export interface QueryWorkers {
  size: number
  /**
   * Stops the workers beyond the first `count` (the newest), before `run`: they hold nothing yet
   * (e.g. fewer fit than were planned)
   */
  trim(count: number): void
  /**
   * Runs the page queries (work stealing in batches) and renders the pages in the same workers.
   * Workers buffer results until `renderJob` resolves (i.e. the bundles are built) – up to a share
   * of their heap, then they wait – afterwards each batch is queried, rendered and written
   * immediately. Items with a `resultHash` (still valid query results) are only rendered – when
   * their HTML is outdated – so they are handed out once the bundles exist (they come after the
   * items whose query has to run).
   *
   * A worker that runs out of memory is replaced (by one with a higher heap limit, unless the user
   * chose one) and the pages it held are built again: those it was building in smaller batches, at
   * most 3 times. The run fails for any other death of a worker.
   */
  run(
    items: WorkItem[],
    renderJob: Promise<WorkerRenderJob>,
    progress: {
      /** page queries that ran (incl. re-runs of missing cached results and of retried pages) */
      onQueried(queries: number): void
      onRendered(n: number): void
    },
  ): Promise<QueryWorkersRunResult>
  close(): Promise<void>
}

/** what a worker was sent and has not answered yet (`items`: indices of the run's items) */
interface Unit {
  kind: "query" | "render" | "flush" | "finish"
  items: number[]
  id: number
  /** pilot pages (see PILOT_BATCH), with the worker that measures by them */
  pilot?: boolean
  /** adaptive pool: the worker's heap and budget (MB) when it was sent */
  heapMb?: number
  budgetMb?: number
  /** a request to collect its garbage (see `Slot.heapAsked`) */
  collect?: boolean
}

interface Slot {
  /** worker id (a replacement takes over the id: plugin caches are per worker id) */
  id: number
  /** 0: started with the first heap limit, 1, 2: a replacement with a higher one */
  rung: number
  limitMb?: number
  /** the heap the worker measures itself against (its budget, else its limit) */
  budgetMb?: number
  /** its control word (adaptive pool): budget written here, heap published by the worker */
  ctl?: Int32Array
  /** started by the adaptive pool during a run (not counted for the start-up time) */
  added?: boolean
  /** adaptive pool: it gets no more pages, renders what it holds, then finishes and stops */
  retiring?: boolean
  /** retiring: it was told to drop its engine (it runs no more queries) */
  released?: boolean
  /** it answered a query batch (adaptive pool: until then it holds no page) */
  answered?: boolean
  worker: Worker
  ready: boolean
  dead: boolean
  /** the render job was sent */
  jobSent: boolean
  finished: boolean
  /** the message in flight (one at a time) */
  unit?: Unit
  /** items the worker queried and keeps for rendering */
  buffered: number[]
  bufferedBytes: number
  /** used heap / heap limit after its last reply */
  heapRatio: number
  /**
   * (adaptive pool) it was asked to collect its garbage since it last got pages: it waits for the
   * bundles with a heap that reads full. When it answered the last such request, and how long
   * the collection took (ms, as the worker measured it – not the time to its answer, which the
   * main thread may read late while it bundles): a further one waits until that is 5% of the
   * time since, the share its heap guard's forced collections get (each on its own)
   */
  heapAsked?: boolean
  collectedAt?: number
  collectMs?: number
  /** the worker's query and render time so far (also counted when it dies later) */
  timings?: WorkerTimings
}

interface RunHooks {
  dispatch(slot: Slot): void
  onMessage(slot: Slot, msg: FromWorker): void
  onDeath(slot: Slot, error: Error, oom: boolean): void
  /** adaptive pool: may a worker that ran out of memory be replaced now */
  admitRespawn?(): boolean
}

const pageList = (paths: string[]) =>
  paths.slice(0, 5).join(", ") + (paths.length > 5 ? ` and ${paths.length - 5} more` : "")
const limitText = (mb: number | undefined) => (mb ? `${mb} MB` : "no limit")

/**
 * The result of a run and of the run that built the items it deferred (`second`, with workers whose
 * nodes include SitePage nodes)
 */
export function mergeRunResults(
  first: QueryWorkersRunResult,
  second: QueryWorkersRunResult,
): QueryWorkersRunResult {
  const span = (a: WorkSpan, b: WorkSpan): WorkSpan => {
    const sum: WorkSpan = { ms: 0, start: Infinity, end: -Infinity }
    addSpan(sum, a)
    addSpan(sum, b)
    return sum
  }
  const guard: GuardStats = { ms: 0, releases: 0 }
  addGuard(guard, first.timings.guard)
  addGuard(guard, second.timings.guard)
  return {
    queryErrors: [...first.queryErrors, ...second.queryErrors],
    queries: [...first.queries, ...second.queries],
    render: {
      rendered: first.render.rendered + second.render.rendered,
      skipped: first.render.skipped + second.render.skipped,
      digests: { ...first.render.digests, ...second.render.digests },
      errors: [...first.render.errors, ...second.render.errors],
    },
    timings: {
      query: span(first.timings.query, second.timings.query),
      render: span(first.timings.render, second.timings.render),
      ...(first.timings.guard || second.timings.guard ? { guard } : {}),
      ready: first.timings.ready,
      handled: Math.max(first.timings.handled, second.timings.handled),
      renderJob: first.timings.renderJob || second.timings.renderJob,
    },
    unfinished: [...first.unfinished, ...second.unfinished],
    deferred: second.deferred,
    sitePagesRead: first.sitePagesRead || second.sitePagesRead,
    recovered: first.recovered + second.recovered,
    workers: {
      initial: first.workers.initial,
      min: Math.min(first.workers.min, second.workers.min),
      peak: Math.max(first.workers.peak, second.workers.peak),
      added: first.workers.added + second.workers.added,
      retired: first.workers.retired + second.workers.retired,
      shed: first.workers.shed + second.workers.shed,
    },
  }
}

/** adds a span to `sum`: busy times add up, the spans are merged */
function addSpan(sum: WorkSpan, span: WorkSpan) {
  sum.ms += span.ms
  sum.start = Math.min(sum.start, span.start)
  sum.end = Math.max(sum.end, span.end)
  if (span.gcMs !== undefined) sum.gcMs = (sum.gcMs ?? 0) + span.gcMs
  if (span.cpuMs !== undefined) sum.cpuMs = (sum.cpuMs ?? 0) + span.cpuMs
}

function addGuard(sum: GuardStats, guard: GuardStats | undefined) {
  if (!guard) return
  sum.ms += guard.ms
  sum.releases += guard.releases
}

const formatMb = (n: number) =>
  n >= 1024 ? `${(n / 1024).toFixed(1)} GB` : `${Math.max(0, Math.round(n))} MB`

/**
 * The adaptive pool of a build (see AdaptivePool): `maxWorkers` is the most query workers, the
 * plan's heap limits stay their hard limits (budgets are kept below them).
 * GOATLY_MEMORY_RESERVE_MB: the memory always left free; internal (tests):
 * GOATLY_GOVERNOR_TIME_SCALE, GOATLY_GOVERNOR_TRACE=<file>, GOATLY_TEST_MEMORY.
 */
export function createAdaptivePool(
  maxWorkers: number,
  plan: QueryWorkerPlan,
  env: NodeJS.ProcessEnv = process.env,
) {
  const sampler = createMemorySampler({ env })
  const reserve = Number(env.GOATLY_MEMORY_RESERVE_MB)
  const timeScale = Number(env.GOATLY_GOVERNOR_TIME_SCALE) || 1
  const governor = createMemoryGovernor({
    runtime: RUNTIME,
    maxWorkers,
    needMb: plan.needMb,
    engineMb: plan.engineMb,
    workerMb: plan.perWorkerMb,
    reserveMb: reserve > 0 ? reserve : undefined,
    timeScale,
  })
  const { heap } = plan
  // (Node: below the hard limit, where V8 would stop the worker; Bun: a budget the user set, else
  // up to 4 GB)
  const capMb = (limitMb: number | undefined) =>
    heap.soft
      ? heap.source === "default"
        ? 4096
        : (heap.limitMb ?? 4096)
      : Math.floor(0.9 * (limitMb ?? 4096))
  const sample = (progress: { queried: number }) => sampler.sample(progress)
  const first = sample({ queried: 0 })
  // (as many as fit by the plan's estimate of a worker, at least one: with little memory a worker
  // that renders as it goes needs less than the main thread, which holds every result until it
  // renders. The others start once they fit by what the first worker's pilot pages measured, or
  // when memory frees up; when even the one has to stop, the main thread builds the rest a render
  // batch at a time)
  const initialCount = Math.max(1, Math.min(maxWorkers, governor.initialCount(first)))
  const pool: AdaptivePool = {
    governor,
    sample,
    maxWorkers,
    capMb,
    timeScale,
    traceFile: env.GOATLY_GOVERNOR_TRACE || undefined,
  }
  return {
    pool,
    initialCount,
    /** the count to start a later run with (the memory free now) */
    countNow: (bundlesReady = true) =>
      Math.max(
        1,
        Math.min(maxWorkers, governor.initialCount(sample({ queried: 0 }), bundlesReady)),
      ),
    startText: `query workers follow the free memory: ${initialCount} of at most ${maxWorkers} to start (${formatMb(first.availMb)} free of ${formatMb(first.limitMb)}, this build uses ${formatMb(first.ownMb)}, a worker may take ${formatMb(plan.perWorkerMb)})${initialCount < maxWorkers ? " – more start once they fit by what the first one needs" : ""}`,
    close: () => sampler.close(),
  }
}

/** Spawns query/render workers (parallel query running). */
export function createQueryWorkers(
  count: number,
  data: Omit<QueryWorkerData, "__goatlyQueryWorker" | "workerId" | "heapBudgetMb">,
  options: {
    heap: WorkerHeap
    minFreeMb?: number
    adaptive?: AdaptivePool
  },
): QueryWorkers {
  const { heap, adaptive } = options
  const top = heap.ladder.length - 1
  reporter.receiveWorkerOutput()
  const slots: Slot[] = []
  const live = () => slots.filter((s) => !s.dead)
  let respawnsLeft = 2 * count + 2
  let hooks: RunHooks | undefined
  /** a death before the run that fails it (not out of memory) */
  let fatal: Error | undefined
  let closed = false
  const clock = () => performance.timeOrigin + performance.now()
  /**
   * the first `count` workers (or their replacements) still starting: when none is left, the
   * workers are ready (workers the adaptive pool adds later don't count)
   */
  const initialStarting = new Set<Slot>()
  let readyAt = 0
  let lastReadyAt = 0
  /** stops the adaptive pool's tick of the current run */
  let stopTick: (() => void) | undefined
  /** a slot of the first ones is ready, or gone without a replacement */
  const settleStarting = (slot: Slot) => {
    if (initialStarting.delete(slot) && !initialStarting.size && !readyAt)
      readyAt = lastReadyAt || clock()
  }

  /**
   * Runs a job a worker created (like Gatsby's worker-messaging): with the main thread's jobs –
   * deduplicated across workers, one concurrency limit – and the build waits for it before it
   * records the queries as done, also when the worker is gone by then (the job keeps running)
   */
  const runJob = (slot: Slot, msg: Extract<FromWorker, { type: "job" }>) => {
    const answer = (reply: JobReply) => {
      if (slot.dead) return
      try {
        slot.worker.postMessage(reply)
      } catch (e) {
        // (e.g. a result that can't be cloned)
        if (reply.type === "job-done") answer(failed(e))
      }
    }
    const failed = (e: unknown): JobReply => ({
      type: "job-failed",
      jobId: msg.jobId,
      message: e instanceof Error ? e.message : String(e),
      stack: e instanceof Error ? e.stack : undefined,
      reported: isReportedJobError(e),
    })
    let run: Promise<unknown>
    // (synchronously: the job is pending before the worker's next message is handled – its reply
    // to the batch that created the job)
    try {
      run = createJobV2(msg.job, msg.plugin)
    } catch (e) {
      run = Promise.reject(e)
    }
    // (the worker surfaces a failure createJobV2 didn't report: see JobReply)
    run.then(
      (result) => answer({ type: "job-done", jobId: msg.jobId, result }),
      (e) => answer(failed(e)),
    )
  }

  /** `startBudgetMb`: its budget in the adaptive pool */
  function spawn(id: number, rung: number, startBudgetMb?: number): Slot {
    const limitMb = workerLimitMb(heap, rung)
    let budgetMb = workerBudgetMb(heap, limitMb)
    let control: SharedArrayBuffer | undefined
    let ctl: Int32Array | undefined
    if (adaptive) {
      control = new SharedArrayBuffer(CONTROL_SLOTS * 4)
      ctl = new Int32Array(control)
      budgetMb = Math.round(
        Math.min(startBudgetMb ?? budgetMb ?? adaptive.capMb(limitMb), adaptive.capMb(limitMb)),
      )
      Atomics.store(ctl, WorkerControl.BUDGET, budgetMb)
    }
    const worker = new Worker(workerFile, {
      workerData: {
        ...data,
        workerId: id,
        // (the heap its guard and buffer measure against: Bun's budget, or on Node a share of the
        // free memory below its limit)
        heapBudgetMb: budgetMb !== limitMb || heap.soft ? budgetMb : undefined,
        control,
        __goatlyQueryWorker: true,
      } satisfies QueryWorkerData,
      env: { ...process.env, ...REPORTER_BRIDGE_ENV, NODE_ENV: "production" },
      // (worker threads get V8's default limit otherwise – see planWorkerHeap; Bun has none)
      ...(limitMb && !heap.soft ? { resourceLimits: { maxOldGenerationSizeMb: limitMb } } : {}),
    })
    const slot: Slot = {
      id,
      rung,
      limitMb,
      budgetMb,
      ctl,
      worker,
      ready: false,
      dead: false,
      jobSent: false,
      finished: false,
      buffered: [],
      bufferedBytes: 0,
      heapRatio: 0,
    }
    worker.on("message", (msg: FromWorker) => {
      // (also a dead worker's: the job runs – its pages run again elsewhere and share it)
      if (msg.type === "job") return runJob(slot, msg)
      if (slot.dead) return
      if (msg.type === "ready") {
        slot.ready = true
        lastReadyAt = clock()
        settleStarting(slot)
        hooks?.dispatch(slot)
      } else if (msg.type === "error")
        die(slot, new Error(`query worker failed to start:\n${msg.error}`))
      else if (msg.type === "failed")
        die(
          slot,
          Object.assign(
            new Error(
              msg.oom ? `query worker: ${msg.error}` : `query worker failed:\n${msg.error}`,
            ),
            msg.oom ? { code: OOM, renderThread: true } : {},
          ),
        )
      else hooks?.onMessage(slot, msg)
    })
    worker.on("error", (e) => die(slot, e instanceof Error ? e : new Error(String(e))))
    // e.g. process.exit() in a plugin (no error event); any exit before "finished" is a failure
    worker.on("exit", (code) => die(slot, new Error(`query worker exited with code ${code}`)))
    slots.push(slot)
    return slot
  }

  /** a replacement for a worker that ran out of memory – with the next heap limit, if any */
  function respawn(dead: Slot): Slot | undefined {
    if (respawnsLeft <= 0) return undefined
    // (adaptive pool: when memory allows – else it adds a worker later, once it does)
    const admitted = hooks?.admitRespawn
      ? hooks.admitRespawn()
      : availableMemoryMb() >= (options.minFreeMb ?? 512)
    if (!admitted) return undefined
    respawnsLeft--
    let rung = Math.min(dead.rung + 1, top)
    // one worker at the highest limit at a time (several could exhaust the machine's memory)
    if (rung === top && top > 0 && live().some((s) => s.rung === top)) rung = top - 1
    const replacement = spawn(dead.id, rung)
    // (it takes the place of one of the first workers that didn't start)
    if (initialStarting.delete(dead)) initialStarting.add(replacement)
    return replacement
  }

  function die(slot: Slot, error: Error) {
    if (slot.dead) return
    slot.dead = true
    if (closed) return
    void slot.worker.terminate()
    const oom = (error as NodeJS.ErrnoException).code === OOM
    if (hooks) {
      hooks.onDeath(slot, error, oom)
      return settleStarting(slot)
    }
    // before the run: the worker had no pages yet
    if (oom) {
      const next = respawn(slot)
      reporter.warn(
        `A query worker ran out of memory while starting (heap limit ${limitText(slot.limitMb)})${
          next ? ` – starting another one with a heap limit of ${limitText(next.limitMb)}` : ""
        }.`,
      )
    } else fatal ??= error
    settleStarting(slot)
  }

  for (let i = 0; i < count; i++) initialStarting.add(spawn(i, 0))

  return {
    get size() {
      return live().filter((s) => !s.retiring).length
    },
    trim(count) {
      if (hooks) return
      for (const s of live().slice(Math.max(1, count))) {
        s.dead = true
        void s.worker.terminate()
        settleStarting(s)
      }
    },
    run(items, renderJob, progress) {
      return new Promise<QueryWorkersRunResult>((resolve, reject) => {
        const span = (): WorkSpan => ({ ms: 0, start: Infinity, end: -Infinity })
        const timings: QueryWorkersTimings = {
          query: span(),
          render: span(),
          guard: { ms: 0, releases: 0 },
          ready: 0,
          handled: 0,
          renderJob: 0,
        }
        const render: WorkerRenderResult = { rendered: 0, skipped: 0, digests: {}, errors: [] }
        // by page path: a page built again replaces the records of its first attempt
        const queries = new Map<string, QueryRecord>()
        const queryErrors = new Map<string, QueryError[]>()
        const attempt = new Uint8Array(items.length)
        /** heap limits of the workers that ran out of memory with an item (for the error) */
        const tried = new Map<number, number[]>()
        /** items whose query ran, and how many of those that need one are left (for the timings) */
        const queried = new Uint8Array(items.length)
        let toQuery = 0
        for (const item of items) if (item.resultHash === undefined) toQuery++
        /** items to build again, by attempt */
        const requeue: number[][] = QUERY_BATCH.map(() => [])
        /** the next item never handed out */
        let next = 0
        /** items not completed (rendered, skipped or failed) */
        let remaining = items.length
        let job: WorkerRenderJob | undefined
        let messageId = 0
        /** estimated heap bytes of an item's results (from the workers' replies) */
        let averageBytes = 4096
        /** query replies that told the size of their results */
        let replies = 0
        let settled = false
        let recovered = 0
        /** items left to the main thread: their queries read SitePage nodes the workers don't have */
        const deferred = new Set<number>()
        let sitePagesRead = false
        /** the pilot pages (see PILOT_BATCH) not handed out yet, and all of them by item */
        const pilotQueue: number[] = []
        const piloted = new Uint8Array(items.length)
        if (adaptive) {
          const seen = new Set<number>()
          for (let i = 0; i < items.length && pilotQueue.length < PILOT_BATCH; i++) {
            const item = items[i]!
            if (item.resultHash !== undefined) continue
            const query = data.componentQueries[item.page.componentPath]
            if (query === undefined || seen.has(query)) continue
            seen.add(query)
            pilotQueue.push(i)
            piloted[i] = 1
          }
        }
        const pilotPages = pilotQueue.length
        /** pilot pages the sequence has not passed yet (it skips them) */
        let pilotAhead = pilotPages
        /**
         * the one worker that takes the pilot pages – what it holds once it answered them all is
         * what a worker needs (several workers would each hold a part of it) – and those it has
         * not answered yet
         */
        let pilotOwner: Slot | undefined
        let pilotLeft = pilotPages
        /**
         * that worker stopped before it answered them all: any worker takes the rest, and this
         * run measures nothing (the estimate stays what a worker needs)
         */
        let pilotLost = false
        /**
         * a worker answered the pilot pages (no page query to run: a query batch) – what the
         * workers hold is what a worker needs
         */
        let sampled = false
        /** the worker with the pilot pages stops, or gets no more pages */
        const pilotStops = (s: Slot) => {
          if (s === pilotOwner && !sampled) pilotLost = true
        }
        /**
         * the last batch `take` returned is of the pilot pages, for their worker – and whether
         * it is of the pilot pages at all (also when their worker stopped and they go out as any
         * page: one page of every page query still)
         */
        let tookPilot = false
        let fromPilotQueue = false

        const heapBytes = (s: Slot) => (s.budgetMb ?? s.limitMb ?? UNLIMITED_HEAP_MB) * MB
        const stats: WorkerStats = {
          initial: live().length,
          min: live().length,
          peak: live().length,
          added: 0,
          retired: 0,
          shed: 0,
        }
        let ticker: ReturnType<typeof setInterval> | undefined
        const done = (unfinished: WorkItem[]) => {
          if (settled) return
          settled = true
          if (ticker) clearInterval(ticker)
          timings.ready = readyAt || lastReadyAt || clock()
          // (workers that died count, too: their time so far came with each reply)
          for (const slot of slots) {
            if (!slot.timings) continue
            for (const key of ["query", "render"] as const) addSpan(timings[key], slot.timings[key])
            addGuard(timings.guard!, slot.timings.guard)
          }
          resolve({
            queryErrors: [...queryErrors.values()].flat(),
            queries: [...queries.values()],
            render,
            timings,
            unfinished,
            recovered,
            deferred: [...deferred].map((i) => items[i]!),
            sitePagesRead,
            workers: stats,
          })
        }
        const fail = (e: Error) => {
          if (settled) return
          settled = true
          if (ticker) clearInterval(ticker)
          reject(e)
        }
        /** pages for the next batch: as many as fit into the batch's (or buffer's) share of the heap */
        const batchSize = (s: Slot, level: number) => {
          if (!replies) return Math.min(FIRST_BATCH, QUERY_BATCH[level]!)
          const room = s.jobSent
            ? heapBytes(s) * BATCH_SHARE
            : heapBytes(s) * BUFFER_SHARE - s.bufferedBytes
          return Math.max(1, Math.min(QUERY_BATCH[level]!, Math.floor(room / averageBytes)))
        }
        /**
         * before the bundles exist only pages whose query has to run: the others only need rendering
         * (with the bundles) – they wait here, not in a worker's buffer
         */
        const allowed = (s: Slot, i: number) => s.jobSent || items[i]!.resultHash === undefined
        const take = (s: Slot): number[] | undefined => {
          tookPilot = false
          fromPilotQueue = false
          if (pilotQueue.length && (pilotLost || !pilotOwner || pilotOwner === s)) {
            if (!pilotLost) {
              pilotOwner = s
              tookPilot = true
            }
            fromPilotQueue = true
            return pilotQueue.splice(0, batchSize(s, 0))
          }
          // pages built again first – by a worker with a higher limit than the one they failed in
          for (let level = requeue.length - 1; level >= 0; level--) {
            const queue = requeue[level]!
            if (!queue.length) continue
            if (s.rung < level && live().some((o) => o.rung >= level)) continue
            const size = batchSize(s, level)
            if (s.jobSent) return queue.splice(0, size)
            const picked: number[] = []
            for (let k = 0; k < queue.length && picked.length < size;)
              if (allowed(s, queue[k]!)) picked.push(queue.splice(k, 1)[0]!)
              else k++
            if (picked.length) return picked
          }
          const size = batchSize(s, 0)
          const batch: number[] = []
          while (batch.length < size && next < items.length) {
            // (a pilot page: handed out on its own)
            if (piloted[next]) {
              next++
              pilotAhead--
            } else if (allowed(s, next)) batch.push(next++)
            else break
          }
          return batch.length ? batch : undefined
        }
        const post = (s: Slot, kind: Unit["kind"], indices: number[], msg: ToWorker) => {
          s.unit = { kind, items: indices, id: msg.id }
          if (s.ctl) {
            s.unit.heapMb = Atomics.load(s.ctl, WorkerControl.HEAP)
            s.unit.budgetMb = s.budgetMb
          }
          s.worker.postMessage(msg)
        }
        const dispatch = (s: Slot) => {
          if (settled || s.dead || !s.ready || s.unit || s.finished) return
          const id = messageId++
          // retiring: no more pages – it renders what it holds (once the bundles exist), then stops
          if (s.retiring) {
            if (!s.buffered.length) return post(s, "finish", [], { type: "finish", id })
            // (it runs no more queries: its engine's memory – most of what it holds – is back
            // now, not when it stops)
            if (!s.released && s.ctl) {
              s.released = true
              return post(s, "query", [], {
                type: "query",
                id,
                items: [],
                release: true,
              })
            }
            if (!job) return
          }
          if (job && !s.jobSent) {
            s.jobSent = true
            return post(s, "render", [], { type: "render", id, job })
          }
          if (s.jobSent && s.buffered.length) {
            const fit = Math.floor((heapBytes(s) * BATCH_SHARE) / averageBytes)
            let size = Math.max(1, Math.min(FLUSH_CHUNK, fit))
            // pages built again in batches no larger than their attempt's (the last time alone)
            let n = 0
            for (const i of s.buffered) {
              const limit = attempt[i] ? Math.min(size, QUERY_BATCH[attempt[i]!]!) : size
              if (n >= limit) break
              size = limit
              n++
            }
            const chunk = s.buffered.splice(0, n)
            const paths = chunk.map((i) => items[i]!.page.path)
            return post(s, "flush", chunk, { type: "flush", id, paths })
          }
          // before the bundles exist a worker buffers its results: only as many as its heap holds
          // (the pilot pages in any case: a few pages, and the workers the start left out wait for
          // their answer)
          if (
            !s.jobSent &&
            !(pilotQueue.length && !pilotLost && (!pilotOwner || pilotOwner === s)) &&
            (s.bufferedBytes >= heapBytes(s) * BUFFER_SHARE || heapFull(s))
          ) {
            // (a worker that waits allocates nothing, so nothing collects its garbage and its
            // heap would read full until the bundles exist: it is asked to collect, and tells
            // what is left – once, until it got pages again: a second collection finds nothing.
            // And not for every batch: close to the end of its buffer's share the garbage of one
            // batch fills the heap again, so a request waits until the last one's time is 5% of
            // the time since – the worker waits meanwhile, the tick asks again)
            if (
              s.ctl &&
              s.bufferedBytes < heapBytes(s) * BUFFER_SHARE &&
              !s.heapAsked &&
              performance.now() - (s.collectedAt ?? -Infinity) >=
                (s.collectMs ?? 0) / FORCED_GC_SHARE
            ) {
              s.heapAsked = true
              post(s, "query", [], { type: "query", id, items: [], check: true })
              s.unit!.collect = true
            }
            return
          }
          const batch = take(s)
          if (batch) {
            s.heapAsked = false
            post(s, "query", batch, {
              type: "query",
              id,
              items: batch.map((i) => items[i]!),
              // (one page of every page query: not next to each other, see ToWorker)
              ...(fromPilotQueue ? { serial: true } : {}),
            })
            if (tookPilot) s.unit!.pilot = true
            return
          }
          // other workers' pages may still come back (when one of them dies)
          if (remaining > 0 || !job) return
          post(s, "finish", [], { type: "finish", id })
        }
        const dispatchAll = () => {
          for (const s of slots) dispatch(s)
        }
        /** (adaptive pool) pages are left: one worker that isn't retiring builds them */
        const keepOneWorking = () => {
          if (live().some((s) => !s.retiring)) return
          // (not one that saves its caches already: it stops when that's done)
          const workers = live().filter((s) => s.unit?.kind !== "finish" && !s.finished)
          if (!workers.length) return
          // (one that still has its engine, if any: the others would load their nodes again)
          const loaded = workers.filter((s) => !s.released)
          const keep = (loaded.length ? loaded : workers).reduce((a, b) =>
            (a.ctl ? Atomics.load(a.ctl, WorkerControl.HEAP) : 0) <=
            (b.ctl ? Atomics.load(b.ctl, WorkerControl.HEAP) : 0)
              ? a
              : b,
          )
          keep.retiring = false
          keep.released = false
        }
        /**
         * (before the bundles exist) its heap has no room for more results: HEAP_PARK_RATIO of its
         * budget is in use (a fixed pool: by its last reply). The adaptive pool's budgets may be
         * little more than what a worker's heap holds anyway (when memory is short, it starts as
         * many workers as just fit): that alone must not keep the worker waiting for the bundles –
         * then once the buffer's share is in use on top of its heap without the results: as it
         * was last collected (OWN: without the results it held then), else as it is now.
         */
        const heapFull = (s: Slot) => {
          if (!s.ctl) return s.heapRatio >= HEAP_PARK_RATIO
          const heap = Atomics.load(s.ctl, WorkerControl.HEAP) * MB
          const live = Atomics.load(s.ctl, WorkerControl.LIVE) * MB
          const own =
            live && live < heap
              ? Atomics.load(s.ctl, WorkerControl.OWN) * MB
              : Math.max(0, heap - s.bufferedBytes)
          const budget = heapBytes(s)
          return heap >= Math.max(HEAP_PARK_RATIO * budget, own + BUFFER_SHARE * budget)
        }
        const complete = (indices: number[], r: WorkerRenderResult) => {
          remaining -= indices.length
          render.rendered += r.rendered
          render.skipped += r.skipped
          Object.assign(render.digests, r.digests)
          render.errors.push(...r.errors)
          progress.onRendered(r.rendered + r.skipped)
        }
        const maybeDone = () => {
          if (remaining !== 0) return
          // replacements still starting are not needed any more
          for (const s of live()) {
            if (s.ready) continue
            s.dead = true
            void s.worker.terminate()
          }
          if (live().every((s) => s.finished)) done([])
        }
        const forget = (indices: number[]) => {
          for (const i of indices) {
            queries.delete(items[i]!.page.path)
            queryErrors.delete(items[i]!.page.path)
            if (queried[i] && items[i]!.resultHash === undefined) toQuery++
            queried[i] = 0
          }
        }
        /** items no worker built (no worker is left) */
        const leftovers = () => {
          const rest = requeue.flatMap((queue) => queue.splice(0))
          rest.push(...pilotQueue.splice(0))
          for (; next < items.length; next++) if (!piloted[next]) rest.push(next)
          pilotAhead = 0
          forget(rest)
          return rest.map((i) => items[i]!)
        }

        /**
         * Builds the pages a stopped worker held again: those it was building are suspects
         * (`counted`: the try counts – tried again in smaller batches, a page failing alone on its
         * last try fails the build), the buffered ones are not. Returns that failure, if any.
         */
        const requeueHeld = (s: Slot, suspects: number[], counted: boolean, ranOut = true) => {
          const others = s.buffered
          s.buffered = []
          forget(others)
          forget(suspects)
          for (const i of others) requeue[attempt[i]!]!.push(i)
          for (const i of suspects) {
            if (!counted) {
              requeue[attempt[i]!]!.push(i)
              continue
            }
            const limits = tried.get(i) ?? []
            // (a heap limit it ran out of: not when it was stopped below it)
            if (s.limitMb && ranOut) limits.push(s.limitMb)
            tried.set(i, limits)
            if (++attempt[i]! >= MAX_ATTEMPTS) {
              // (only a page that ran out of memory alone fails: batch mates are tried alone)
              if (suspects.length > 1) attempt[i] = MAX_ATTEMPTS - 1
              else {
                const list = [...new Set(limits)].join(", ")
                return new Error(
                  `The page "${items[i]!.page.path}" ran out of memory in a query worker${
                    list ? ` (heap limits tried: ${list} MB)` : ""
                  }. ${outOfMemoryHint(heap, Math.max(0, ...limits))}`,
                )
              }
            }
            requeue[attempt[i]!]!.push(i)
          }
          return undefined
        }

        // ---- adaptive pool: the governor's tick ------------------------------------------------
        /** pages queried so far, and (time, count) of the last 10 s for the rate */
        let queriedTotal = 0
        const queriedHistory: Array<[number, number]> = []
        const queriedPerSec = (now: number) => {
          while (queriedHistory.length > 1 && queriedHistory[0]![0] < now - 10_000)
            queriedHistory.shift()
          const first = queriedHistory[0]
          return first && now > first[0] ? ((queriedTotal - first[1]) * 1000) / (now - first[0]) : 0
        }
        // (the pilot pages are handed out ahead of the sequence, which still counts them)
        const pending = () =>
          items.length -
          next -
          pilotAhead +
          pilotQueue.length +
          requeue.reduce((n, q) => n + q.length, 0)
        const view = (s: Slot): WorkerView => {
          const heapMb = s.ctl ? Atomics.load(s.ctl, WorkerControl.HEAP) : 0
          // (its engine's memory: the nodes its queries read – counted with what the worker
          // holds, but no heap budget frees it)
          const engineMb = s.ctl ? Atomics.load(s.ctl, WorkerControl.ENGINE) : 0
          // (its heap after its old generation was last collected, by V8 or by its heap guard)
          const checkedMb = s.ctl ? Atomics.load(s.ctl, WorkerControl.LIVE) : 0
          const unit = s.unit
          return {
            id: s.id,
            starting: !s.ready,
            retiring: !!s.retiring,
            heapMb,
            engineMb,
            aheadMb: s.ctl ? Atomics.load(s.ctl, WorkerControl.AHEAD) : 0,
            liveMb: checkedMb && checkedMb < heapMb ? checkedMb : heapMb,
            answered: !!s.answered,
            bufferedMb: s.bufferedBytes / MB,
            budgetMb: s.budgetMb ?? adaptive!.capMb(s.limitMb),
            capMb: adaptive!.capMb(s.limitMb),
            unit: unit?.kind,
            unitHeapMb: unit?.heapMb,
            unitBudgetMb: unit?.budgetMb,
            finished: s.finished,
            finalAttempt:
              (unit?.kind === "query" || unit?.kind === "flush") &&
              unit.items.length === 1 &&
              attempt[unit.items[0]!]! >= MAX_ATTEMPTS - 1,
          }
        }
        const governorInput = (now: number, sample: GovernorSample): GovernorInput => ({
          t: now,
          sample,
          bundlesReady: !!job,
          pending: pending(),
          queriedPerSec: queriedPerSec(now),
          sampled,
          workers: live().map(view),
        })
        const setBudget = (s: Slot, mb: number) => {
          s.budgetMb = mb
          if (s.ctl) Atomics.store(s.ctl, WorkerControl.BUDGET, mb)
        }
        let lastShedWarning = -Infinity
        const mb = formatMb
        const shed = (s: Slot, own: boolean, sample: GovernorSample, loadingMb = 0) => {
          const unit = s.unit
          pilotStops(s)
          s.unit = undefined
          s.dead = true
          void s.worker.terminate()
          const suspects =
            unit && (unit.kind === "query" || unit.kind === "flush") ? unit.items : []
          const held = s.buffered.length + suspects.length
          const failure = requeueHeld(s, suspects, own, false)
          stats.shed++
          settleStarting(s)
          // (stopped for what the engines are about to take: memory is still free then)
          const why = loadingMb
            ? `The nodes the query workers load right now would leave too little memory free (${mb(sample.availMb)} free, about ${mb(loadingMb)} still to load)`
            : `Memory is nearly exhausted (${mb(sample.availMb)} free)`
          const message = `${why}: stopped a query worker${held ? ` – its ${held} page(s) are built again` : ""}.`
          const now = performance.now()
          if (now - lastShedWarning >= 30_000) {
            lastShedWarning = now
            reporter.warn(message)
          } else reporter.verbose(message)
          return failure
        }
        const tick = () => {
          if (settled || !adaptive) return
          const now = performance.now()
          const sample = adaptive.sample({ queried: queriedTotal })
          const input = governorInput(now, sample)
          const before = input.workers.filter((w) => !w.retiring).length
          const d = adaptive.governor.step(input)
          const byId = new Map(live().map((s) => [s.id, s]))
          for (const [id, budget] of d.budgets) {
            const s = byId.get(id)
            if (s) setBudget(s, budget)
          }
          if (d.shed) {
            const victim = byId.get(d.shed.id)
            if (victim) {
              const failure = shed(victim, d.shed.own, sample, d.shed.loadingMb)
              if (failure) return fail(failure)
            }
          }
          for (const id of d.retire) {
            const s = byId.get(id)
            if (!s || s.dead) continue
            s.retiring = true
            pilotStops(s)
            // (still starting: it holds nothing)
            if (!s.ready) {
              s.dead = true
              void s.worker.terminate()
              stats.retired++
              settleStarting(s)
            }
          }
          for (const id of d.ping) {
            const s = byId.get(id)
            if (s && !s.dead && s.ready && !s.unit && !s.finished)
              post(s, "query", [], { type: "query", id: messageId++, items: [] })
          }
          // (their budgets: a share of what is free among the workers there will be)
          const workersThen = live().filter((o) => !o.retiring).length + d.spawn
          for (let k = 0; k < d.spawn; k++) {
            // (the rung of the pages that wait for a retry, one worker at the highest at a time)
            let rung = 0
            for (let level = requeue.length - 1; level > 0; level--)
              if (requeue[level]!.length) {
                rung = Math.min(level, top)
                break
              }
            if (rung === top && top > 0 && live().some((o) => o.rung === top)) rung = top - 1
            const used = new Set(live().map((o) => o.id))
            let id = 0
            while (used.has(id)) id++
            const added = spawn(
              id,
              rung,
              adaptive.governor.initialBudget(
                sample,
                workersThen,
                adaptive.capMb(workerLimitMb(heap, rung)),
                !!job,
              ),
            )
            added.added = true
            stats.added++
          }
          const after = live().filter((o) => !o.retiring).length
          stats.min = Math.min(stats.min, after)
          stats.peak = Math.max(stats.peak, after)
          const state = adaptive.governor.state
          if (after !== before && state) {
            const budgets = live()
              .filter((o) => !o.retiring)
              .map((o) => o.budgetMb ?? 0)
            reporter.verbose(
              `query workers: ${before} → ${after} (${mb(sample.availMb)} free, leaving ${mb(state.freeTargetMb)}, ${d.note}${
                budgets.length ? `; budgets ${mb(Math.min(...budgets))}` : ""
              })`,
            )
          }
          if (adaptive.traceFile && state) {
            const row = [
              Math.round(now),
              Math.round(sample.availMb),
              Math.round(sample.ownMb),
              Math.round(state.capacityMb),
              Math.round(sample.limitMb),
              Math.round(state.fallRate),
              Math.round(state.reserveMb),
              Math.round(state.poolMb),
              Math.round(state.needMb),
              after,
              d.zone,
              queriedTotal,
              live()
                .map((o) => {
                  const w = view(o)
                  // (id:budget:heap+engine, >what its engine's load will still take, r: retiring)
                  return `${o.id}:${o.budgetMb}:${w.heapMb}+${w.engineMb ?? 0}${w.aheadMb ? `>${w.aheadMb}` : ""}${o.retiring ? "r" : ""}`
                })
                .join(" "),
              Math.round(state.freeTargetMb),
              d.note,
            ]
            try {
              fs.appendFileSync(adaptive.traceFile, `${row.join(",")}\n`)
            } catch {}
          }
          // (every page is built: a stop may have left only finished workers)
          if (remaining === 0) {
            maybeDone()
            return dispatchAll()
          }
          keepOneWorking()
          if (!live().length) return done(leftovers())
          dispatchAll()
        }

        hooks = {
          dispatch,
          admitRespawn: adaptive
            ? () =>
                adaptive.governor.admitRespawn(
                  governorInput(performance.now(), adaptive.sample({ queried: queriedTotal })),
                )
            : undefined,
          onMessage(s, msg) {
            // (only replies to the message in flight: plugins may use the port, too)
            if ((msg.type !== "batch" && msg.type !== "finished") || msg.id !== s.unit?.id) return
            const unit = s.unit
            // a "finish" that failed reports the error, then "finished"
            if (unit.kind === "finish" && msg.type === "batch") {
              render.errors.push(...msg.render.errors)
              return
            }
            s.unit = undefined
            s.timings = msg.timings
            if (msg.type === "finished") {
              s.finished = true
              if (s.retiring && remaining > 0) {
                // (its caches are saved: it stops, the others build the rest)
                s.dead = true
                void s.worker.terminate()
                stats.retired++
                keepOneWorking()
                if (!live().length) return done(leftovers())
                return dispatchAll()
              }
              return maybeDone()
            }
            if (msg.sitePagesRead) sitePagesRead = true
            // (completed here: built once the main thread created the SitePage nodes)
            let deferredHere: number[] = []
            if (msg.deferred.length) {
              const paths = new Set(msg.deferred)
              deferredHere = unit.items.filter((i) => paths.has(items[i]!.page.path))
            }
            for (const i of deferredHere) {
              deferred.add(i)
              queries.delete(items[i]!.page.path)
              queryErrors.delete(items[i]!.page.path)
            }
            for (const q of msg.queries) queries.set(q[0], q)
            if (msg.queries.length) {
              progress.onQueried(msg.queries.length)
              queriedTotal += msg.queries.length
              queriedHistory.push([performance.now(), queriedTotal])
            }
            for (const e of msg.queryErrors) {
              const list = queryErrors.get(e.pagePath)
              if (list) list.push(e)
              else queryErrors.set(e.pagePath, [e])
            }
            s.bufferedBytes = msg.bufferedBytes
            s.heapRatio = msg.heapRatio
            if (unit.collect) {
              s.collectedAt = performance.now()
              s.collectMs = msg.collectMs ?? 0
            }
            if (unit.kind === "query") {
              if (unit.items.length) {
                s.answered = true
                if (!pilotPages) sampled = true
                else if (unit.pilot && !pilotLost && (pilotLeft -= unit.items.length) <= 0)
                  sampled = true
              }
              for (const i of unit.items) {
                if (queried[i]) continue
                queried[i] = 1
                if (items[i]!.resultHash === undefined && --toQuery === 0) timings.handled = clock()
              }
              if (unit.items.length && msg.bytes) {
                const perItem = msg.bytes / unit.items.length
                averageBytes = replies++ ? 0.7 * averageBytes + 0.3 * perItem : perItem
              }
              if (msg.buffered) {
                s.buffered.push(...unit.items.filter((i) => !deferred.has(i)))
                remaining -= deferredHere.length
              } else complete(unit.items, msg.render)
            } else if (unit.kind === "flush") complete(unit.items, msg.render)
            // the renderer could not be set up (its pages fail to render: the build fails)
            else render.errors.push(...msg.render.errors)
            if (remaining === 0) dispatchAll()
            else dispatch(s)
          },
          onDeath(s, error, oom) {
            const unit = s.unit
            pilotStops(s)
            s.unit = undefined
            if (settled) return
            // every page is built: only plugin cache writes of this worker are lost
            if (s.ready && (unit?.kind === "finish" || remaining === 0)) {
              reporter.warn(
                `A query worker ${oom ? "ran out of memory" : "stopped"} while saving its caches: some plugin cache entries of this build are not saved.`,
              )
              if (remaining === 0) {
                maybeDone()
                return dispatchAll()
              }
              // (a retiring worker: the others – or the main thread – build the rest)
              keepOneWorking()
              if (!live().length) return done(leftovers())
              return dispatchAll()
            }
            const suspects =
              unit && (unit.kind === "query" || unit.kind === "flush") ? unit.items : []
            if (!oom) {
              const paths = suspects.map((i) => items[i]!.page.path)
              if (paths.length) error.message += ` (while building ${pageList(paths)})`
              return fail(error)
            }
            const others = s.buffered.length
            const failure = requeueHeld(s, suspects, true)
            if (failure) return fail(failure)
            recovered++
            const replacement = respawn(s)
            const lost = others + suspects.length
            const where = !s.ready
              ? " while starting"
              : suspects.length
                ? ` while building ${pageList(suspects.map((i) => items[i]!.page.path))}`
                : unit?.kind === "render"
                  ? " while loading the renderer"
                  : ""
            const inMainThread = !replacement && !live().length ? " in the main thread" : ""
            // (its render thread has what the worker's heap left of that limit)
            const who = (error as { renderThread?: boolean }).renderThread
              ? "The render thread of a query worker"
              : "A query worker"
            reporter.warn(
              `${who} ran out of memory (heap limit ${limitText(s.limitMb)})${where}.` +
                (lost ? ` ${lost} page(s) will be built again${inMainThread}.` : "") +
                (replacement
                  ? ` Starting a new worker with a heap limit of ${limitText(replacement.limitMb)}.`
                  : ""),
            )
            keepOneWorking()
            if (!live().length) return done(leftovers())
            dispatchAll()
          },
        }

        if (fatal) return fail(fatal)
        if (adaptive) {
          queriedHistory.push([performance.now(), 0])
          // (not unref'd: the tick may be what settles the run – done and fail clear it)
          ticker = setInterval(tick, Math.max(10, 250 * (adaptive.timeScale ?? 1)))
          stopTick = () => clearInterval(ticker)
        }
        renderJob.then((j) => {
          job = j
          timings.renderJob = clock()
          dispatchAll()
        }, fail)
        if (!live().length) return done(leftovers())
        dispatchAll()
      })
    },
    async close() {
      closed = true
      stopTick?.()
      hooks = undefined
      await Promise.all(slots.map((s) => s.worker.terminate()))
    },
  }
}
