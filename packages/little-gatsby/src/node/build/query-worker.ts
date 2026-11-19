import fs from "node:fs"
import { performance } from "node:perf_hooks"
import { isMainThread, parentPort, workerData } from "node:worker_threads"
import type { Page } from "../types"
import type { Manifest } from "./assets"
import type { RendererOptions, RenderTask } from "./render-worker"
import type { RendererDescriptor } from "../renderer"

/** buffered pages are rendered (and reported to the main thread) in chunks of this size */
const RENDER_CHUNK = 250

export interface QueryWorkerData {
  __littleGatsbyQueryWorker: true
  directory: string
  prefixPaths?: boolean
  workerId: number
  componentQueries: Record<string, string>
  /** inference results of the main thread (workers skip scanning all nodes) */
  inferenceFile?: string
  /** the main thread's resolved renderer (`null`: the built-in one) */
  renderer: RendererDescriptor | null
}

export interface WorkerRenderJob {
  renderer: RendererOptions
  manifest: Manifest
  root: string
  base: string
  pagePrefix: string
  publicDir: string
  ssrHash: string
  previous: { ssrHash: string; pages: Record<string, string> } | null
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

/** a page whose query has to run (`resultHash` unset) or whose cached result is still valid */
export interface WorkItem {
  page: Page
  resultHash?: string
}

/** [pagePath, resultHash, node ids, connection types] of a query that ran */
export type QueryRecord = [string, string, string[], string[]]

export type QueryError = { pagePath: string; message: string }

/** messages main → worker */
export type ToWorker =
  | { type: "query"; id: number; items: WorkItem[] }
  | { type: "render"; job: WorkerRenderJob }
  | { type: "finish" }

/** messages worker → main */
export type FromWorker =
  | { type: "ready" }
  | { type: "error"; error: string }
  | {
      type: "batch"
      id?: number
      /** number of work items handled */
      handled: number
      /** the queries that ran (with their dependencies) */
      queries: QueryRecord[]
      queryErrors: QueryError[]
      render: WorkerRenderResult
    }
  | { type: "finished"; timings: WorkerTimings }

/**
 * Query worker (parallel query running): loads the datastore (e.g. the logfile store's index), runs
 * page queries (recording their data dependencies) and – as soon as the main thread sent the
 * renderer config – renders each batch right after querying it. Query results therefore never
 * accumulate for the whole site. Pages with a still valid query result (incremental builds) are
 * rendered from their existing page-data.json when their HTML is outdated.
 */
async function main(data: QueryWorkerData) {
  const port = parentPort!
  try {
    const { bootstrapWorker } = await import("../bootstrap")
    const { runGraphQL } = await import("../query/graphql-runner")
    const { generateHtmlPath, generatePageDataPath } = await import("../utils/paths")
    const { AssetResolver } = await import("./assets")
    const { createRenderer } = await import("./render-worker")
    const { persistCaches } = await import("../cache")
    const { nodeTypeOf } = await import("../datastore")
    const { QueryDependencies } = await import("../query/dependencies")
    const { hashString, htmlDigest, readCachedResult, serializeDependencies } =
      await import("./incremental")
    await bootstrapWorker({
      directory: data.directory,
      prefixPaths: data.prefixPaths,
      workerId: data.workerId,
      inferenceFile: data.inferenceFile,
      renderer: data.renderer,
    })

    type Item = { page: Page; resultHash: string; resultJson?: string }
    let job: WorkerRenderJob | undefined
    let renderer: Awaited<ReturnType<typeof createRenderer>> | undefined
    let assets: InstanceType<typeof AssetResolver> | undefined
    /** results waiting for the renderer bundle (`resultJson` unset: cached result) */
    let buffered: Item[] = []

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

    async function runQuery(page: Page, queries: QueryRecord[], errors: QueryError[]) {
      const query = data.componentQueries[page.componentPath]
      let resultData: unknown
      const deps = new QueryDependencies()
      if (query) {
        const res = await runGraphQL(query, { ...page, ...page.context }, page.path, deps)
        if (res.errors?.length) {
          errors.push({
            pagePath: page.path,
            message: res.errors.map((e) => e.message).join("\n"),
          })
        }
        resultData = res.data
      }
      const resultJson = JSON.stringify({ data: resultData, pageContext: page.context })
      const resultHash = hashString(resultJson)
      const { n, c } = serializeDependencies(deps, nodeTypeOf)
      queries.push([page.path, resultHash, n, c])
      return { page, resultHash, resultJson }
    }

    async function render(
      items: Item[],
      queries: QueryRecord[],
      errors: QueryError[],
    ): Promise<WorkerRenderResult> {
      const out = emptyResult()
      if (!job || !renderer || !assets || !items.length) return out
      const start = clock()
      /** queries that ran after all (missing cached results) count as query time */
      let queryMs = 0
      const tasks: RenderTask[] = []
      for (let item of items) {
        const { page } = item
        const htmlFile = generateHtmlPath(job.publicDir, page.path)
        const pageDataFile = generatePageDataPath(job.publicDir, page.path)
        let digest = htmlDigest(page, item.resultHash)
        if (
          job.previous?.ssrHash === job.ssrHash &&
          job.previous.pages[page.path] === digest &&
          fs.existsSync(htmlFile) &&
          fs.existsSync(pageDataFile)
        ) {
          out.digests[page.path] = digest
          out.skipped++
          continue
        }
        let resultJson = item.resultJson ?? readCachedResult(job.publicDir, page.path)
        if (resultJson === undefined) {
          // the cached result is gone: run the query after all
          const t = clock()
          item = await runQuery(page, queries, errors)
          const tEnd = clock()
          track(timings.query, t, tEnd)
          queryMs += tEnd - t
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
        })
      }
      for (let i = 0; i < tasks.length; i += 64) {
        const res = await renderer.renderBatch(tasks.slice(i, i + 64))
        out.rendered += res.rendered
        out.errors.push(...res.errors)
      }
      const end = clock()
      track(timings.render, start, end, end - start - queryMs)
      return out
    }

    async function handle(msg: ToWorker) {
      if (msg.type === "query") {
        const errors: QueryError[] = []
        const queries: QueryRecord[] = []
        const tQuery = clock()
        const items: Item[] = await Promise.all(
          msg.items.map((item) =>
            item.resultHash !== undefined
              ? { page: item.page, resultHash: item.resultHash }
              : runQuery(item.page, queries, errors),
          ),
        )
        if (queries.length) track(timings.query, tQuery)
        let result = emptyResult()
        if (job) result = await render(items, queries, errors)
        else buffered.push(...items)
        port.postMessage({
          type: "batch",
          id: msg.id,
          handled: msg.items.length,
          queries,
          queryErrors: errors,
          render: result,
        } satisfies FromWorker)
        return
      }
      if (msg.type === "render") {
        const tSetup = clock()
        job = msg.job
        assets = new AssetResolver(job.manifest, job.root, job.base)
        renderer = await createRenderer(job.renderer)
        track(timings.render, tSetup)
        const pending = buffered
        buffered = []
        // in chunks: the main thread's progress moves (and fewer results are in flight)
        for (let i = 0; i < pending.length; i += RENDER_CHUNK) {
          const errors: QueryError[] = []
          const queries: QueryRecord[] = []
          const result = await render(pending.slice(i, i + RENDER_CHUNK), queries, errors)
          port.postMessage({
            type: "batch",
            handled: 0,
            queries,
            queryErrors: errors,
            render: result,
          } satisfies FromWorker)
        }
        return
      }
      if (msg.type === "finish") {
        // keep expensive plugin results (e.g. remark ASTs/HTML) for the next build
        persistCaches()
        port.postMessage({ type: "finished", timings } satisfies FromWorker)
      }
    }

    // messages are processed strictly in order (a render config arriving mid-batch waits for it)
    let queue: Promise<void> = Promise.resolve()
    port.on("message", (msg: ToWorker) => {
      queue = queue.then(() =>
        handle(msg).catch((e) => {
          const error = {
            pagePath: "(worker)",
            message: (e as Error)?.message ?? String(e),
            stack: (e as Error)?.stack,
          }
          port.postMessage({
            type: "batch",
            id: msg.type === "query" ? msg.id : undefined,
            handled: msg.type === "query" ? msg.items.length : 0,
            queries: [],
            queryErrors: [],
            render: { ...emptyResult(), errors: [error] },
          } satisfies FromWorker)
          if (msg.type === "finish")
            port.postMessage({ type: "finished", timings } satisfies FromWorker)
        }),
      )
    })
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
