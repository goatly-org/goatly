import { Worker } from "node:worker_threads"
import { fileURLToPath } from "node:url"
import path from "node:path"
import type { Page } from "../types"
import type { QueryWorkerData, WorkerRenderJob, WorkerRenderResult } from "./query-worker"

const workerFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "query-worker.js")
const QUERY_BATCH = 50

export interface QueryWorkers {
  size: number
  runQueries(
    pages: Page[],
    onProgress: (n: number) => void,
  ): Promise<Array<{ pagePath: string; message: string }>>
  render(
    job: WorkerRenderJob,
    onProgress: (n: number) => void,
    onCachesPersisted?: () => void,
  ): Promise<WorkerRenderResult>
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
    let onMessage: ((msg: any) => void) | undefined
    let failed: Error | undefined
    const ready = new Promise<void>((resolve, reject) => {
      const handler = (msg: any) => {
        if (msg.type === "ready") resolve()
        else if (msg.type === "error")
          reject(new Error(`query worker failed to start:\n${msg.error}`))
        else onMessage?.(msg)
      }
      worker.on("message", handler)
      worker.on("error", (e) => {
        failed = e
        reject(e)
      })
    })
    ready.catch(() => {})
    return {
      worker,
      ready,
      setHandler(fn: (msg: any) => void) {
        onMessage = fn
      },
      get failed() {
        return failed
      },
    }
  })

  return {
    size: count,
    async runQueries(pages, onProgress) {
      await Promise.all(workers.map((w) => w.ready))
      const errors: Array<{ pagePath: string; message: string }> = []
      let next = 0
      let id = 0
      await Promise.all(
        workers.map(
          (w) =>
            new Promise<void>((resolve, reject) => {
              const sendNext = () => {
                if (next >= pages.length) {
                  resolve()
                  return
                }
                const batch = pages.slice(next, next + QUERY_BATCH)
                next += batch.length
                w.worker.postMessage({ type: "query", id: id++, pages: batch })
              }
              w.setHandler((msg) => {
                if (msg.type !== "queried") return
                errors.push(...msg.errors)
                onProgress(msg.count)
                sendNext()
              })
              w.worker.once("error", reject)
              sendNext()
            }),
        ),
      )
      return errors
    },
    async render(job, onProgress, onCachesPersisted) {
      const total: WorkerRenderResult = { rendered: 0, skipped: 0, digests: {}, errors: [] }
      let persisted = 0
      await Promise.all(
        workers.map(
          (w) =>
            new Promise<void>((resolve, reject) => {
              w.setHandler((msg) => {
                if (msg.type === "progress") onProgress(msg.rendered)
                else if (msg.type === "caches-persisted") {
                  if (++persisted === workers.length) setImmediate(() => onCachesPersisted?.())
                } else if (msg.type === "rendered") {
                  const r = msg.result as WorkerRenderResult
                  total.rendered += r.rendered
                  total.skipped += r.skipped
                  Object.assign(total.digests, r.digests)
                  total.errors.push(...r.errors)
                  resolve()
                }
              })
              w.worker.once("error", reject)
              w.worker.postMessage({ type: "render", id: 0, job })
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
