import { Worker } from "node:worker_threads"
import { fileURLToPath } from "node:url"
import path from "node:path"
import type { Page } from "../types"
import type {
  FromWorker,
  QueryWorkerData,
  ToWorker,
  WorkerRenderJob,
  WorkerRenderResult,
} from "./query-worker"

const workerFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "query-worker.js")
const QUERY_BATCH = 50

export interface QueryWorkersRunResult {
  queryErrors: Array<{ pagePath: string; message: string }>
  render: WorkerRenderResult
}

export interface QueryWorkers {
  size: number
  /**
   * Runs all page queries (work stealing in batches) and renders the pages in the same workers.
   * Workers buffer results until `renderJob` resolves (i.e. the bundles are built), afterwards each
   * batch is queried, rendered and written immediately.
   */
  run(
    pages: Page[],
    renderJob: Promise<WorkerRenderJob>,
    progress: { onQueried(n: number): void; onRendered(n: number): void },
  ): Promise<QueryWorkersRunResult>
  close(): Promise<void>
}

/** Spawns query/render workers (parallel query running). */
export function createQueryWorkers(
  count: number,
  data: Omit<QueryWorkerData, "__littleGatsbyQueryWorker" | "workerId">,
): QueryWorkers {
  const workers = Array.from({ length: count }, (_, i) => {
    const worker = new Worker(workerFile, {
      workerData: {
        ...data,
        workerId: i,
        __littleGatsbyQueryWorker: true,
      } satisfies QueryWorkerData,
      env: { ...process.env, NODE_ENV: "production" },
    })
    let onMessage: ((msg: FromWorker) => void) | undefined
    const ready = new Promise<void>((resolve, reject) => {
      worker.on("message", (msg: FromWorker) => {
        if (msg.type === "ready") resolve()
        else if (msg.type === "error")
          reject(new Error(`query worker failed to start:\n${msg.error}`))
        else onMessage?.(msg)
      })
      worker.on("error", reject)
    })
    ready.catch(() => {})
    return {
      worker,
      ready,
      post: (msg: ToWorker) => worker.postMessage(msg),
      setHandler(fn: (msg: FromWorker) => void) {
        onMessage = fn
      },
    }
  })

  return {
    size: count,
    async run(pages, renderJob, progress) {
      await Promise.all(workers.map((w) => w.ready))
      const total: QueryWorkersRunResult = {
        queryErrors: [],
        render: { rendered: 0, skipped: 0, digests: {}, partytownPages: [], errors: [] },
      }
      const merge = (r: WorkerRenderResult) => {
        total.render.rendered += r.rendered
        total.render.skipped += r.skipped
        Object.assign(total.render.digests, r.digests)
        total.render.partytownPages.push(...r.partytownPages)
        total.render.errors.push(...r.errors)
        progress.onRendered(r.rendered + r.skipped)
      }

      let failed: Error | undefined
      const jobReady = renderJob.then(
        (job) => {
          for (const w of workers) w.post({ type: "render", job })
        },
        (e) => {
          failed = e
          throw e
        },
      )

      let next = 0
      let id = 0
      await Promise.all(
        workers.map(
          (w) =>
            new Promise<void>((resolve, reject) => {
              let jobSent = false
              let finishing = false
              void jobReady.then(
                () => (jobSent = true),
                (e) => reject(e),
              )
              const sendNext = async () => {
                if (failed) return reject(failed)
                if (next < pages.length) {
                  const batch = pages.slice(next, next + QUERY_BATCH)
                  next += batch.length
                  w.post({ type: "query", id: id++, pages: batch })
                  return
                }
                // all pages dispatched: make sure the render config reached the worker, then finish
                if (finishing) return
                finishing = true
                try {
                  if (!jobSent) await jobReady
                } catch (e) {
                  return reject(e)
                }
                w.post({ type: "finish" })
              }
              w.setHandler((msg) => {
                if (msg.type === "batch") {
                  total.queryErrors.push(...msg.queryErrors)
                  if (msg.queried) progress.onQueried(msg.queried)
                  merge(msg.render)
                  if (msg.id !== undefined) void sendNext()
                } else if (msg.type === "finished") resolve()
              })
              w.worker.once("error", reject)
              w.worker.once("exit", (code) => {
                if (code !== 0) reject(new Error(`query worker exited with code ${code}`))
              })
              void sendNext()
            }),
        ),
      )
      return total
    },
    async close() {
      await Promise.all(workers.map((w) => w.worker.terminate()))
    },
  }
}
