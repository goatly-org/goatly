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
  DEFAULT_WORKER_NEED_MB,
  RUNTIME,
  type QueryWorkerPlan,
  outOfMemoryHint,
  setHeapGrowing,
  workerBudgetMb,
  workerLimitMb,
  workerResourceLimits,
  type WorkerHeap,
} from "../utils/memory"
import { writeFileIfChanged } from "../cache-layout"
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
import { addPageDataStats, emptyPageDataStats } from "./render-worker"
import { createDirectoriesAhead } from "./output-dirs"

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
    options?: {
      /**
       * the output directories of the items' pages: the main thread creates them ahead of handing
       * the pages out, instead of the workers (see createDirectoriesAhead)
       */
      outputDirs?: { root: string; of(item: WorkItem): readonly string[] | undefined }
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
  const pageData = emptyPageDataStats()
  addPageDataStats(pageData, first.timings.pageData)
  addPageDataStats(pageData, second.timings.pageData)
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
      ...(first.timings.pageData || second.timings.pageData ? { pageData } : {}),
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

export const formatMb = (n: number) =>
  n >= 1024 ? `${(n / 1024).toFixed(1)} GB` : `${Math.max(0, Math.round(n))} MB`

/** the file in `cacheDir` with what the site's query workers needed in the last build */
export const WORKER_NEED_FILE = "worker-need.json"
/** a learned need above this (MB) is not trusted as a prior: the reports raise it in the run */
const MAX_LEARNED_NEED_MB = 4096

/**
 * the version of the file: with 2, `needMb` is what a worker's heap had to hold – the most of what
 * the workers told or, for those that never had to drop their caches, of their live heaps – and
 * `toldMb` the most of what they told (left out: none did). A file without a version holds a
 * budget: 1.25 × a live heap, which no worker told
 */
const WORKER_NEED_VERSION = 2

/**
 * What the heap of the site's query workers had to hold in the last build (MB, see the governor's
 * learnedNeedMb): the prior of this build's planning. Undefined when there is no (valid)
 * measurement.
 *
 * `allOrNone`: for a build that starts all of its workers or none. The live heap of a worker that
 * never had to drop its caches is an upper bound of what it needs, with the caches in it: here it
 * counts for no more than what a build without a file assumes (unless the workers told more) – a
 * build that starts no worker measures nothing, writes no file and would be kept from starting by
 * the same bound every time.
 */
export function readWorkerNeed(cacheDir: string, allOrNone = false): number | undefined {
  try {
    const { version, needMb, toldMb } = JSON.parse(
      fs.readFileSync(path.join(cacheDir, WORKER_NEED_FILE), "utf8"),
    )
    if (typeof needMb !== "number" || !Number.isFinite(needMb) || needMb <= 0) return undefined
    if (version !== undefined && version !== WORKER_NEED_VERSION) return undefined
    // (rounded down: 1.25 × the result is no more than the budget it was)
    let need = version === undefined ? Math.floor(needMb / 1.25) : Math.round(needMb)
    if (allOrNone) {
      const told = typeof toldMb === "number" && toldMb > 0 ? toldMb : 0
      need = Math.min(need, Math.max(Math.round(told), DEFAULT_WORKER_NEED_MB))
    }
    return Math.min(MAX_LEARNED_NEED_MB, Math.max(1, need))
  } catch {
    return undefined
  }
}

/**
 * keeps what the site's query workers needed for the next build (see readWorkerNeed): the most of
 * all (`needMb`), and of what they told (`toldMb`, when a worker did)
 */
export function writeWorkerNeed(cacheDir: string, needMb: number, toldMb?: number) {
  try {
    writeFileIfChanged(
      path.join(cacheDir, WORKER_NEED_FILE),
      JSON.stringify({
        version: WORKER_NEED_VERSION,
        needMb: Math.round(needMb),
        ...(toldMb ? { toldMb: Math.round(toldMb) } : {}),
      }) + "\n",
      { atomic: true },
    )
  } catch {}
}

/**
 * The adaptive pool of a build (see AdaptivePool): `maxWorkers` is the most query workers, the
 * heap limits planned for a run of the workers stay their hard limits (budgets are kept below
 * them).
 * `planHeap`: the workers' heaps for the memory (MB) that is free when a run of them starts and
 * the `pages` whose queries that run runs (the build's, when not given) – else the plan's, made
 * when the build planned (the main thread's garbage counted as memory in use).
 * GOATLY_MEMORY_RESERVE_MB: the memory always left free; internal (tests):
 * GOATLY_GOVERNOR_TIME_SCALE, GOATLY_GOVERNOR_TRACE=<file>, GOATLY_TEST_MEMORY.
 * `cacheDir`: where what the workers needed is kept for the next build's plan (on close).
 */
export function createAdaptivePool(
  maxWorkers: number,
  plan: QueryWorkerPlan,
  env: NodeJS.ProcessEnv = process.env,
  cacheDir?: string,
  planHeap: (availableMb: number, pages?: number) => WorkerHeap = () => plan.heap,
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
  // up to 4 GB – what this reads of the plan's heap does not change with the memory)
  const capMb = (limitMb: number | undefined) =>
    heap.soft
      ? heap.source === "default"
        ? 4096
        : (heap.limitMb ?? 4096)
      : Math.floor(0.9 * (limitMb ?? 4096))
  const sample = (progress: { queried: number }) => sampler.sample(progress)
  /**
   * How many workers a run starts with – those whose seats fit into the memory that is free now,
   * `atLeast` or more –, with which heaps (`pages`: see planHeap), and how to say so. At least
   * one: with little memory a worker that renders as it goes, on a small budget, needs less than
   * the main thread, which holds every result until it renders – and more workers can start once
   * memory frees up; when even that one has to stop, the main thread builds the rest a render
   * batch at a time
   */
  const startPlan = (atLeast = 1, pages?: number) => {
    const now = sample({ queried: 0 })
    const count = Math.max(atLeast, 1, Math.min(maxWorkers, governor.initialCount(now)))
    return {
      count,
      // (by the memory that is free now, like their number)
      heap: planHeap(Math.max(0, Math.floor(now.availMb)), pages),
      text: `query workers follow the free memory: ${count} of at most ${maxWorkers} to start (${formatMb(now.availMb)} free of ${formatMb(now.limitMb)}, this build uses ${formatMb(now.ownMb)})${count < maxWorkers ? " – more start when memory frees up" : ""}`,
    }
  }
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
    /** the workers that fit now, before the build decided how to run its queries */
    initialCount: startPlan().count,
    startPlan,
    close: () => {
      sampler.close()
      // (what the workers needed: the next build's prior – only when they reported)
      const learned = governor.learnedNeedMb
      if (cacheDir && learned !== undefined) writeWorkerNeed(cacheDir, learned, governor.toldNeedMb)
    },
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

  /** terminates a worker */
  const stop = (s: Slot) => s.worker.terminate()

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
      ...workerResourceLimits(heap, limitMb),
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
      : availableMemoryMb({ fresh: true }) >= (options.minFreeMb ?? 512)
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
    run(items, renderJob, progress, options = {}) {
      return new Promise<QueryWorkersRunResult>((resolve, reject) => {
        const dirsAhead =
          options.outputDirs &&
          createDirectoriesAhead(options.outputDirs.root, items, {
            dirsOf: options.outputDirs.of,
            made: (item) => (item.dirsMade = true),
          })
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
          dirsAhead?.stop()
          timings.ready = readyAt || lastReadyAt || clock()
          // (workers that died count, too: their time so far came with each reply)
          for (const slot of slots) {
            if (!slot.timings) continue
            for (const key of ["query", "render"] as const) addSpan(timings[key], slot.timings[key])
            if (slot.timings.pageData)
              addPageDataStats((timings.pageData ??= emptyPageDataStats()), slot.timings.pageData)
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
          dirsAhead?.stop()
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
          if (
            !s.jobSent &&
            (s.bufferedBytes >= heapBytes(s) * BUFFER_SHARE || heapRatioOf(s) >= HEAP_PARK_RATIO)
          )
            return
          const batch = take(s)
          if (batch) {
            post(s, "query", batch, {
              type: "query",
              id,
              items: batch.map((i) => items[i]!),
            })
            // (the items after these get their directories before they are handed out)
            return dirsAhead?.handedOut(next)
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
          const keep = workers.reduce((a, b) =>
            (a.ctl ? Atomics.load(a.ctl, WorkerControl.HEAP) : 0) <=
            (b.ctl ? Atomics.load(b.ctl, WorkerControl.HEAP) : 0)
              ? a
              : b,
          )
          keep.retiring = false
        }
        /** used heap / budget: published by the worker (adaptive pool), else from its last reply */
        const heapRatioOf = (s: Slot) =>
          s.ctl ? (Atomics.load(s.ctl, WorkerControl.HEAP) * MB) / heapBytes(s) : s.heapRatio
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
        const pending = () => items.length - next + requeue.reduce((n, q) => n + q.length, 0)
        const view = (s: Slot): WorkerView => {
          const heapMb = s.ctl ? Atomics.load(s.ctl, WorkerControl.HEAP) : 0
          // (its heap after the last collection of its old generation)
          const checkedMb = s.ctl ? Atomics.load(s.ctl, WorkerControl.LIVE) : 0
          const unit = s.unit
          return {
            id: s.id,
            starting: !s.ready,
            retiring: !!s.retiring,
            heapMb,
            // (a collection since the heap was published: the heap in use is the newer number)
            liveMb: checkedMb ? Math.min(checkedMb, heapMb || checkedMb) : heapMb,
            paidMb: s.ctl ? Atomics.load(s.ctl, WorkerControl.PEAK) : heapMb,
            needMb: s.ctl ? Atomics.load(s.ctl, WorkerControl.NEED) : 0,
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
          pending: pending(),
          queriedPerSec: queriedPerSec(now),
          bundlesReady: !!job,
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
          void stop(s)
          const suspects =
            unit && (unit.kind === "query" || unit.kind === "flush") ? unit.items : []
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
          // (V8's heap growth follows the free memory, too: see heapGrowingPercent)
          const growing = setHeapGrowing(sample, d.zone !== "green")
          if (growing !== undefined)
            reporter.verbose(
              `heap growth ${growing}% (${mb(sample.availMb)} free, the build uses ${mb(sample.ownMb)})`,
            )
          const byId = new Map(live().map((s) => [s.id, s]))
          for (const [id, budget] of d.budgets) {
            const s = byId.get(id)
            if (s) setBudget(s, budget)
          }
          for (const { id, own } of d.shed) {
            const victim = byId.get(id)
            if (!victim || victim.dead) continue
            const failure = shed(victim, own, sample)
            if (failure) return fail(failure)
          }
          for (const id of d.retire) {
            const s = byId.get(id)
            if (!s || s.dead) continue
            s.retiring = true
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
            if (s && !s.dead && s.ready && !s.unit && !s.finished)
              post(s, "query", [], { type: "query", id: messageId++, items: [] })
          }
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
            const added = spawn(id, rung, d.spawnBudgetMb)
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
              `query workers: ${before} → ${after} (${mb(sample.availMb)} free, leaving ${mb(state.freeTargetMb)}, a worker needs ${mb(state.needMb)}, ${d.note}${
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
                  return `${o.id}:${o.budgetMb}:${w.heapMb}:${w.paidMb}:${w.needMb}${o.retiring ? "r" : ""}`
                })
                .join(" "),
              Math.round(state.freeTargetMb),
              d.note,
              // (what the governor measured: the margin, what pressure took back, the forecast, a
              // worker's overhead and seat, the patience)
              Math.round(state.marginMb),
              Math.round(state.pressureMb),
              Math.round(state.forecastMb),
              Math.round(state.overheadMb),
              Math.round(state.seatMb),
              state.patienceS.toFixed(1),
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
              } else complete(unit.items, msg.render)
            } else if (unit.kind === "flush") complete(unit.items, msg.render)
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
        // (the first pages' directories, while the workers start)
        dirsAhead?.handedOut(next)
      })
    },
    async close() {
      closed = true
      stopTick?.()
      hooks = undefined
      await Promise.all(slots.map(stop))
    },
  }
}
