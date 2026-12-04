import path from "node:path"
import { fileURLToPath } from "node:url"
import { Worker } from "node:worker_threads"
import { REPORTER_BRIDGE_ENV } from "../reporter"
import { coreUtilsStorageEnv } from "../compat/module-hooks"
import type {
  RenderBatchResult,
  RendererOptions,
  RenderTask,
  RenderThreadStats,
} from "./render-worker"

const workerFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "render-worker.js")
const OOM = "ERR_WORKER_OUT_OF_MEMORY"

/** a renderer in a thread of its own, see startRenderThread */
export interface RenderThread {
  renderBatch(tasks: RenderTask[]): Promise<RenderBatchResult>
  /**
   * what the thread reported since the last call: the time (ms) V8 paused it for garbage
   * collections, and its CPU time (ms, where that is measured per thread)
   */
  takeStats(): { gcMs: number; cpuMs: number | undefined }
  close(): Promise<void>
}

/**
 * Starts a render worker (render-worker.ts) for a query worker: a thread that only holds the SSR
 * bundle and the pages of one batch, so that pages are not rendered in a heap that holds node data
 * – there every garbage collection the rendering causes scans that data, too. Batches are rendered
 * one at a time, as by the query worker itself.
 *
 * Resolves once the SSR bundle is loaded, rejects when that fails. When the thread is gone
 * otherwise – out of memory (`oom`), or it exited – `onDeath` is called: the query worker can't
 * go on, batches in flight never settle.
 */
export function startRenderThread(
  options: RendererOptions,
  o: {
    /** the heap limit of the thread (MB): what the query worker's heap leaves of its own */
    limitMb?: number
    /** its young generation (MB, see workerYoungGenerationMb), with a limit */
    youngMb?: number
    onDeath(error: Error, oom: boolean): void
  },
): Promise<RenderThread> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerFile, {
      workerData: { __goatlyRenderWorker: true, options },
      env: {
        ...process.env,
        ...REPORTER_BRIDGE_ENV,
        ...coreUtilsStorageEnv(),
        NODE_ENV: "production",
      },
      ...(o.limitMb
        ? {
            resourceLimits: {
              maxOldGenerationSizeMb: o.limitMb,
              ...(o.youngMb ? { maxYoungGenerationSizeMb: o.youngMb } : {}),
            },
          }
        : {}),
    })
    let ready = false
    let closed = false
    let dead = false
    let nextId = 0
    const pending = new Map<
      number,
      { resolve(result: RenderBatchResult): void; reject(error: Error): void }
    >()
    let stats: RenderThreadStats = { gcMs: 0, cpuMs: undefined }
    let taken = { gcMs: 0, cpuMs: 0 }
    const die = (error: Error) => {
      if (dead || closed) return
      dead = true
      void worker.terminate()
      o.onDeath(error, (error as NodeJS.ErrnoException).code === OOM)
    }
    worker.on(
      "message",
      (msg: {
        type?: "ready"
        id: number
        result?: RenderBatchResult
        error?: string
        stats?: RenderThreadStats
      }) => {
        if (msg?.type === "ready") {
          if (msg.error) {
            // (the SSR bundle could not be loaded: nothing to render with)
            closed = true
            void worker.terminate()
            return reject(new Error(msg.error))
          }
          ready = true
          return resolve(thread)
        }
        const batch = pending.get(msg?.id)
        if (!batch) return
        pending.delete(msg.id)
        if (msg.stats) stats = msg.stats
        if (msg.error) batch.reject(new Error(msg.error))
        else batch.resolve(msg.result!)
      },
    )
    worker.on("error", (e) => die(e instanceof Error ? e : new Error(String(e))))
    // e.g. process.exit() in SSR code: no error event – its batch would never settle
    worker.on("exit", (code) =>
      die(new Error(`render thread exited with code ${code}${ready ? "" : " while starting"}`)),
    )
    const thread: RenderThread = {
      renderBatch(tasks) {
        return new Promise((done, failed) => {
          const id = nextId++
          pending.set(id, { resolve: done, reject: failed })
          worker.postMessage({ id, tasks })
        })
      },
      takeStats() {
        const cpuMs = stats.cpuMs === undefined ? undefined : stats.cpuMs - taken.cpuMs
        const delta = { gcMs: stats.gcMs - taken.gcMs, cpuMs }
        taken = { gcMs: stats.gcMs, cpuMs: stats.cpuMs ?? 0 }
        return delta
      },
      async close() {
        closed = true
        await worker.terminate()
      },
    }
  })
}
