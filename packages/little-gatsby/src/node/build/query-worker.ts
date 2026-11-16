import fs from "node:fs"
import { isMainThread, parentPort, workerData } from "node:worker_threads"
import type { Page } from "../types"
import type { Manifest } from "./assets"
import type { RendererOptions, RenderTask } from "./render-worker"

export interface QueryWorkerData {
  __littleGatsbyQueryWorker: true
  directory: string
  prefixPaths?: boolean
  workerId: number
  componentQueries: Record<string, string>
  /** inference results of the main thread (workers skip scanning all nodes) */
  inferenceFile?: string
}

export interface WorkerRenderJob {
  renderer: RendererOptions
  manifest: Manifest
  root: string
  base: string
  pagePrefix: string
  publicDir: string
  defaultSlicesMap: Record<string, string>
  sliceComponents: string[]
  ssrHash: string
  previous: { ssrHash: string; pages: Record<string, string>; partytown?: string[] } | null
}

export interface WorkerRenderResult {
  rendered: number
  skipped: number
  digests: Record<string, string>
  /** pages that used off-main-thread (Partytown) scripts */
  partytownPages: string[]
  errors: Array<{ pagePath: string; message: string; stack?: string }>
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
  | { type: "finished" }

/**
 * Query worker (parallel query running): rebuilds the data layer from the node snapshot, runs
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
    const { getNode } = await import("../datastore")
    const { QueryDependencies } = await import("../query/dependencies")
    const { hashString, htmlDigest, readCachedResult, serializeDependencies } =
      await import("./incremental")
    await bootstrapWorker({
      directory: data.directory,
      prefixPaths: data.prefixPaths,
      workerId: data.workerId,
      inferenceFile: data.inferenceFile,
    })

    type Item = { page: Page; resultHash: string; resultJson?: string }
    let job: WorkerRenderJob | undefined
    let renderer: Awaited<ReturnType<typeof createRenderer>> | undefined
    let assets: InstanceType<typeof AssetResolver> | undefined
    /** results waiting for the renderer bundle (`resultJson` unset: cached result) */
    let buffered: Item[] = []
    let previousPartytown = new Set<string>()

    const emptyResult = (): WorkerRenderResult => ({
      rendered: 0,
      skipped: 0,
      digests: {},
      partytownPages: [],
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
      const { n, c } = serializeDependencies(deps, (id) => getNode(id)?.internal.type)
      queries.push([page.path, resultHash, n, c])
      return { page, resultHash, resultJson }
    }

    async function render(
      items: Item[],
      queries: QueryRecord[],
      errors: QueryError[],
    ): Promise<WorkerRenderResult> {
      const out = emptyResult()
      if (!job || !renderer || !assets) return out
      const tasks: RenderTask[] = []
      for (let item of items) {
        const { page } = item
        const slicesMap = { ...job.defaultSlicesMap, ...page.slices }
        const htmlFile = generateHtmlPath(job.publicDir, page.path)
        const pageDataFile = generatePageDataPath(job.publicDir, page.path)
        let digest = htmlDigest(page, slicesMap, item.resultHash)
        if (
          job.previous?.ssrHash === job.ssrHash &&
          job.previous.pages[page.path] === digest &&
          fs.existsSync(htmlFile) &&
          fs.existsSync(pageDataFile)
        ) {
          out.digests[page.path] = digest
          out.skipped++
          // unchanged pages keep using Partytown if they did before
          if (previousPartytown.has(page.path)) out.partytownPages.push(page.path)
          continue
        }
        let resultJson = item.resultJson ?? readCachedResult(job.publicDir, page.path)
        if (resultJson === undefined) {
          // the cached result is gone: run the query after all
          item = await runQuery(page, queries, errors)
          resultJson = item.resultJson!
          digest = htmlDigest(page, slicesMap, item.resultHash)
        }
        out.digests[page.path] = digest
        const fixed = page.path === "/" ? "index" : page.path.replace(/^\/|\/$/g, "")
        tasks.push({
          pagePath: page.path,
          componentChunkName: page.componentChunkName,
          matchPath: page.matchPath,
          resultJson,
          slicesMap,
          assets: assets.forComponents([page.componentPath, ...job.sliceComponents]),
          pageDataUrl: `${job.pagePrefix}/page-data/${fixed}/page-data.json`,
          htmlFile,
          pageDataFile,
        })
      }
      for (let i = 0; i < tasks.length; i += 64) {
        const res = await renderer.renderBatch(tasks.slice(i, i + 64))
        out.rendered += res.rendered
        out.errors.push(...res.errors)
        out.partytownPages.push(...res.partytownPages)
      }
      return out
    }

    async function handle(msg: ToWorker) {
      if (msg.type === "query") {
        const errors: QueryError[] = []
        const queries: QueryRecord[] = []
        const items: Item[] = await Promise.all(
          msg.items.map((item) =>
            item.resultHash !== undefined
              ? { page: item.page, resultHash: item.resultHash }
              : runQuery(item.page, queries, errors),
          ),
        )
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
        job = msg.job
        previousPartytown = new Set(job.previous?.partytown ?? [])
        assets = new AssetResolver(job.manifest, job.root, job.base)
        renderer = await createRenderer(job.renderer)
        const pending = buffered
        buffered = []
        const errors: QueryError[] = []
        const queries: QueryRecord[] = []
        const result = await render(pending, queries, errors)
        port.postMessage({
          type: "batch",
          handled: 0,
          queries,
          queryErrors: errors,
          render: result,
        } satisfies FromWorker)
        return
      }
      if (msg.type === "finish") {
        // keep expensive plugin results (e.g. remark ASTs/HTML) for the next build
        persistCaches()
        port.postMessage({ type: "finished" } satisfies FromWorker)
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
          if (msg.type === "finish") port.postMessage({ type: "finished" } satisfies FromWorker)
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
