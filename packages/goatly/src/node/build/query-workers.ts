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
  RUNTIME,
  type QueryWorkerPlan,
  outOfMemoryHint,
  WASM_QUERY_WORKER_MB,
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
  QueueMessage,
  ToWorker,
  WorkerRenderJob,
  WorkerRenderResult,
  WorkerTimings,
  WorkItem,
  WorkSpan,
} from "./query-worker"

import type { WasmWorkerOptions } from "../wasm-data/host"
import {
  addDispatchStats,
  emptyDispatchStats,
  startSharedRun,
  type SchedHost,
  type SchedRun,
  type SchedWorkerData,
} from "./shared-queue"
import { SEAT } from "./sched-record"
import { heapUsedMb, threadCpuMs, watchGarbageCollections } from "../utils/memory"

/**
 * The WASM data side's part in the worker lifecycle (see wasm-data/host.ts): each worker's
 * options (undefined: it runs its queries in JS); `stop` before a worker is terminated (a promise
 * while the worker is in a call into the shared memory, until it returns: a thread terminated
 * there could hold the allocator's lock, which would hang every other thread); `exited` once it
 * is gone.
 */
export interface WasmWorkers {
  options(): WasmWorkerOptions | undefined
  stop(options: WasmWorkerOptions): Promise<void> | undefined
  exited(options: WasmWorkerOptions): void
}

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
 * Before the bundles exist a worker also gets no more pages once this share of its heap is in use
 * (measured – the buffer's size is only estimated; it includes garbage not collected yet)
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
   * (e.g. the page queries that were to run in WASM run in JS after all, where fewer fit)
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
  /** adaptive pool: the worker's heap and budget (MB) when it was sent */
  heapMb?: number
  budgetMb?: number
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
  /** the worker's query and render time so far (also counted when it dies later) */
  timings?: WorkerTimings
  /** its options of the WASM data side */
  wasm?: WasmWorkerOptions
  /** the shared work queue (an experiment, see shared-queue.ts): its stack there */
  sched?: SchedWorkerData
  /** its seat at the current run's queue, once it was told (`record`: its record there) */
  seat?: number
  record?: Int32Array
  /** it reported that it has nothing to take, and how many pages it keeps for rendering */
  idle?: boolean
  holding?: number
  /** what waiting for its batches cost it (GOATLY_DISPATCH_STATS) */
  dispatch?: import("./shared-queue").DispatchStats
}

interface RunHooks {
  dispatch(slot: Slot): void
  onMessage(slot: Slot, msg: FromWorker): void
  onDeath(slot: Slot, error: Error, oom: boolean): void
  /** adaptive pool: may a worker that ran out of memory be replaced now */
  admitRespawn?(): boolean
  /** the worker's thread is gone */
  onExit?(slot: Slot): void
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
    needMb: plan.perWorkerMb,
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
  // (at least one: with little memory a worker that renders as it goes, on a small budget, needs
  // less than the main thread, which holds every result until it renders – and more workers can
  // start once memory frees up; when even that one has to stop, the main thread builds the rest a
  // render batch at a time)
  const initialCount = Math.max(1, Math.min(maxWorkers, governor.initialCount(first)))
  const pool: AdaptivePool = {
    governor,
    sample,
    maxWorkers,
    capMb,
    timeScale,
    traceFile: env.GOATLY_GOVERNOR_TRACE || undefined,
  }
  let inWasm = false
  return {
    pool,
    initialCount,
    /** the count to start a later run with (the memory free now) */
    countNow: (bundlesReady = true) =>
      Math.max(
        1,
        Math.min(maxWorkers, governor.initialCount(sample({ queried: 0 }), bundlesReady)),
      ),
    /**
     * the next run's page queries run in WASM (or not): what a worker needs to start with, and
     * whether it follows the workers' reports (see memory-governor.ts); true when it changed
     */
    queriesInWasm(wasm: boolean) {
      if (wasm === inWasm) return false
      inWasm = wasm
      governor.setNeed(wasm ? WASM_QUERY_WORKER_MB : plan.perWorkerMb, wasm)
      return true
    },
    startText: `query workers follow the free memory: ${initialCount} of at most ${maxWorkers} to start (${formatMb(first.availMb)} free of ${formatMb(first.limitMb)}, this build uses ${formatMb(first.ownMb)})${initialCount < maxWorkers ? " – more start when memory frees up" : ""}`,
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
    /** the WASM data side of the page queries: see WasmWorkers */
    wasm?: WasmWorkers
    /** the shared work queue (an experiment, see shared-queue.ts): workers take their pages there */
    sharedQueue?: SchedHost
    /** measure what handing out the pages costs (GOATLY_DISPATCH_STATS) */
    dispatchStats?: boolean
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
  /** the shared work queue: the queues of the runs so far (freed with the workers) */
  const sharedRuns: SchedRun[] = []
  /** a slot of the first ones is ready, or gone without a replacement */
  const settleStarting = (slot: Slot) => {
    if (initialStarting.delete(slot) && !initialStarting.size && !readyAt)
      readyAt = lastReadyAt || clock()
  }

  /** terminates a worker (with the WASM data side: once it is out of a call into it) */
  const stop = async (s: Slot) => {
    const out = s.wasm && options.wasm!.stop(s.wasm)
    if (out) await out
    return s.worker.terminate()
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
    const wasm = options.wasm?.options()
    const sched = options.sharedQueue?.workerData()
    const worker = new Worker(workerFile, {
      workerData: {
        ...data,
        workerId: id,
        // (the heap its guard and buffer measure against: Bun's budget, or on Node a share of the
        // free memory below its limit)
        heapBudgetMb: budgetMb !== limitMb || heap.soft ? budgetMb : undefined,
        control,
        wasmData: wasm,
        sharedQueue: sched,
        dispatchStats: options.dispatchStats,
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
      wasm,
      sched,
    }
    // (before die(): a replacement must not get the shared memory a worker left in a call)
    if (wasm) worker.on("exit", () => options.wasm!.exited(wasm))
    // (the queue: what the thread still held is built again, its stack is freed)
    if (sched)
      worker.on("exit", () => {
        hooks?.onExit?.(slot)
        options.sharedQueue!.releaseWorker(sched)
      })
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
    void stop(slot)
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
        void stop(s)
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

        // ---- the shared work queue (an experiment, see shared-queue.ts) ------------------------
        // the workers take their pages themselves: `next` and `requeue` stay unused, the queue
        // tells who holds what
        let shared: SchedRun | undefined
        if (options.sharedQueue) {
          try {
            shared = startSharedRun(options.sharedQueue, items)
            sharedRuns.push(shared)
            // (until the bundles exist: only the pages whose query has to run – they come first)
            const cached = items.findIndex((item) => item.resultHash !== undefined)
            if (cached >= 0) shared.setBarrier(cached)
          } catch (e) {
            reporter.verbose(
              `the shared work queue is not used for this run (${(e as Error)?.message ?? e})`,
            )
          }
        }
        /** pages wait in the queue to be built again: the workers are told */
        let requeued = false
        const recordOf = (s: Slot) => (s.record ??= shared!.record(s.seat!))
        /** tells a worker to look at the queue again */
        const wake = (s: Slot) => {
          if (s.dead || !s.ready || s.seat === undefined || s.finished) return
          s.idle = false
          s.worker.postMessage({ type: "wake" } satisfies ToWorker)
        }
        /**
         * Stops a worker's seat: it takes nothing any more. Returns its claim in flight;
         * `s.buffered` is then everything else it holds (pages it keeps for rendering, results
         * that did not arrive here).
         */
        const seize = (s: Slot): number[] => {
          if (!shared || s.seat === undefined) return []
          shared.stop(s.seat)
          const held = shared.held(s.seat)
          const inFlight = new Set(
            Atomics.load(recordOf(s), SEAT.STATE) !== 0 ? shared.claim(s.seat) : [],
          )
          s.buffered = held.filter((i) => !inFlight.has(i))
          return held.filter((i) => inFlight.has(i))
        }
        // GOATLY_DISPATCH_STATS: what handing out the pages costs
        const stats0 = options.dispatchStats
          ? {
              at: performance.now(),
              cpu: threadCpuMs(),
              elu: performance.eventLoopUtilization(),
              handlerMs: 0,
              messages: 0,
              // the main thread's own collections during the run, and its heap at its peak
              gcMs: 0,
              collections: 0,
              heapPeakMb: 0,
            }
          : undefined
        const mainCollections = stats0
          ? watchGarbageCollections(({ ms }) => {
              stats0.gcMs += ms
              stats0.collections++
            })
          : undefined
        /** the worker whose reply is being handled (its next batch is sent "directly") */
        let replying: Slot | undefined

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
        const reportDispatch = () => {
          if (!stats0) return
          const sum = emptyDispatchStats()
          for (const slot of slots) addDispatchStats(sum, slot.dispatch)
          const cpu = threadCpuMs()
          const elu = performance.eventLoopUtilization(stats0.elu)
          const ms = (n: number) => `${n.toFixed(n < 10 ? 2 : 0)} ms`
          mainCollections?.close()
          let workersGcMs = 0
          let forcedMs = 0
          for (const slot of slots) {
            workersGcMs += (slot.timings?.query.gcMs ?? 0) + (slot.timings?.render.gcMs ?? 0)
            forcedMs += slot.timings?.guard?.ms ?? 0
          }
          reporter.info(
            `memory (${shared ? "shared queue" : "messages"}): workers' heaps at most ${sum.heapPeakMb.toFixed(0)} MB after a batch, ${ms(workersGcMs)} of their time collecting garbage, ${ms(forcedMs)} in forced collections; main thread: ${ms(stats0.gcMs)} in ${stats0.collections} collections, heap at most ${stats0.heapPeakMb.toFixed(0)} MB after a worker's message, RSS at most ${(process.resourceUsage().maxRSS / 1024).toFixed(0)} MB so far`,
          )
          let taking = ""
          if (shared) {
            let takes = 0
            let misses = 0
            for (const slot of slots) {
              if (slot.seat === undefined) continue
              takes += Atomics.load(recordOf(slot), SEAT.TAKES)
              misses += Atomics.load(recordOf(slot), SEAT.MISSES)
            }
            taking = `, ${takes} takes (${misses} items another worker took first)`
          }
          reporter.info(
            `dispatch (${shared ? "shared queue" : "messages"}): ${sum.batches} batches followed another directly, workers waited ${ms(sum.waitMs)} for them in total (${ms(sum.batches ? sum.waitMs / sum.batches : 0)} each, ${ms(sum.maxWaitMs)} at most)${taking}; main thread: ${stats0.messages} worker messages handled in ${ms(stats0.handlerMs)}, ${cpu !== undefined && stats0.cpu !== undefined ? `${ms(cpu - stats0.cpu)} of CPU, ` : ""}event loop ${(100 * elu.utilization).toFixed(0)}% busy over ${ms(performance.now() - stats0.at)}`,
          )
        }
        const done = (unfinished: WorkItem[]) => {
          if (settled) return
          settled = true
          if (ticker) clearInterval(ticker)
          reportDispatch()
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
          const end = Math.min(items.length, next + batchSize(s, 0))
          const batch: number[] = []
          while (next < end && allowed(s, next)) batch.push(next++)
          return batch.length ? batch : undefined
        }
        const post = (
          s: Slot,
          kind: Unit["kind"],
          indices: number[],
          msg: Exclude<ToWorker, QueueMessage>,
        ) => {
          s.unit = { kind, items: indices, id: msg.id }
          if (s.ctl) {
            s.unit.heapMb = Atomics.load(s.ctl, WorkerControl.HEAP)
            s.unit.budgetMb = s.budgetMb
          }
          s.worker.postMessage(msg)
        }
        /** the shared work queue: a worker gets the render job, its seat and "finish" – no pages */
        const dispatchShared = (s: Slot, queue: SchedRun) => {
          if (job && !s.jobSent) {
            s.jobSent = true
            s.idle = false
            return post(s, "render", [], { type: "render", id: messageId++, job })
          }
          if (s.seat === undefined) {
            const seat = queue.seat()
            if (seat === undefined)
              return fail(new Error("the shared work queue has no seat left for a query worker"))
            s.seat = seat
            s.idle = false
            if (s.retiring) queue.stop(seat)
            s.worker.postMessage({
              type: "attach",
              run: queue.data,
              seat,
              rung: s.rung,
              tuning: {
                queryBatch: [QUERY_BATCH[0]!, QUERY_BATCH[1]!, QUERY_BATCH[2]!],
                firstBatch: FIRST_BATCH,
                flushChunk: FLUSH_CHUNK,
                bufferShare: BUFFER_SHARE,
                batchShare: BATCH_SHARE,
                heapParkRatio: HEAP_PARK_RATIO,
                limitMb: s.limitMb,
                unlimitedHeapMb: UNLIMITED_HEAP_MB,
              },
            } satisfies ToWorker)
            return
          }
          // retiring: it takes no more pages – once it rendered what it holds it saves its caches
          if (s.retiring) {
            if (s.idle && !s.holding) post(s, "finish", [], { type: "finish", id: messageId++ })
            return
          }
          // other workers' pages may still come back (when one of them dies)
          if (remaining > 0 || !job) return
          post(s, "finish", [], { type: "finish", id: messageId++ })
        }
        const dispatch = (s: Slot) => {
          if (settled || s.dead || !s.ready || s.unit || s.finished) return
          if (shared) return dispatchShared(s, shared)
          const id = messageId++
          // retiring: no more pages – it renders what it holds (once the bundles exist), then stops
          if (s.retiring) {
            if (!s.buffered.length) return post(s, "finish", [], { type: "finish", id })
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
            return post(s, "flush", chunk, {
              type: "flush",
              id,
              paths,
              ...(replying === s ? { direct: true } : {}),
            })
          }
          // before the bundles exist a worker buffers its results: only as many as its heap holds
          if (
            !s.jobSent &&
            (s.bufferedBytes >= heapBytes(s) * BUFFER_SHARE || heapRatioOf(s) >= HEAP_PARK_RATIO)
          )
            return
          const batch = take(s)
          if (batch)
            return post(s, "query", batch, {
              type: "query",
              id,
              items: batch.map((i) => items[i]!),
              ...(replying === s ? { direct: true } : {}),
            })
          // other workers' pages may still come back (when one of them dies)
          if (remaining > 0 || !job) return
          post(s, "finish", [], { type: "finish", id })
        }
        const dispatchAll = () => {
          if (shared) {
            // (pages built again wait for a worker of their rung while one is alive)
            for (let level = 1; level < QUERY_BATCH.length; level++)
              shared.setMinRung(level, live().some((o) => o.rung >= level) ? level : 0)
          }
          for (const s of slots) dispatch(s)
          if (shared && requeued) {
            requeued = false
            for (const s of slots) wake(s)
          }
        }
        /** (adaptive pool) pages are left: one worker that isn't retiring builds them */
        const keepOneWorking = () => {
          if (live().some((s) => !s.retiring)) return
          // (not one that saves its caches already: it stops when that's done)
          const workers = live().filter((s) => s.unit?.kind !== "finish" && !s.finished)
          if (!workers.length) return
          const keep = workers.reduce((a, b) =>
            (a.ctl ? Atomics.load(a.ctl, WorkerControl.HEAP) : 0) <=
            (b.ctl ? Atomics.load(b.ctl, WorkerControl.HEAP) : 0)
              ? a
              : b,
          )
          keep.retiring = false
          if (shared && keep.seat !== undefined) {
            shared.stop(keep.seat, false)
            wake(keep)
          }
        }
        /** used heap / budget: published by the worker (adaptive pool), else from its last reply */
        const heapRatioOf = (s: Slot) =>
          s.ctl ? (Atomics.load(s.ctl, WorkerControl.HEAP) * MB) / heapBytes(s) : s.heapRatio
        const complete = (indices: number[], r: WorkerRenderResult) => {
          if (shared) for (const i of indices) shared.done(i)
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
            void stop(s)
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
          if (shared) {
            // (also what a stopped worker took since its pages were collected)
            for (const s of slots) releaseSeat(s)
            const left = shared.unowned()
            forget(left)
            return left.map((i) => items[i]!)
          }
          const rest = requeue.flatMap((queue) => queue.splice(0))
          while (next < items.length) rest.push(next++)
          forget(rest)
          return rest.map((i) => items[i]!)
        }

        /**
         * Builds the pages a stopped worker held again: those it was building are suspects
         * (`counted`: the try counts – tried again in smaller batches, a page failing alone on its
         * last try fails the build), the buffered ones are not. Returns that failure, if any.
         */
        /** queues an item to be built again, at its attempt's level */
        const again = (i: number) => {
          if (!shared) return void requeue[attempt[i]!]!.push(i)
          shared.requeue(i, attempt[i]!)
          requeued = true
        }
        const requeueHeld = (s: Slot, suspects: number[], counted: boolean, ranOut = true) => {
          const others = s.buffered
          s.buffered = []
          forget(others)
          forget(suspects)
          for (const i of others) again(i)
          for (const i of suspects) {
            if (!counted) {
              again(i)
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
            again(i)
          }
          return undefined
        }
        /**
         * The shared work queue: everything a worker's seat holds is built again (no try of
         * theirs) – of a worker that stops, or whose thread is gone. Returns how many pages.
         */
        const releaseSeat = (s: Slot) => {
          if (!shared || s.seat === undefined) return 0
          const claim = seize(s)
          const held = s.buffered.length + claim.length
          if (held) requeueHeld(s, claim, false, false)
          return held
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
        const pending = () =>
          shared
            ? shared.pending()
            : items.length - next + requeue.reduce((n, q) => n + q.length, 0)
        /** a worker's message in flight – with the shared work queue: the batch it took */
        const unitOf = (s: Slot): Unit | undefined => {
          if (s.unit || !shared || s.seat === undefined) return s.unit
          const record = recordOf(s)
          const state = Atomics.load(record, SEAT.STATE)
          if (!state) return undefined
          return {
            kind: state === 2 ? "flush" : "query",
            items: shared.claim(s.seat),
            id: -1,
            heapMb: Atomics.load(record, SEAT.UNIT_HEAP),
            budgetMb: Atomics.load(record, SEAT.UNIT_BUDGET) || s.budgetMb,
          }
        }
        const view = (s: Slot): WorkerView => {
          // (with its private WASM memory: the WASM data side's buffers)
          const wasmMb = s.ctl ? Atomics.load(s.ctl, WorkerControl.WASM) : 0
          const heapMb = s.ctl ? Atomics.load(s.ctl, WorkerControl.HEAP) + wasmMb : 0
          // (its heap after its last heap check, with its WASM memory too)
          const checkedMb = s.ctl ? Atomics.load(s.ctl, WorkerControl.LIVE) : 0
          const unit = unitOf(s)
          return {
            id: s.id,
            starting: !s.ready,
            retiring: !!s.retiring,
            heapMb,
            liveMb: checkedMb ? checkedMb + wasmMb : heapMb,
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
          workers: live().map(view),
        })
        const setBudget = (s: Slot, mb: number) => {
          s.budgetMb = mb
          if (s.ctl) Atomics.store(s.ctl, WorkerControl.BUDGET, mb)
        }
        let lastShedWarning = -Infinity
        const mb = formatMb
        const shed = (s: Slot, own: boolean, sample: GovernorSample) => {
          const unit = s.unit
          s.unit = undefined
          s.dead = true
          const claim = seize(s)
          void stop(s)
          const suspects = shared
            ? claim
            : unit && (unit.kind === "query" || unit.kind === "flush")
              ? unit.items
              : []
          const held = s.buffered.length + suspects.length
          const failure = requeueHeld(s, suspects, own, false)
          stats.shed++
          settleStarting(s)
          const message = `Memory is nearly exhausted (${mb(sample.availMb)} free): stopped a query worker${held ? ` – its ${held} page(s) are built again` : ""}.`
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
              const failure = shed(victim, d.shed.own, sample)
              if (failure) return fail(failure)
            }
          }
          for (const id of d.retire) {
            const s = byId.get(id)
            if (!s || s.dead) continue
            s.retiring = true
            if (shared && s.seat !== undefined) {
              shared.stop(s.seat)
              wake(s)
            }
            // (still starting: it holds nothing)
            if (!s.ready) {
              s.dead = true
              void stop(s)
              stats.retired++
              settleStarting(s)
            }
          }
          for (const id of d.ping) {
            const s = byId.get(id)
            if (!s || s.dead || !s.ready || s.unit || s.finished) continue
            if (shared) wake(s)
            else post(s, "query", [], { type: "query", id: messageId++, items: [] })
          }
          if (d.spawn) {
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
            const n = live().filter((o) => !o.retiring).length + 1
            const added = spawn(
              id,
              rung,
              adaptive.governor.initialBudget(
                sample,
                n,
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
                .map((o) => `${o.id}:${o.budgetMb}:${view(o).heapMb}${o.retiring ? "r" : ""}`)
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
            // the shared work queue: a worker has nothing to take now
            if (msg.type === "idle") {
              if (!shared) return
              s.idle = true
              s.holding = msg.buffered
              return dispatch(s)
            }
            let unit: Unit
            if (msg.type === "results") {
              // the shared work queue: a batch the worker took itself
              if (!shared) return
              unit = { kind: msg.kind, items: msg.items, id: -1 }
              s.idle = false
              s.timings = msg.timings
            } else {
              // (only replies to the message in flight: plugins may use the port, too)
              if ((msg.type !== "batch" && msg.type !== "finished") || msg.id !== s.unit?.id) return
              unit = s.unit
            }
            // a "finish" that failed reports the error, then "finished"
            if (unit.kind === "finish" && msg.type === "batch") {
              render.errors.push(...msg.render.errors)
              return
            }
            if (msg.type !== "results") s.unit = undefined
            s.timings = msg.timings
            if (msg.type === "finished") {
              s.finished = true
              s.dispatch = msg.dispatch
              if (s.retiring && remaining > 0) {
                // (its caches are saved: it stops, the others build the rest)
                releaseSeat(s)
                s.dead = true
                void stop(s)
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
            if (unit.kind === "query") {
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
                if (shared) for (const i of deferredHere) shared.done(i)
              } else complete(unit.items, msg.render)
            } else if (unit.kind === "flush") {
              if (shared) {
                const rendered = new Set(unit.items)
                s.buffered = s.buffered.filter((i) => !rendered.has(i))
              }
              complete(unit.items, msg.render)
            }
            // the renderer could not be set up (its pages fail to render: the build fails)
            else render.errors.push(...msg.render.errors)
            if (remaining === 0) dispatchAll()
            else dispatch(s)
          },
          onDeath(s, error, oom) {
            const unit = s.unit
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
              releaseSeat(s)
              // (a retiring worker: the others – or the main thread – build the rest)
              keepOneWorking()
              if (!live().length) return done(leftovers())
              return dispatchAll()
            }
            const claim = seize(s)
            const suspects = shared
              ? claim
              : unit && (unit.kind === "query" || unit.kind === "flush")
                ? unit.items
                : []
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
          onExit(s) {
            // the shared work queue: what its thread took after its pages were collected
            if (settled || !s.dead) return
            const held = releaseSeat(s)
            if (!held) return
            reporter.verbose(`a stopped query worker had taken ${held} more page(s): built again`)
            if (!live().length) return done(leftovers())
            dispatchAll()
          },
        }
        if (stats0) {
          const { onMessage } = hooks
          hooks.onMessage = (s, msg) => {
            const t = performance.now()
            replying = msg.type === "batch" ? s : undefined
            try {
              onMessage(s, msg)
            } finally {
              replying = undefined
              stats0.heapPeakMb = Math.max(stats0.heapPeakMb, heapUsedMb())
              stats0.messages++
              stats0.handlerMs += performance.now() - t
            }
          }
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
          // (the pages that are only rendered are handed out now)
          shared?.setBarrier(items.length)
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
      await Promise.all(slots.map(stop))
      // (the queues of the runs, once no thread reads them)
      for (const run of sharedRuns.splice(0)) run.free()
    },
  }
}
