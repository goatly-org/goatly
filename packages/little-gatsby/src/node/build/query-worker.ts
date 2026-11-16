import { createHash } from "node:crypto"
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

/** messages main → worker */
export type ToWorker =
  | { type: "query"; id: number; pages: Page[] }
  | { type: "render"; job: WorkerRenderJob }
  | { type: "finish" }

/** messages worker → main */
export type FromWorker =
  | { type: "ready" }
  | { type: "error"; error: string }
  | {
      type: "batch"
      id?: number
      queried: number
      queryErrors: Array<{ pagePath: string; message: string }>
      render: WorkerRenderResult
    }
  | { type: "finished" }

function hashString(s: string) {
  return createHash("sha1").update(s).digest("hex").slice(0, 16)
}

/**
 * Query worker (parallel query running): rebuilds the data layer from the node snapshot, runs
 * page queries and – as soon as the main thread sent the renderer config – renders each batch
 * right after querying it. Query results therefore never accumulate for the whole site.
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
    await bootstrapWorker({
      directory: data.directory,
      prefixPaths: data.prefixPaths,
      workerId: data.workerId,
    })

    let job: WorkerRenderJob | undefined
    let renderer: Awaited<ReturnType<typeof createRenderer>> | undefined
    let assets: InstanceType<typeof AssetResolver> | undefined
    /** query results waiting for the renderer bundle */
    let buffered: Array<{ page: Page; resultJson: string }> = []

    const emptyResult = (): WorkerRenderResult => ({
      rendered: 0,
      skipped: 0,
      digests: {},
      partytownPages: [],
      errors: [],
    })

    let previousPartytown = new Set<string>()

    async function render(
      items: Array<{ page: Page; resultJson: string }>,
    ): Promise<WorkerRenderResult> {
      const out = emptyResult()
      if (!job || !renderer || !assets) return out
      const tasks: RenderTask[] = []
      for (const { page, resultJson } of items) {
        const slicesMap = { ...job.defaultSlicesMap, ...page.slices }
        const htmlFile = generateHtmlPath(job.publicDir, page.path)
        const pageDataFile = generatePageDataPath(job.publicDir, page.path)
        const digest = hashString(
          `${page.componentChunkName}|${page.matchPath ?? ""}|${resultJson}|${JSON.stringify(slicesMap)}`,
        )
        out.digests[page.path] = digest
        if (
          job.previous?.ssrHash === job.ssrHash &&
          job.previous.pages[page.path] === digest &&
          fs.existsSync(htmlFile) &&
          fs.existsSync(pageDataFile)
        ) {
          out.skipped++
          // unchanged pages keep using Partytown if they did before
          if (previousPartytown.has(page.path)) out.partytownPages.push(page.path)
          continue
        }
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
        const queryErrors: Array<{ pagePath: string; message: string }> = []
        const items = await Promise.all(
          msg.pages.map(async (page) => {
            const query = data.componentQueries[page.componentPath]
            let resultData: unknown
            if (query) {
              const res = await runGraphQL(query, { ...page, ...page.context }, page.path)
              if (res.errors?.length) {
                queryErrors.push({
                  pagePath: page.path,
                  message: res.errors.map((e) => e.message).join("\n"),
                })
              }
              resultData = res.data
            }
            return {
              page,
              resultJson: JSON.stringify({ data: resultData, pageContext: page.context }),
            }
          }),
        )
        let result = emptyResult()
        if (job) result = await render(items)
        else buffered.push(...items)
        port.postMessage({
          type: "batch",
          id: msg.id,
          queried: msg.pages.length,
          queryErrors,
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
        const result = await render(pending)
        port.postMessage({
          type: "batch",
          queried: 0,
          queryErrors: [],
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
            queried: msg.type === "query" ? msg.pages.length : 0,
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
