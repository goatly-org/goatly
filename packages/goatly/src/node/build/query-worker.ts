import { performance } from "node:perf_hooks"
import { isMainThread, parentPort, resourceLimits, workerData } from "node:worker_threads"
import type { Page } from "../types"
import type { Manifest } from "./assets"
import type { RendererOptions, RenderTask } from "./render-worker"
import type { RenderThread } from "./render-thread"
import type { RendererDescriptor } from "../renderer"
import { WorkerControl } from "./memory-governor"
import type { JobInput, JobPlugin } from "../actions/jobs"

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
 *   (`release`: the worker gets no more queries – it drops its engine, whose memory is back at once
 *   instead of when the worker stops; `check`, without pages: the pool holds pages back for this
 *   worker's heap – it collects its garbage and tells what is left)
 * - render: set up the renderer (the bundles exist)
 * - flush: render these buffered pages
 * - finish: save the caches
 */
export type ToWorker =
  | {
      type: "query"
      id: number
      items: WorkItem[]
      release?: boolean
      check?: boolean
      /**
       * the queries run one at a time: the first pages of every page query (see PILOT_BATCH in
       * query-workers.ts). Next to each other, a query that reads SitePage nodes had this worker
       * leave every page of the other queries to a second pass (see createSitePageDeferrals: a
       * query that never ran without such a read beside it is taken for one that reads them)
       */
      serial?: boolean
    }
  | { type: "render"; id: number; job: WorkerRenderJob }
  | { type: "flush"; id: number; paths: string[] }
  | { type: "finish"; id: number }

/** main → worker: the reply to a forwarded job (handled at once, not after the message in progress) */
export type JobReply =
  | { type: "job-done"; jobId: number; result: unknown }
  /** `reported`: by the main thread (a job that ran and failed), else the worker's rejection is */
  | { type: "job-failed"; jobId: number; message: string; stack?: string; reported: boolean }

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
  | {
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
      /** the answer to a `check`: how long the collection took (ms) */
      collectMs?: number
    }
  | { type: "finished"; id: number; timings: WorkerTimings }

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
 * is collected in: next to the node data of page queries that ran in the former JS query engine
 * (slim nodes, views, indexes), in a heap of 750 MB, rendering took 2.5 ms a page instead of 2.0 ms
 * in a thread of its own. That thread costs about 55 MB, and handing it the results a little time:
 * with a heap of 220 MB it was the slower way (2.4 instead of 2.1 ms a page). The engine keeps its
 * nodes outside the heap: a worker's heap is mostly what JS resolvers and plugins keep.
 * (GOATLY_RENDER_THREAD=on|off|later: internal, for tests – "later": after the first batch)
 */
const RENDER_THREAD_HEAP_MB = 512
/** the least heap limit (MB) of that thread, when the worker's heap leaves less of its own limit */
const RENDER_THREAD_MIN_MB = 256
/**
 * A worker's engine holds every node of the types its queries filtered or sorted, and nothing
 * evicts them. Its memory ends at 4 GiB (wasm32), where its queries would fail: at this size (MB)
 * the worker drops the engine between two batches and the next queries load what they read (when
 * one batch reads as much: later, see createEngineSizeGuard).
 */
const ENGINE_MAX_MB = 3072

async function main(data: QueryWorkerData) {
  const port = parentPort!
  try {
    const { bootstrapWorker } = await import("../bootstrap")
    const { runGraphQL, pageResultJson } = await import("../query/graphql-runner")
    const { generateHtmlPath, generatePageDataPath } = await import("../utils/paths")
    const { AssetResolver } = await import("./assets")
    const { createRenderer } = await import("./render-worker")
    const { createWorkClock } = await import("./work-clock")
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
    const {
      clearEngineCaches,
      engineHandles,
      engineMemory,
      engineMemorySize,
      onEngineLoad,
      releaseEngine,
    } = await import("../engine")
    const {
      collectGarbage,
      createEngineSizeGuard,
      createHeapGuard,
      heapRatio,
      heapUsedMb,
      releaseForHeap,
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
    await bootstrapWorker({
      directory: data.directory,
      prefixPaths: data.prefixPaths,
      inferenceFile: data.inferenceFile,
      renderer: data.renderer,
      sitePageNodes: data.sitePageNodes,
      cacheRun: data.cacheRun,
    })
    const control = data.control ? new Int32Array(data.control) : undefined
    // this thread's heap in use (MB) – without the engine's memory, which Bun counts in its heap
    // (see bunHeapBytes): the pool counts that beside
    const engineInHeap = () => (RUNTIME === "bun" ? engineMemorySize() : 0)
    const usedMb = () => heapUsedMb(RUNTIME, engineInHeap())
    /** the heap (MB) this worker measures itself against: the budget it was given, if any */
    const budget = () =>
      (control && Atomics.load(control, WorkerControl.BUDGET)) || data.heapBudgetMb
    // (only without a budget – on Bun the statistics walk the whole heap)
    const v8 = await import("node:v8")
    let limitMb: number | undefined
    const heapLimitMb = () => (limitMb ??= v8.getHeapStatistics().heap_size_limit / 1048576)
    /**
     * publishes the heap in use and the engine's memory (the adaptive pool sizes budgets, counts
     * what the workers hold and picks workers by them)
     */
    const publish = (aheadBytes = 0) => {
      if (!control) return
      Atomics.store(control, WorkerControl.HEAP, Math.round(usedMb()))
      Atomics.store(control, WorkerControl.ENGINE, Math.round(engineMemorySize() / 1048576))
      Atomics.store(control, WorkerControl.AHEAD, Math.round(aheadBytes / 1048576))
      Atomics.add(control, WorkerControl.BEAT, 1)
    }
    // (also while the engine loads the nodes of a type: one call that takes most of what a worker
    // holds – the pool would see the free memory go and no worker's grow – with what the load
    // will still take: the pool stops a worker while that helps)
    if (control) onEngineLoad(publish)
    /** how often this worker dropped its engine (see dropEngine) */
    let engineDrops = 0
    /**
     * Drops the engine instance and returns its memory (a WebAssembly memory never shrinks: it
     * goes with the instance, at a full collection) – the next query loads its nodes again. Not
     * while a query runs.
     */
    const dropEngine = () => {
      if (!releaseEngine()) return false
      collectGarbage()
      engineDrops++
      publish()
      return true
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
          usedMb() - bufferedBytes / 1048576 >= RENDER_THREAD_HEAP_MB))
    /** undefined: the thread could not be started – this worker renders, as without one */
    const startRenderThreadFor = async (options: RendererOptions) => {
      const heapMb = Math.round(usedMb())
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
    // used heap / heap limit (/ budget when it has one). The engine's memory is not in it: it holds
    // the nodes the queries read – nothing to drop for a budget, the next query would load them
    // again. The pool sets that memory aside (see memory-governor.ts; a fixed pool: in its plan).
    const ratio = () => heapRatio(budget(), RUNTIME, undefined, engineInHeap())
    // (milliseconds since the epoch: the main thread merges the spans of all workers)
    const clock = () => performance.timeOrigin + performance.now()
    /** where this worker's time goes (see WorkerTimings) */
    const work = createWorkClock({ epoch: clock, now: () => performance.now(), cpu: threadCpuMs })
    // V8's own collections: the time they take (see WorkSpan), and the heap in use (MB) after one
    // of the old generation – at most that much is live, which the guard would otherwise force a
    // collection to learn
    let collectedMb: number | undefined
    /**
     * publishes the heap (MB) right after a collection of the old generation: at most that much is
     * live – and how much of it is not results kept for rendering (the pool lets a worker buffer
     * results on top of that)
     */
    const publishLive = (mb: number) => {
      if (!control) return
      Atomics.store(control, WorkerControl.LIVE, Math.round(mb))
      Atomics.store(
        control,
        WorkerControl.OWN,
        Math.max(0, Math.round(mb - bufferedBytes / 1048576)),
      )
    }
    const gcWatch = watchGarbageCollections(({ start, ms, major }) => {
      work.collected(start, ms)
      if (!major) return
      collectedMb = usedMb()
      // (the adaptive pool sizes what a worker needs by its live heap: a heap far below its
      // budget is never checked by the guard, V8's own collections tell)
      publishLive(collectedMb)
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
      release(rule) {
        const dropped = releaseForHeap(rule, {
          handles: engineHandles(),
          dropEngine: releaseEngine,
          clearEngineCaches,
          releaseCaches,
          trimStore: () => getDataStore().trimCache?.(),
        })
        if (dropped) engineDrops++
      },
    })

    /** drops the engine between two batches once it is too large */
    const checkEngineSize = createEngineSizeGuard(ENGINE_MAX_MB * 1048576)
    /** the collections the pool asked for before this worker waited for its heap, and their time */
    const asked = { count: 0, ms: 0 }
    /** what the guard measured against at its last check */
    let guardBudget = measuredAgainst()
    /**
     * Checks the heap after a batch (see createHeapGuard) against the current budget: what the
     * guard knows about the heap follows a budget the adaptive pool changed (a lower one applies
     * with this check)
     */
    const checkHeap = () => {
      const now = measuredAgainst()
      if (now && guardBudget && now !== guardBudget) guard.rescale(guardBudget / now)
      guardBudget = now
      const checks = guard.checks
      guard.afterBatch()
      timings.guard = { ms: guard.forcedMs + asked.ms, releases: guard.releases }
      // (the live heap, right after a check: the adaptive pool sizes what a worker needs by it)
      if (guard.checks !== checks) publishLive(usedMb())
      // (nothing else evicts the nodes of the types a worker's queries read)
      checkEngineSize(engineMemorySize(), dropEngine)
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
      let resultData: string | undefined
      let error: QueryError | undefined
      const deps = new QueryDependencies()
      if (query) {
        if (deferrals.skip(index!)) {
          out.deferred.push(page.path)
          return undefined
        }
        const start = deferrals.start()
        // (the engine failing – it trapped, and is restarted with the next query – fails this
        // page's query, not the worker's batch)
        const res = await runGraphQL(query, { ...page, ...page.context }, page.path, deps, {
          // (only serialized: the engine writes the JSON)
          json: true,
        }).catch((e: unknown) => ({
          errors: [{ message: e instanceof Error ? e.message : String(e) }],
          json: undefined,
          failed: true,
        }))
        if (!("failed" in res) && deferrals.missed(start, index!)) {
          out.deferred.push(page.path)
          return undefined
        }
        if (res.errors?.length) {
          error = {
            pagePath: page.path,
            message: res.errors.map((e) => e.message).join("\n"),
          }
        }
        resultData = res.json
      }
      if (error) out.errors.push(error)
      const resultJson = pageResultJson(resultData, page.context)
      const resultHash = hashString(resultJson)
      const { n, c } = serializeDependencies(deps, nodeTypeOf)
      out.queries.push([page.path, resultHash, n, c])
      return { page, resultHash, resultJson }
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

    const reply = (id: number, result: Partial<Extract<FromWorker, { type: "batch" }>> = {}) =>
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

    async function handle(msg: ToWorker) {
      if (msg.type === "query") {
        if (msg.check) {
          // (a worker that waits allocates nothing, so nothing collects its garbage – and the
          // guard's check only collects a heap that fills its budget)
          const start = performance.now()
          collectGarbage(false)
          const collectMs = performance.now() - start
          asked.count++
          asked.ms += collectMs
          timings.guard = { ms: guard.forcedMs + asked.ms, releases: guard.releases }
          publishLive(usedMb())
          publish()
          // (no pages: nothing was rendered, nothing is to be counted)
          reply(msg.id, { buffered: true, collectMs })
          return
        }
        if (msg.release) dropEngine()
        const out = queryOutput()
        const querying = work.begin(timings.query)
        // (QUERY_CONCURRENCY at a time: each running query holds its result and the nodes it read)
        const ran: Array<Item | undefined> = Array.from({ length: msg.items.length })
        try {
          let next = 0
          const runNext = async () => {
            while (next < msg.items.length) {
              const i = next++
              const item = msg.items[i]!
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
            Array.from(
              { length: Math.min(msg.serial ? 1 : QUERY_CONCURRENCY, msg.items.length) },
              runNext,
            ),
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
          reply(msg.id, { bytes, ...outputOf(out), render: result })
          return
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
        reply(msg.id, { buffered: true, bytes, ...outputOf(out) })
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
        return
      }
      if (msg.type === "flush") {
        // a chunk at a time (not the whole buffer): its results are released once rendered
        const items: Item[] = []
        for (const pagePath of msg.paths) {
          const item = buffered.get(pagePath)
          if (!item) continue
          buffered.delete(pagePath)
          bufferedBytes -= itemBytes(item)
          items.push(item)
        }
        const out = queryOutput()
        const result = await render(items, out)
        checkHeap()
        reply(msg.id, { ...outputOf(out), render: result })
        return
      }
      if (msg.type === "finish") {
        {
          const m = engineMemory()
          // (Bun counts the engine's memory in V8's statistics, see bunHeapBytes, and walks the
          // whole heap for them: the heap in use as the pool counts it)
          const heapText = () => {
            const h = v8.getHeapStatistics()
            return `heap ${(h.total_heap_size / 1048576).toFixed(0)} MB, used ${(h.used_heap_size / 1048576).toFixed(0)} MB (peak malloced ${(h.peak_malloced_memory / 1048576).toFixed(0)} MB, external ${(h.external_memory / 1048576).toFixed(0)} MB)`
          }
          const heap = RUNTIME === "bun" ? `heap in use ${usedMb().toFixed(0)} MB` : heapText()
          reporter.verbose(
            `query worker ${data.workerId}: engine ${(m.memory / 1048576).toFixed(0)} MB (${(m.allocated / 1048576).toFixed(0)} MB in use, ${m.nodes} nodes${engineDrops ? `, dropped ${engineDrops} time(s)` : ""}), ${heap}`,
          )
        }
        await renderThread?.close()
        // keep expensive plugin results (e.g. remark ASTs/HTML) for the next build
        persistCaches()
        finishCaches()
        gcWatch.close()
        if (guard.checks || asked.count) {
          const budgetText = budget()
            ? ` (budget ${data.heapBudgetMb && data.heapBudgetMb !== budget() ? `${data.heapBudgetMb} → ` : ""}${budget()} MB)`
            : ""
          const skipped = guard.skipped
            ? `, ${guard.skipped} left out (they had taken their share of its time)`
            : ""
          reporter.verbose(
            `query worker ${data.workerId} ${guard.releases ? `dropped its caches ${guard.releases} time(s): its heap was full` : "checked its heap"}${budgetText} – ${guard.checks} forced collection(s), ${(guard.forcedMs / 1000).toFixed(3)}s${skipped}${asked.count ? `; ${asked.count} more before it waited for its heap, ${(asked.ms / 1000).toFixed(3)}s` : ""}`,
          )
        }
        port.postMessage({ type: "finished", id: msg.id, timings } satisfies FromWorker)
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
