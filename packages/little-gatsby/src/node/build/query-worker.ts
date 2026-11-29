import { performance } from "node:perf_hooks"
import { isMainThread, parentPort, workerData } from "node:worker_threads"
import type { Page } from "../types"
import type { Manifest } from "./assets"
import type { RendererOptions, RenderTask } from "./render-worker"
import type { RendererDescriptor } from "../renderer"
import type { CacheLayout } from "../cache-layout"
import { WorkerControl } from "./memory-governor"
import type { WasmWorkerOptions } from "../wasm-data/host"
import type { JobInput, JobPlugin } from "../actions/jobs"

export interface QueryWorkerData {
  __littleGatsbyQueryWorker: true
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
  /** the main thread's cache layout */
  cacheLayout?: CacheLayout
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
}

/** where a worker's time went: page queries and rendering (incl. loading the renderer) */
export interface WorkerTimings {
  query: WorkSpan
  render: WorkSpan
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
  | { type: "query"; id: number; items: WorkItem[] }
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
 * when its heap fills up (createHeapGuard).
 */
/** pages and characters of page data rendered at a time (cached results are read per chunk, too) */
const RENDER_CHUNK = 64
const RENDER_CHUNK_CHARS = 8 * 1024 * 1024
/** page queries of a batch running at a time (Gatsby: 4) */
const QUERY_CONCURRENCY = 8

async function main(data: QueryWorkerData) {
  const port = parentPort!
  try {
    const { bootstrapWorker } = await import("../bootstrap")
    const { runGraphQL } = await import("../query/graphql-runner")
    const { generateHtmlPath, generatePageDataPath } = await import("../utils/paths")
    const { AssetResolver } = await import("./assets")
    const { createRenderer } = await import("./render-worker")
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
    const { createHeapGuard, heapRatio, heapUsedMb } = await import("../utils/memory")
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
      cacheLayout: data.cacheLayout,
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
    let renderer: Awaited<ReturnType<typeof createRenderer>> | undefined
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
    // under memory pressure: drop what is only kept for reuse, then collect garbage
    const guard = createHeapGuard({
      ratio,
      release() {
        clearQueryEngineCaches()
        releaseCaches()
        getDataStore().trimCache?.()
      },
    })

    /** the budget the guard measured against at its last check (or rebase) */
    let guardBudget = budget()
    /**
     * Checks the heap after a batch (see createHeapGuard) against the current budget: a budget cut
     * by the adaptive pool – also step by step – is checked at once; the slim nodes follow it, too
     */
    const checkHeap = () => {
      const now = budget()
      let rebased = false
      if (now !== undefined && guardBudget !== undefined && now < 0.9 * guardBudget) {
        guard.rebase()
        rebased = true
      }
      const forSlim = now ?? heapLimitMb()
      if (Math.abs(forSlim - slimFor) >= 0.25 * slimFor) setSlimNodesHeap((slimFor = forSlim))
      const checks = guard.checks
      guard.afterBatch()
      const checked = guard.checks !== checks
      if (rebased || checked || (now ?? 0) > (guardBudget ?? 0)) guardBudget = now
      if (control && checked) Atomics.store(control, WorkerControl.LIVE, Math.round(heapUsedMb()))
      publish()
    }

    // (milliseconds since the epoch: the main thread merges the spans of all workers)
    const clock = () => performance.timeOrigin + performance.now()
    const emptySpan = (): WorkSpan => ({ ms: 0, start: Infinity, end: -Infinity })
    const timings: WorkerTimings = { query: emptySpan(), render: emptySpan() }
    const track = (span: WorkSpan, start: number, end = clock(), ms = end - start) => {
      span.ms += ms
      span.start = Math.min(span.start, start)
      span.end = Math.max(span.end, end)
    }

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
      const start = clock()
      /** queries that ran after all (missing cached results) count as query time */
      let queryMs = 0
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
        publish()
        out.rendered += res.rendered
        out.errors.push(...res.errors)
      }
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
          const t = clock()
          const ran = await runQuery(page, queryOut)
          const tEnd = clock()
          track(timings.query, t, tEnd)
          queryMs += tEnd - t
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
      const end = clock()
      track(timings.render, start, end, end - start - queryMs)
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
        const out = queryOutput()
        const tQuery = clock()
        // (QUERY_CONCURRENCY at a time: each running query holds its result and the nodes it read)
        const ran: Array<Item | undefined> = Array.from({ length: msg.items.length })
        // the pages the WASM data side answers (a batch per call), before the others
        const done =
          wasm && wasmModule ? await runWasm(wasm, wasmModule, msg.items, ran, out) : undefined
        let next = 0
        const runNext = async () => {
          while (next < msg.items.length) {
            const i = next++
            if (done?.has(i)) continue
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
          Array.from({ length: Math.min(QUERY_CONCURRENCY, msg.items.length) }, runNext),
        )
        const items = ran.filter((item) => item !== undefined)
        if (out.queries.length || out.deferred.length) track(timings.query, tQuery)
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
        const tSetup = clock()
        job = msg.job
        // (a directory maker belongs to one job's public directory)
        dirs = undefined
        try {
          assets = new AssetResolver(job.manifest, job.root, job.base)
          renderer = await createRenderer(job.renderer)
          dirs = createDirectoryMaker(job.publicDir)
        } catch (e) {
          // (reported for each page this worker gets – they are not built)
          setupError = e instanceof Error ? e : new Error(String(e))
        }
        track(timings.render, tSetup)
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
        // (no more batches: its buffers in the shared memory are freed now)
        wasm?.detach()
        // keep expensive plugin results (e.g. remark ASTs/HTML) for the next build
        persistCaches()
        finishCaches()
        if (guard.releases)
          reporter.verbose(
            `query worker ${data.workerId} dropped its caches ${guard.releases} time(s): its heap was full${budget() ? ` (budget ${data.heapBudgetMb && data.heapBudgetMb !== budget() ? `${data.heapBudgetMb} → ` : ""}${budget()} MB)` : ""}`,
          )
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

if (!isMainThread && parentPort && workerData?.__littleGatsbyQueryWorker) {
  void main(workerData as QueryWorkerData)
}
