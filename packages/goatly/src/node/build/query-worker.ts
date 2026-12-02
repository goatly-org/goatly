import { performance } from "node:perf_hooks"
import { isMainThread, parentPort, resourceLimits, workerData } from "node:worker_threads"
import type { Page } from "../types"
import type { Manifest } from "./assets"
import type { RendererOptions, RenderTask } from "./render-worker"
import type { RenderThread } from "./render-thread"
import type { RendererDescriptor } from "../renderer"
import { WorkerControl } from "./memory-governor"
import type { WasmWorkerOptions } from "../wasm-data/host"
import type { JobInput, JobPlugin } from "../actions/jobs"
import type { DispatchStats, QueueTuning, SchedRunData, SchedWorkerData } from "./shared-queue"

export interface QueryWorkerData {
  __goatlyQueryWorker: true
  directory: string
  prefixPaths?: boolean
  workerId: number
  /** the page queries (each text once: MDX pages have a component path each) */
  queryTexts: string[]
  /** component path → index of its query in `queryTexts` */
  componentQueries: Record<string, number>
  /** inference results of the main thread (workers skip scanning all nodes) */
  inferenceFile?: string
  /** the main thread's resolved renderer (`null`: the built-in one) */
  renderer: RendererDescriptor | null
  /** the nodes include SitePage nodes (see `site-page-nodes.ts`) */
  sitePageNodes: boolean
  /** the main thread's plugin cache run (the worker's cache writes are committed with it) */
  cacheRun?: number
  /**
   * The heap budget (MB) of this worker, which its heap guard and the buffer's parking measure
   * against: on Bun, which has no heap limit per thread, and on Node when its share of the free
   * memory is smaller than its heap limit (see planWorkerHeap)
   */
  heapBudgetMb?: number
  /**
   * The adaptive pool's control word (see WorkerControl in memory-governor.ts): the main thread
   * writes this worker's budget into it, the worker its heap
   */
  control?: SharedArrayBuffer
  /** the WASM data side of the page queries (see wasm-data/host.ts) */
  wasmData?: WasmWorkerOptions
  /** the shared work queue's memory (an experiment, see shared-queue.ts) */
  sharedQueue?: SchedWorkerData
  /** measure the waits for the next batch (GOATLY_DISPATCH_STATS) */
  dispatchStats?: boolean
}

export interface WorkerRenderJob {
  renderer: RendererOptions
  manifest: Manifest
  root: string
  base: string
  pagePrefix: string
  publicDir: string
  ssrHash: string
  /** the SSR hash of the previous build (pages whose HTML digest is unchanged are skipped) */
  previousSsrHash: string | null
  /**
   * which pages' files probably exist, to be overwritten in place (see writePageFile): none
   * (public/ was missing or empty), those the HTML state lists (pages with a `previous` digest), or
   * any page's (no HTML state, but public/ had page data)
   */
  outputFiles: "none" | "listed" | "any"
}

export interface WorkerRenderResult {
  rendered: number
  skipped: number
  digests: Record<string, string>
  errors: Array<{ pagePath: string; message: string; stack?: string }>
}

/** time a worker spent on one kind of work */
export interface WorkSpan {
  /** busy time (ms) */
  ms: number
  /** first start and last end in ms since the epoch (comparable across threads), ±Infinity: none */
  start: number
  end: number
  /**
   * of `ms`: the time (ms) the thread was paused for V8's own garbage collections (see
   * watchGarbageCollections; 0 where they are not measured)
   */
  gcMs?: number
  /** the CPU time (ms) the thread used in `ms` (unset where it is not measured per thread) */
  cpuMs?: number
}

/** what a worker's heap guard did (see createHeapGuard) */
export interface GuardStats {
  /** time (ms) in the collections it forced – between batches: in neither span's `ms` */
  ms: number
  /** how often it dropped the worker's caches */
  releases: number
}

/** where a worker's time went: page queries and rendering (incl. loading the renderer) */
export interface WorkerTimings {
  query: WorkSpan
  render: WorkSpan
  guard?: GuardStats
}

/**
 * a page whose query has to run (`resultHash` unset) or whose cached result is still valid: read
 * from its page-data.json when the page is rendered – when that file is gone or has no result, the
 * query runs after all (`classifyPages` doesn't check public/)
 */
export interface WorkItem {
  page: Page
  resultHash?: string
  /** the page's HTML digest in the previous build (also "": it may have been written) */
  previous?: string
}

/** [pagePath, resultHash, node ids, connection types] of a query that ran */
export type QueryRecord = [string, string, string[], string[]]

export type QueryError = { pagePath: string; message: string }

/**
 * messages main → worker. The main thread sends one at a time and waits for its reply (same `id`):
 * it always knows which pages a worker holds – e.g. to build them again when the worker died.
 * - query: run the queries of these pages; render them when the renderer is set up, else buffer them
 * - render: set up the renderer (the bundles exist)
 * - flush: render these buffered pages
 * - finish: save the caches
 */
export type ToWorker =
  /** `direct`: sent right after this worker's last reply (GOATLY_DISPATCH_STATS) */
  | { type: "query"; id: number; items: WorkItem[]; direct?: boolean }
  | { type: "render"; id: number; job: WorkerRenderJob }
  | { type: "flush"; id: number; paths: string[]; direct?: boolean }
  | { type: "finish"; id: number }
  | QueueMessage

/**
 * main → worker with the shared work queue (an experiment, see shared-queue.ts): the worker takes
 * its batches itself and answers no message but "render" and "finish".
 * - attach: its seat at the run's queue – it starts taking batches
 * - wake: something changed (pages to build again, its budget, it was stopped): look again
 */
export type QueueMessage =
  | { type: "attach"; run: SchedRunData; seat: number; rung: number; tuning: QueueTuning }
  | { type: "wake" }

/** main → worker: the reply to a forwarded job (handled at once, not after the message in progress) */
export type JobReply =
  | { type: "job-done"; jobId: number; result: unknown }
  /** `reported`: by the main thread (a job that ran and failed), else the worker's rejection is */
  | { type: "job-failed"; jobId: number; message: string; stack?: string; reported: boolean }

/** worker → main: the reply to a "query", "render" or "flush" message */
export interface BatchMessage {
  type: "batch"
  id: number
  /** the pages of this query batch were buffered (not rendered yet) */
  buffered: boolean
  /** estimated heap bytes of this batch's results */
  bytes: number
  /** estimated heap bytes of all buffered results */
  bufferedBytes: number
  /** used heap / heap limit after this message (/ its budget when it has one) */
  heapRatio: number
  /** the worker's query and render time so far */
  timings: WorkerTimings
  /** the queries that ran (with their dependencies) */
  queries: QueryRecord[]
  queryErrors: QueryError[]
  render: WorkerRenderResult
  /**
   * pages left to the main thread because their queries read SitePage nodes this worker doesn't
   * have (see `createSitePageDeferrals`): neither queried nor rendered
   */
  deferred: string[]
  /** SitePage nodes were read in this worker (so far) */
  sitePagesRead: boolean
}

/** messages worker → main */
export type FromWorker =
  | { type: "ready" }
  /** a job a resolver created (createJobV2): the main thread runs it and replies */
  | { type: "job"; jobId: number; job: JobInput; plugin: JobPlugin | null }
  | { type: "error"; error: string }
  /**
   * the worker can't go on: its render thread is gone (`oom`: out of memory) – handled like the
   * worker's own death, its pages are built again
   */
  | { type: "failed"; error: string; oom: boolean }
  | BatchMessage
  | { type: "finished"; id: number; timings: WorkerTimings; dispatch?: DispatchStats }
  /**
   * the shared work queue: a batch this worker took (`items`: their indices in the run's items)
   * and queried – and rendered, or keeps for rendering (`buffered`) – or buffered pages it
   * rendered ("flush")
   */
  | (Omit<BatchMessage, "type" | "id"> & {
      type: "results"
      kind: "query" | "flush"
      items: number[]
    })
  /** the shared work queue: nothing to take now (`buffered`: pages it keeps for rendering) */
  | { type: "idle"; buffered: number }

/**
 * Query worker (parallel query running): loads the datastore (e.g. the logfile store's index), runs
 * page queries (recording their data dependencies) and – as soon as the main thread sent the
 * renderer config – renders each batch right after querying it. Until then results are buffered,
 * as many as the main thread allows (it stops sending queries when the buffer reaches its share of
 * the heap), and rendered in chunks the main thread asks for. Pages with a still valid query result
 * (incremental builds) are rendered from their existing page-data.json when their HTML is outdated
 * (the main thread sends them once the bundles exist). Pages are rendered in chunks of at most
 * RENDER_CHUNK pages or RENDER_CHUNK_CHARS characters of page data, and the worker drops its caches
 * when its heap fills up (createHeapGuard). A worker whose heap holds node data renders in a thread
 * of its own (RENDER_THREAD_HEAP_MB).
 */
/** pages and characters of page data rendered at a time (cached results are read per chunk, too) */
const RENDER_CHUNK = 64
const RENDER_CHUNK_CHARS = 8 * 1024 * 1024
/** page queries of a batch running at a time (Gatsby: 4) */
const QUERY_CONCURRENCY = 8
/**
 * A query worker with this much heap in use (MB) renders its pages in a thread of its own
 * (render-thread.ts), which holds the SSR bundle and one batch of pages. Rendering is mostly
 * garbage – parsed results, elements, HTML – and what collecting it costs depends on the heap it
 * is collected in: next to the node data of page queries that ran in JS (slim nodes, views,
 * indexes), in a heap of 750 MB, rendering took 2.5 ms a page instead of 2.0 ms in a thread of its
 * own. That thread costs about 55 MB, and handing it the results a little time: with a heap of
 * 220 MB it was the slower way (2.4 instead of 2.1 ms a page). A worker whose queries run in WASM
 * keeps a small heap (35–140 MB).
 * (GOATLY_RENDER_THREAD=on|off|later: internal, for tests – "later": after the first batch)
 */
const RENDER_THREAD_HEAP_MB = 512
/** the least heap limit (MB) of that thread, when the worker's heap leaves less of its own limit */
const RENDER_THREAD_MIN_MB = 256

async function main(data: QueryWorkerData) {
  const port = parentPort!
  try {
    const { bootstrapWorker } = await import("../bootstrap")
    const { runGraphQL } = await import("../query/graphql-runner")
    const { generateHtmlPath, generatePageDataPath } = await import("../utils/paths")
    const { AssetResolver } = await import("./assets")
    const { createRenderer } = await import("./render-worker")
    const { createWorkClock } = await import("./work-clock")
    const { SEAT } = await import("./sched-record")
    const { startRenderThread } = await import("./render-thread")
    const { createDirectoryMaker, outputDirs } = await import("./output-dirs")
    const { finishCaches, persistCaches, releaseCaches } = await import("../cache")
    const { getDataStore, nodeTypeOf } = await import("../datastore")
    const { forwardJobs } = await import("../actions/jobs")
    // jobs run in the main thread (deduplicated across workers, one concurrency limit for all): a
    // batch doesn't wait for them, and they keep running when this worker stops, while the build
    // waits for them before it records the queries as done (see build/index.ts)
    const jobs = new Map<
      number,
      { promise: Promise<unknown>; resolve: (r: unknown) => void; reject: (e: Error) => void }
    >()
    let jobIds = 0
    forwardJobs((job, plugin) => {
      const jobId = jobIds++
      let resolve!: (r: unknown) => void, reject!: (e: Error) => void
      const promise = new Promise((res, rej) => ((resolve = res), (reject = rej)))
      jobs.set(jobId, { promise, resolve, reject })
      try {
        port.postMessage({ type: "job", jobId, job, plugin } satisfies FromWorker)
      } catch (e) {
        // (e.g. args that can't be cloned)
        jobs.delete(jobId)
        return Promise.reject(e)
      }
      return promise
    })
    // replies at once, not queued behind the message in progress: its resolvers may await them
    port.on("message", (msg: ToWorker | JobReply) => {
      if (msg.type !== "job-done" && msg.type !== "job-failed") return
      const waiting = jobs.get(msg.jobId)
      if (!waiting) return
      jobs.delete(msg.jobId)
      if (msg.type === "job-done") return waiting.resolve(msg.result)
      // a failure the main thread reported doesn't fail the worker too when its resolver didn't
      // await the job (like gatsby-plugin-sharp's); any other (e.g. a result that can't be sent
      // back) is the resolver's to handle – unhandled, it fails the worker, as without workers
      if (msg.reported) waiting.promise.catch(() => {})
      waiting.reject(Object.assign(new Error(msg.message), { stack: msg.stack }))
    })
    const { clearQueryEngineCaches, setSlimNodesHeap } = await import("../schema/query-engine")
    const {
      createHeapGuard,
      heapRatio,
      heapUsedMb,
      RUNTIME,
      threadCpuMs,
      watchGarbageCollections,
    } = await import("../utils/memory")
    const { reporter } = await import("../reporter")
    const { QueryDependencies } = await import("../query/dependencies")
    const {
      hashString,
      htmlDigest,
      htmlRemovedEachBuild,
      readCachedResult,
      serializeDependencies,
    } = await import("./incremental")
    const { createSitePageDeferrals, sitePageNodesWereRead } = await import("../site-page-nodes")
    // (the WASM data side, see wasm-data/host.ts: loaded only when the main thread offers it)
    const wasmModule = data.wasmData ? await import("../wasm-data/worker") : undefined
    const wasm =
      wasmModule && data.wasmData ? wasmModule.createWasmRunner(data.wasmData) : undefined
    await bootstrapWorker({
      directory: data.directory,
      prefixPaths: data.prefixPaths,
      inferenceFile: data.inferenceFile,
      renderer: data.renderer,
      sitePageNodes: data.sitePageNodes,
      cacheRun: data.cacheRun,
    })
    const control = data.control ? new Int32Array(data.control) : undefined
    /** the heap (MB) this worker measures itself against: the budget it was given, if any */
    const budget = () =>
      (control && Atomics.load(control, WorkerControl.BUDGET)) || data.heapBudgetMb
    // (only without a budget – on Bun the statistics walk the whole heap)
    const v8 = await import("node:v8")
    let limitMb: number | undefined
    const heapLimitMb = () => (limitMb ??= v8.getHeapStatistics().heap_size_limit / 1048576)
    let slimFor = budget() ?? heapLimitMb()
    setSlimNodesHeap(slimFor)
    /** publishes the heap in use (the adaptive pool sizes budgets and picks workers by it) */
    const publish = () => {
      if (!control) return
      Atomics.store(control, WorkerControl.HEAP, Math.round(heapUsedMb()))
      if (wasm) Atomics.store(control, WorkerControl.WASM, Math.round(wasm.threadBytes() / 1048576))
      Atomics.add(control, WorkerControl.BEAT, 1)
    }
    // pages whose queries read SitePage nodes these nodes don't have (also while starting, e.g. in
    // createResolvers): left to the main thread, which builds them once it created the nodes
    const deferrals = createSitePageDeferrals()

    type Item = { page: Page; resultHash: string; resultJson?: string; previous?: string }
    let job: WorkerRenderJob | undefined
    let renderer: Pick<Awaited<ReturnType<typeof createRenderer>>, "renderBatch"> | undefined
    /** the thread this worker renders in when its heap is large (see RENDER_THREAD_HEAP_MB) */
    let renderThread: RenderThread | undefined
    /** the thread could not load the SSR bundle this worker loaded: not tried again */
    let renderThreadFailed = false
    const renderThreadMode = process.env.GOATLY_RENDER_THREAD
    /**
     * Whether to render in a thread of its own: by the heap that stays – without the results the
     * worker holds for rendering (`setup`: when the render job arrives; "later": only afterwards).
     * (Bun: not tried there – its worker threads have no heap limits of their own)
     */
    const wantsRenderThread = (setup: boolean) =>
      RUNTIME !== "bun" &&
      !renderThreadFailed &&
      renderThreadMode !== "off" &&
      (renderThreadMode === "on" ||
        (renderThreadMode === "later" && !setup) ||
        (renderThreadMode !== "later" &&
          heapUsedMb() - bufferedBytes / 1048576 >= RENDER_THREAD_HEAP_MB))
    /** undefined: the thread could not be started – this worker renders, as without one */
    const startRenderThreadFor = async (options: RendererOptions) => {
      const heapMb = Math.round(heapUsedMb())
      const limitMb = resourceLimits?.maxOldGenerationSizeMb
      try {
        renderThread = await startRenderThread(options, {
          // what is left of this worker's limit: a page gets the heap it would have had here, and
          // the two heaps together stay within what was planned for the worker
          limitMb: limitMb
            ? Math.max(RENDER_THREAD_MIN_MB, Math.round(limitMb - heapMb))
            : undefined,
          // (the main thread stops this worker and builds its pages again, like when the worker
          // itself runs out of memory or exits)
          onDeath: (error, oom) =>
            port.postMessage({
              type: "failed",
              error: oom ? "its render thread ran out of memory" : (error.stack ?? error.message),
              oom,
            } satisfies FromWorker),
        })
      } catch (e) {
        renderThreadFailed = true
        reporter.verbose(
          `query worker ${data.workerId} renders in its own thread: a render thread could not be started (${(e as Error)?.message ?? e})`,
        )
        return undefined
      }
      reporter.verbose(
        `query worker ${data.workerId} renders in a thread of its own (its heap holds ${heapMb} MB)`,
      )
      return renderThread
    }
    /** creates the output directories of the pages this worker renders */
    let dirs: ReturnType<typeof createDirectoryMaker> | undefined
    let assets: InstanceType<typeof AssetResolver> | undefined
    /** the renderer could not be set up: every page fails with this error */
    let setupError: Error | undefined
    /** results waiting for the renderer bundle, by page path (`resultJson` unset: cached result) */
    const buffered = new Map<string, Item>()
    let bufferedBytes = 0
    /** estimated heap bytes of a page's results: its Page clone and `chars` of JSON (1–2 bytes each) */
    const resultBytes = (chars: number) => 1024 + 2 * chars
    const itemBytes = (item: Item) => resultBytes(item.resultJson?.length ?? 0)
    /** characters of cached results render() read (they count towards a batch's bytes) */
    let readChars = 0
    // used heap / heap limit (/ budget when it has one)
    const ratio = () => heapRatio(budget())
    // (milliseconds since the epoch: the main thread merges the spans of all workers)
    const clock = () => performance.timeOrigin + performance.now()
    /** where this worker's time goes (see WorkerTimings) */
    const work = createWorkClock({ epoch: clock, now: () => performance.now(), cpu: threadCpuMs })
    // V8's own collections: the time they take (see WorkSpan), and the heap in use (MB) after one
    // of the old generation – at most that much is live, which the guard would otherwise force a
    // collection to learn
    let collectedMb: number | undefined
    const gcWatch = watchGarbageCollections(({ start, ms, major }) => {
      work.collected(start, ms)
      if (major) collectedMb = heapUsedMb()
    })
    /**
     * the heap (MB) the guard measures against (see heapRatio): the budget, at most the heap limit
     * (Bun, which has no limit: the budget)
     */
    const measuredAgainst = () => {
      const mb = budget()
      return RUNTIME === "bun" ? mb : Math.min(mb ?? Infinity, heapLimitMb())
    }
    // under memory pressure: drop what is only kept for reuse, then collect garbage
    const guard = createHeapGuard({
      ratio,
      collected() {
        const seen = collectedMb
        collectedMb = undefined
        const against = measuredAgainst()
        return seen === undefined || !against ? undefined : seen / against
      },
      // (Bun: a thread has no limit but its budget)
      ceiling: () => (RUNTIME === "bun" ? 1 : heapLimitMb() / (measuredAgainst() ?? 1)),
      // (a fixed pool: nothing reacts to a worker that stays above its budget – the adaptive pool
      // gives it a larger one, or retires a worker)
      hold: control ? undefined : () => 1.25,
      release() {
        clearQueryEngineCaches()
        releaseCaches()
        getDataStore().trimCache?.()
      },
    })

    /** what the guard measured against at its last check */
    let guardBudget = measuredAgainst()
    /**
     * Checks the heap after a batch (see createHeapGuard) against the current budget: what the
     * guard knows about the heap follows a budget the adaptive pool changed (a lower one applies
     * with this check); the slim nodes follow it, too
     */
    const checkHeap = () => {
      const now = measuredAgainst()
      if (now && guardBudget && now !== guardBudget) guard.rescale(guardBudget / now)
      guardBudget = now
      const forSlim = budget() ?? heapLimitMb()
      if (Math.abs(forSlim - slimFor) >= 0.25 * slimFor) setSlimNodesHeap((slimFor = forSlim))
      const checks = guard.checks
      guard.afterBatch()
      timings.guard = { ms: guard.forcedMs, releases: guard.releases }
      // (the live heap, right after a check: the adaptive pool sizes what a worker needs by it)
      if (control && guard.checks !== checks)
        Atomics.store(control, WorkerControl.LIVE, Math.round(heapUsedMb()))
      publish()
    }

    const emptySpan = (): WorkSpan => ({ ms: 0, start: Infinity, end: -Infinity })
    const timings: WorkerTimings = { query: emptySpan(), render: emptySpan() }

    const emptyResult = (): WorkerRenderResult => ({
      rendered: 0,
      skipped: 0,
      digests: {},
      errors: [],
    })

    /** what queries of a message produced: records, errors and the pages left to the main thread */
    interface QueryOutput {
      queries: QueryRecord[]
      errors: QueryError[]
      deferred: string[]
    }
    const queryOutput = (): QueryOutput => ({ queries: [], errors: [], deferred: [] })

    /** runs a page query (undefined: the page is left to the main thread, see `deferrals`) */
    async function runQuery(page: Page, out: QueryOutput) {
      const index = data.componentQueries[page.componentPath]
      const query = index === undefined ? undefined : data.queryTexts[index]
      let resultData: unknown
      let error: QueryError | undefined
      const deps = new QueryDependencies()
      if (query) {
        if (deferrals.skip(index!)) {
          out.deferred.push(page.path)
          return undefined
        }
        const start = deferrals.start()
        const res = await runGraphQL(query, { ...page, ...page.context }, page.path, deps, {
          // (only serialized)
          plainObjects: true,
        })
        if (deferrals.missed(start, index!)) {
          out.deferred.push(page.path)
          return undefined
        }
        if (res.errors?.length) {
          error = {
            pagePath: page.path,
            message: res.errors.map((e) => e.message).join("\n"),
          }
        }
        resultData = res.data
      }
      if (error) out.errors.push(error)
      const resultJson = JSON.stringify({ data: resultData, pageContext: page.context })
      const resultHash = hashString(resultJson)
      const { n, c } = serializeDependencies(deps, nodeTypeOf)
      out.queries.push([page.path, resultHash, n, c])
      return { page, resultHash, resultJson }
    }

    /**
     * Runs the pages of `items` whose queries the WASM data side supports, WASM_BATCH per call,
     * into `ran` (pages it can't answer stay unset: they run in JS). Verify mode: their queries
     * run in JS, too, the JS result is used and a different WASM result is reported.
     */
    async function runWasm(
      runner: NonNullable<typeof wasm>,
      { WASM_BATCH, resultJsonOf, sameResult }: NonNullable<typeof wasmModule>,
      items: WorkItem[],
      ran: Array<Item | undefined>,
      out: QueryOutput,
    ) {
      /** the items handled here */
      const done = new Set<number>()
      const pending: Array<{ i: number; page: NonNullable<ReturnType<typeof runner.page>> }> = []
      for (let i = 0; i < items.length; i++) {
        const item = items[i]!
        if (item.resultHash !== undefined) continue
        const index = data.componentQueries[item.page.componentPath]
        if (index === undefined || deferrals.skip(index)) continue
        const page = runner.page(item.page, index)
        if (page) pending.push({ i, page })
      }
      for (let from = 0; from < pending.length; from += WASM_BATCH) {
        const chunk = pending.slice(from, from + WASM_BATCH)
        const results = runner.run(chunk.map((p) => p.page))
        if (!results) break
        for (let k = 0; k < chunk.length; k++) {
          const r = results[k]!
          if (r.status !== 0) continue
          const { i } = chunk[k]!
          done.add(i)
          const item = items[i]!
          const { page } = item
          const resultJson = resultJsonOf(page, r.data)
          if (runner.verify) {
            // (the JS result is the one used)
            const js = queryOutput()
            const result = await runQuery(page, js)
            out.queries.push(...js.queries)
            out.errors.push(...js.errors)
            out.deferred.push(...js.deferred)
            ran[i] = result && { ...result, previous: item.previous }
            if (!result) continue
            const record = js.queries[0]
            const jsResult = {
              resultJson: result.resultJson,
              n: record?.[2],
              c: record?.[3],
              errors: js.errors.length,
            }
            if (!sameResult({ resultJson, n: r.n, c: r.c }, jsResult))
              runner.mismatch({
                path: page.path,
                wasm: { resultJson, n: r.n, c: r.c },
                js: jsResult,
              })
            continue
          }
          const resultHash = hashString(resultJson)
          out.queries.push([page.path, resultHash, r.n, r.c])
          ran[i] = { page, resultHash, resultJson, previous: item.previous }
        }
        publish()
      }
      return done
    }

    async function render(items: Item[], queryOut: QueryOutput): Promise<WorkerRenderResult> {
      const out = emptyResult()
      if (!job || !items.length) return out
      if (!renderer || !assets) {
        for (const { page } of items) {
          const message = setupError?.message ?? "the renderer is not set up"
          out.errors.push({ pagePath: page.path, message, stack: setupError?.stack })
        }
        return out
      }
      // (queries that run after all – missing cached results – count as query time)
      const rendering = work.begin(timings.render)
      // the heap grew since the renderer was loaded here (queries built their views): from now on
      // in a thread of its own (when that can't be started: here, as before)
      if (!renderThread && wantsRenderThread(false))
        renderer = (await startRenderThreadFor(job.renderer)) ?? renderer
      // (rendered a chunk at a time: results – also cached ones read from disk – are released)
      let tasks: RenderTask[] = []
      let taskChars = 0
      const renderTasks = async () => {
        if (!tasks.length) return
        const chunk = tasks
        tasks = []
        taskChars = 0
        // (the chunk's new directories once each, before its pages are written – not two
        // recursive mkdirs per page in the renderer)
        await dirs?.ensure(outputDirs(chunk))
        const res = await renderer!.renderBatch(chunk)
        if (renderThread) {
          // (the thread's collections and CPU time are the rendering's)
          const { gcMs, cpuMs } = renderThread.takeStats()
          timings.render.gcMs = (timings.render.gcMs ?? 0) + gcMs
          if (cpuMs !== undefined) timings.render.cpuMs = (timings.render.cpuMs ?? 0) + cpuMs
        }
        publish()
        out.rendered += res.rendered
        out.errors.push(...res.errors)
      }
      try {
        for (let item of items) {
          const { page } = item
          let digest = htmlDigest(page, item.resultHash)
          // (the html state is trusted as the record of the files written, as in the main thread)
          if (
            job.previousSsrHash === job.ssrHash &&
            item.previous === digest &&
            !htmlRemovedEachBuild(page.path)
          ) {
            out.digests[page.path] = digest
            out.skipped++
            continue
          }
          const htmlFile = generateHtmlPath(job.publicDir, page.path)
          const pageDataFile = generatePageDataPath(job.publicDir, page.path)
          const cached =
            item.resultJson === undefined ? readCachedResult(job.publicDir, page) : undefined
          let resultJson = item.resultJson ?? cached?.resultJson
          if (cached) readChars += cached.resultJson.length
          if (resultJson === undefined) {
            // the cached result is gone: run the query after all
            const querying = work.begin(timings.query)
            let ran: Awaited<ReturnType<typeof runQuery>>
            try {
              ran = await runQuery(page, queryOut)
            } finally {
              work.end(querying)
            }
            if (!ran) continue
            item = { ...ran, previous: item.previous }
            resultJson = item.resultJson!
            digest = htmlDigest(page, item.resultHash)
          }
          out.digests[page.path] = digest
          const fixed = page.path === "/" ? "index" : page.path.replace(/^\/|\/$/g, "")
          tasks.push({
            pagePath: page.path,
            componentChunkName: page.componentChunkName,
            matchPath: page.matchPath,
            resultJson,
            assets: assets.forComponents([page.componentPath]),
            pageDataUrl: `${job.pagePrefix}/page-data/${fixed}/page-data.json`,
            htmlFile,
            pageDataFile,
            pageDataStaticQueryHashes: cached?.staticQueryHashes,
            filesExist:
              job.outputFiles === "any" ||
              (job.outputFiles === "listed" && item.previous !== undefined),
          })
          taskChars += resultJson.length
          if (tasks.length >= RENDER_CHUNK || taskChars >= RENDER_CHUNK_CHARS) await renderTasks()
        }
        await renderTasks()
      } finally {
        work.end(rendering)
      }
      return out
    }

    const reply = (id: number, result: Partial<BatchMessage> = {}) =>
      port.postMessage({
        type: "batch",
        id,
        buffered: false,
        bytes: 0,
        bufferedBytes,
        heapRatio: ratio(),
        timings,
        queries: [],
        queryErrors: [],
        render: emptyResult(),
        deferred: [],
        sitePagesRead: sitePageNodesWereRead(),
        ...result,
      } satisfies FromWorker)
    const outputOf = (out: QueryOutput) => ({
      queries: out.queries,
      queryErrors: out.errors,
      deferred: out.deferred,
    })

    /**
     * Runs the queries of a batch of pages and renders them – or keeps them for rendering, until
     * the renderer is set up: what the main thread is told about the batch
     */
    async function queryBatch(workItems: WorkItem[]): Promise<Partial<BatchMessage>> {
      const out = queryOutput()
      const querying = work.begin(timings.query)
      // (QUERY_CONCURRENCY at a time: each running query holds its result and the nodes it read)
      const ran: Array<Item | undefined> = Array.from({ length: workItems.length })
      try {
        // the pages the WASM data side answers (a batch per call), before the others
        const done =
          wasm && wasmModule ? await runWasm(wasm, wasmModule, workItems, ran, out) : undefined
        let next = 0
        const runNext = async () => {
          while (next < workItems.length) {
            const i = next++
            if (done?.has(i)) continue
            const item = workItems[i]!
            if (item.resultHash !== undefined) {
              ran[i] = { page: item.page, resultHash: item.resultHash, previous: item.previous }
              continue
            }
            const result = await runQuery(item.page, out)
            publish()
            ran[i] = result && { ...result, previous: item.previous }
          }
        }
        await Promise.all(
          Array.from({ length: Math.min(QUERY_CONCURRENCY, workItems.length) }, runNext),
        )
      } finally {
        // (a batch without a query – pages that are only rendered – is no query time)
        work.end(querying, out.queries.length > 0 || out.deferred.length > 0)
      }
      const items = ran.filter((item) => item !== undefined)
      let bytes = 0
      for (const item of items) bytes += itemBytes(item)
      if (job) {
        readChars = 0
        const result = await render(items, out)
        bytes += 2 * readChars
        checkHeap()
        return { bytes, ...outputOf(out), render: result }
      }
      for (const item of items) {
        // (the page context is part of resultJson: only pages without one need it for rendering)
        buffered.set(
          item.page.path,
          item.resultJson === undefined ? item : { ...item, page: { ...item.page, context: {} } },
        )
        bufferedBytes += itemBytes(item)
      }
      checkHeap()
      return { buffered: true, bytes, ...outputOf(out) }
    }

    /** renders these buffered pages (a chunk, not the whole buffer: its results are released) */
    async function flushPaths(paths: string[]): Promise<Partial<BatchMessage>> {
      const items: Item[] = []
      for (const pagePath of paths) {
        const item = buffered.get(pagePath)
        if (!item) continue
        buffered.delete(pagePath)
        bufferedBytes -= itemBytes(item)
        items.push(item)
      }
      const out = queryOutput()
      const result = await render(items, out)
      checkHeap()
      return { ...outputOf(out), render: result }
    }

    // ---- GOATLY_DISPATCH_STATS: the waits for the next batch ---------------------------------
    const dispatch: DispatchStats | undefined = data.dispatchStats
      ? { batches: 0, waitMs: 0, maxWaitMs: 0, heapPeakMb: 0 }
      : undefined
    /** when the last batch's results were posted */
    let repliedAt = 0
    /** a batch's results were posted (the heap in use then: with what the batch left) */
    const replied = () => {
      repliedAt = performance.now()
      if (dispatch) dispatch.heapPeakMb = Math.max(dispatch.heapPeakMb, heapUsedMb())
    }
    /** the next batch is in hand; `direct`: it came right after the last one */
    const batchInHand = (direct: boolean | undefined) => {
      if (!dispatch || !direct || !repliedAt) return
      const waited = performance.now() - repliedAt
      dispatch.batches++
      dispatch.waitMs += waited
      dispatch.maxWaitMs = Math.max(dispatch.maxWaitMs, waited)
    }

    // ---- the shared work queue (an experiment, see shared-queue.ts) ---------------------------
    let sched: import("@goatly/wasm").AttachedSched | undefined
    let seat: import("@goatly/wasm").SchedSeat | undefined
    let rung = 0
    let tuning: QueueTuning | undefined
    /** the index and attempt level of the pages this worker took and keeps for rendering, by path */
    const taken = new Map<string, { index: number; level: number }>()
    /** estimated heap bytes of a page's results (from this worker's batches) */
    let averageBytes = 4096
    let sized = 0
    let stepQueued = false
    let finishing = false
    /** this worker posted the results of a batch and takes the next one right away */
    let chained = false
    const queueHeapBytes = () => (budget() ?? tuning!.limitMb ?? tuning!.unlimitedHeapMb) * 1048576
    const results = (kind: "query" | "flush", items: number[], result: Partial<BatchMessage>) => {
      const { type: _type, id: _id, ...rest } = result
      port.postMessage({
        type: "results",
        kind,
        items,
        buffered: false,
        bytes: 0,
        bufferedBytes,
        heapRatio: ratio(),
        timings,
        queries: [],
        queryErrors: [],
        render: emptyResult(),
        deferred: [],
        sitePagesRead: sitePageNodesWereRead(),
        ...rest,
      } satisfies FromWorker)
      replied()
    }
    const idle = () => {
      // (a lower budget applies with a heap check, also when there is nothing to build)
      checkHeap()
      port.postMessage({ type: "idle", buffered: buffered.size } satisfies FromWorker)
    }
    /** the next batch, after the messages that arrived meanwhile (e.g. the render job) */
    const queueStep = () => {
      if (stepQueued || !seat) return
      stepQueued = true
      queue = queue.then(() => {
        stepQueued = false
        return step().catch((e) => {
          // (handled like the worker's death: the main thread fails the build with the error)
          port.postMessage({
            type: "failed",
            error: (e as Error)?.stack ?? String(e),
            oom: false,
          } satisfies FromWorker)
        })
      })
    }
    /**
     * The next batch, after a turn of the event loop: a worker that only chained promises here
     * would never see a message – the render job, a reply to a job, "wake" – while pages are left
     */
    const again = () => {
      setImmediate(() => {
        chained = true
        queueStep()
      })
    }
    /** one batch: buffered pages once the renderer is set up, else the next pages of the queue */
    async function step() {
      if (!seat || !tuning || finishing) return
      const direct = chained
      chained = false
      const record = seat.record
      const t = tuning
      if (job && buffered.size) {
        const fit = Math.floor((queueHeapBytes() * t.batchShare) / averageBytes)
        let size = Math.max(1, Math.min(t.flushChunk, fit))
        // pages built again in batches no larger than their attempt's (the last time alone)
        const paths: string[] = []
        const indices: number[] = []
        for (const pagePath of buffered.keys()) {
          const meta = taken.get(pagePath)
          if (!meta) continue
          const limit = meta.level ? Math.min(size, t.queryBatch[meta.level]!) : size
          if (paths.length >= limit) break
          size = limit
          paths.push(pagePath)
          indices.push(meta.index)
        }
        // (its claim in flight: what the main thread builds again in smaller batches when this
        // worker runs out of memory now)
        for (let k = 0; k < indices.length; k++) Atomics.store(record, SEAT.CLAIM + k, indices[k]!)
        Atomics.store(record, SEAT.CLAIM_N, indices.length)
        Atomics.store(record, SEAT.STATE, 2)
        batchInHand(direct)
        const result = await flushPaths(paths)
        for (const pagePath of paths) taken.delete(pagePath)
        results("flush", indices, result)
        Atomics.store(record, SEAT.STATE, 0)
        return again()
      }
      // before the bundles exist a worker buffers its results: only as many as its heap holds
      if (!job && (bufferedBytes >= queueHeapBytes() * t.bufferShare || ratio() >= t.heapParkRatio))
        return idle()
      const size = (level: number) => {
        if (!sized) return Math.min(t.firstBatch, t.queryBatch[level]!)
        const room = job
          ? queueHeapBytes() * t.batchShare
          : queueHeapBytes() * t.bufferShare - bufferedBytes
        return Math.max(1, Math.min(t.queryBatch[level]!, Math.floor(room / averageBytes)))
      }
      const level = seat.take(rung, [size(0), size(1), size(2)])
      if (level < 0) return idle()
      Atomics.store(record, SEAT.UNIT_HEAP, Math.round(heapUsedMb()))
      Atomics.store(record, SEAT.UNIT_BUDGET, Math.round(budget() ?? 0))
      Atomics.store(record, SEAT.STATE, 1)
      const indices = [...seat.claim]
      const workItems = indices.map((i) => v8.deserialize(seat!.item(i)) as WorkItem)
      batchInHand(direct)
      for (let k = 0; k < indices.length; k++)
        taken.set(workItems[k]!.page.path, { index: indices[k]!, level })
      const result = await queryBatch(workItems)
      // (only the pages it keeps for rendering are looked up again)
      for (const item of workItems)
        if (!result.buffered || !buffered.has(item.page.path)) taken.delete(item.page.path)
      if (indices.length && result.bytes) {
        const perItem = result.bytes / indices.length
        averageBytes = sized++ ? 0.7 * averageBytes + 0.3 * perItem : perItem
      }
      results("query", indices, result)
      Atomics.store(record, SEAT.STATE, 0)
      again()
    }

    async function handle(msg: ToWorker) {
      if (msg.type === "attach") {
        sched ??= (await import("@goatly/wasm")).attachSched(data.sharedQueue!)
        seat = sched.open(msg.run, msg.seat)
        rung = msg.rung
        tuning = msg.tuning
        return queueStep()
      }
      if (msg.type === "wake") {
        chained = false
        return queueStep()
      }
      if (msg.type === "query") {
        batchInHand(msg.direct)
        const result = await queryBatch(msg.items)
        reply(msg.id, result)
        replied()
        return
      }
      if (msg.type === "render") {
        const setup = work.begin(timings.render)
        job = msg.job
        // (a directory maker belongs to one job's public directory, a render thread to its bundle)
        dirs = undefined
        await renderThread?.close()
        renderThread = undefined
        try {
          assets = new AssetResolver(job.manifest, job.root, job.base)
          renderer =
            (wantsRenderThread(true) ? await startRenderThreadFor(job.renderer) : undefined) ??
            (await createRenderer(job.renderer))
          dirs = createDirectoryMaker(job.publicDir)
        } catch (e) {
          // (reported for each page this worker gets – they are not built)
          setupError = e instanceof Error ? e : new Error(String(e))
        }
        work.end(setup)
        reply(msg.id)
        // (the shared work queue: the pages it holds are rendered now, then it takes more)
        queueStep()
        return
      }
      if (msg.type === "flush") {
        batchInHand(msg.direct)
        const result = await flushPaths(msg.paths)
        reply(msg.id, result)
        replied()
        return
      }
      if (msg.type === "finish") {
        finishing = true
        // (no more batches: its buffers in the shared memory are freed now)
        wasm?.detach()
        await renderThread?.close()
        // keep expensive plugin results (e.g. remark ASTs/HTML) for the next build
        persistCaches()
        finishCaches()
        gcWatch.close()
        if (guard.checks) {
          const budgetText = budget()
            ? ` (budget ${data.heapBudgetMb && data.heapBudgetMb !== budget() ? `${data.heapBudgetMb} → ` : ""}${budget()} MB)`
            : ""
          const skipped = guard.skipped
            ? `, ${guard.skipped} left out (they had taken their share of its time)`
            : ""
          reporter.verbose(
            `query worker ${data.workerId} ${guard.releases ? `dropped its caches ${guard.releases} time(s): its heap was full` : "checked its heap"}${budgetText} – ${guard.checks} forced collection(s), ${(guard.forcedMs / 1000).toFixed(3)}s${skipped}`,
          )
        }
        port.postMessage({
          type: "finished",
          id: msg.id,
          timings,
          ...(dispatch ? { dispatch } : {}),
        } satisfies FromWorker)
      }
    }

    // messages are processed strictly in order (a render config arriving mid-batch waits for it)
    let queue: Promise<void> = Promise.resolve()
    port.on("message", (msg: ToWorker | JobReply) => {
      // (the replies to forwarded jobs: handled above)
      if (msg.type === "job-done" || msg.type === "job-failed") return
      queue = queue.then(() =>
        handle(msg).catch((e) => {
          const error = {
            pagePath: "(worker)",
            message: (e as Error)?.message ?? String(e),
            stack: (e as Error)?.stack,
          }
          // (a message of the shared work queue has no reply: handled like the worker's death)
          if (msg.type === "attach" || msg.type === "wake")
            return port.postMessage({
              type: "failed",
              error: error.stack ?? error.message,
              oom: false,
            } satisfies FromWorker)
          reply(msg.id, { render: { ...emptyResult(), errors: [error] } })
          if (msg.type === "finish")
            port.postMessage({ type: "finished", id: msg.id, timings } satisfies FromWorker)
        }),
      )
    })
    publish()
    port.postMessage({ type: "ready" } satisfies FromWorker)
  } catch (e) {
    port.postMessage({
      type: "error",
      error: (e as Error)?.stack ?? String(e),
    } satisfies FromWorker)
  }
}

if (!isMainThread && parentPort && workerData?.__goatlyQueryWorker) {
  void main(workerData as QueryWorkerData)
}
