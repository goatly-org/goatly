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
  previous: { ssrHash: string; pages: Record<string, string> } | null
}

export interface WorkerRenderResult {
  rendered: number
  skipped: number
  digests: Record<string, string>
  errors: Array<{ pagePath: string; message: string; stack?: string }>
}

function hashString(s: string) {
  return createHash("sha1").update(s).digest("hex").slice(0, 16)
}

async function main(data: QueryWorkerData) {
  const port = parentPort!
  try {
    const { bootstrapWorker } = await import("../bootstrap")
    const { runGraphQL } = await import("../query/graphql-runner")
    const { generateHtmlPath, generatePageDataPath } = await import("../utils/paths")
    const { AssetResolver } = await import("./assets")
    const { createRenderer } = await import("./render-worker")
    const { releaseCaches } = await import("../cache")
    const { getDataStore } = await import("../datastore")
    const { clearQueryEngineCaches } = await import("../schema/query-engine")
    const { clearDocumentCache } = await import("../query/graphql-runner")
    await bootstrapWorker({
      directory: data.directory,
      prefixPaths: data.prefixPaths,
      workerId: data.workerId,
    })
    const results = new Map<string, { page: Page; resultJson: string }>()

    port.on("message", async (msg: any) => {
      if (msg.type === "query") {
        const errors: Array<{ pagePath: string; message: string }> = []
        await Promise.all(
          (msg.pages as Page[]).map(async (page) => {
            const query = data.componentQueries[page.componentPath]
            let resultData: unknown
            if (query) {
              const res = await runGraphQL(query, { ...page, ...page.context }, page.path)
              if (res.errors?.length)
                errors.push({
                  pagePath: page.path,
                  message: res.errors.map((e) => e.message).join("\n"),
                })
              resultData = res.data
            }
            results.set(page.path, {
              page,
              resultJson: JSON.stringify({ data: resultData, pageContext: page.context }),
            })
          }),
        )
        port.postMessage({ type: "queried", id: msg.id, count: msg.pages.length, errors })
        return
      }
      if (msg.type === "render") {
        const job = msg.job as WorkerRenderJob
        const out: WorkerRenderResult = { rendered: 0, skipped: 0, digests: {}, errors: [] }
        // The data layer is not needed for rendering: persist plugin caches and free the memory
        // (a smaller heap makes React SSR noticeably faster – less GC work).
        const debug = process.env.LITTLE_GATSBY_DEBUG_TIMINGS
        let t = performance.now()
        const lap = (label: string) => {
          if (!debug) return
          const now = performance.now()
          console.log(`[worker ${data.workerId}] ${label}: ${((now - t) / 1000).toFixed(2)}s`)
          t = now
        }
        try {
          releaseCaches()
          port.postMessage({ type: "caches-persisted" })
          lap("persist+release caches")
          clearQueryEngineCaches()
          clearDocumentCache()
          await getDataStore().clear()
          lap("clear data layer")
        } catch {}
        try {
          const assets = new AssetResolver(job.manifest, job.root, job.base)
          const tasks: RenderTask[] = []
          for (const { page, resultJson } of results.values()) {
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
          lap("prepare tasks")
          const renderer = await createRenderer(job.renderer)
          lap("load renderer")
          for (let i = 0; i < tasks.length; i += 64) {
            const res = await renderer.renderBatch(tasks.slice(i, i + 64))
            out.rendered += res.rendered
            out.errors.push(...res.errors)
            port.postMessage({ type: "progress", rendered: res.rendered })
          }
          lap(`render ${tasks.length} pages`)
        } catch (e) {
          out.errors.push({
            pagePath: "(worker)",
            message: (e as Error)?.message ?? String(e),
            stack: (e as Error)?.stack,
          })
        }
        port.postMessage({ type: "rendered", id: msg.id, result: out })
      }
    })
    port.postMessage({ type: "ready" })
  } catch (e) {
    port.postMessage({ type: "error", error: (e as Error)?.stack ?? String(e) })
  }
}

if (!isMainThread && parentPort && workerData?.__littleGatsbyQueryWorker) {
  void main(workerData as QueryWorkerData)
}
