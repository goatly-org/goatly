import os from "node:os"
import { Worker } from "node:worker_threads"
import { REPORTER_BRIDGE_ENV, reporter } from "../reporter"
import { fileURLToPath } from "node:url"
import path from "node:path"
import {
  createRenderer,
  type RenderBatchResult,
  type RendererOptions,
  type RenderTask,
} from "./render-worker"

export interface RenderPool {
  render(tasks: RenderTask[]): Promise<RenderBatchResult>
  close(): Promise<void>
  size: number
}

const workerFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "render-worker.js")

export function defaultWorkerCount(configured?: number): number {
  if (configured && configured > 0) return configured
  const env = Number(process.env.LITTLE_GATSBY_RENDER_WORKERS)
  if (env > 0) return env
  const cpus = os.availableParallelism?.() ?? os.cpus().length
  return Math.max(1, Math.min(cpus - 1, 16))
}

/** Renders in-process (small sites – avoids worker start-up cost). */
export async function createInProcessPool(options: RendererOptions): Promise<RenderPool> {
  const renderer = await createRenderer(options)
  return { size: 1, render: (tasks) => renderer.renderBatch(tasks), close: async () => {} }
}

/** A pool of worker threads, each holding the SSR bundle. Batches are dispatched to idle workers. */
export function createWorkerPool(options: RendererOptions, count: number): RenderPool {
  interface Slot {
    worker: Worker
    busy: boolean
  }
  const slots: Slot[] = []
  const queue: Array<{
    tasks: RenderTask[]
    resolve: (r: RenderBatchResult) => void
    reject: (e: Error) => void
  }> = []
  const pending = new Map<
    number,
    { resolve: (r: RenderBatchResult) => void; reject: (e: Error) => void; slot: Slot }
  >()
  let nextId = 0

  const dispatch = () => {
    for (const slot of slots) {
      if (slot.busy) continue
      const job = queue.shift()
      if (!job) return
      slot.busy = true
      const id = nextId++
      pending.set(id, { resolve: job.resolve, reject: job.reject, slot })
      slot.worker.postMessage({ id, tasks: job.tasks })
    }
  }

  reporter.receiveWorkerOutput()
  for (let i = 0; i < count; i++) {
    const worker = new Worker(workerFile, {
      workerData: { __littleGatsbyRenderWorker: true, options },
      env: { ...process.env, ...REPORTER_BRIDGE_ENV, NODE_ENV: "production" },
    })
    const slot: Slot = { worker, busy: false }
    worker.on("message", (msg: { id: number; result?: RenderBatchResult; error?: string }) => {
      const p = pending.get(msg.id)
      if (!p) return
      pending.delete(msg.id)
      slot.busy = false
      if (msg.error) p.reject(new Error(msg.error))
      else p.resolve(msg.result!)
      dispatch()
    })
    worker.on("error", (err) => {
      for (const [id, p] of pending) {
        if (p.slot === slot) {
          pending.delete(id)
          p.reject(err)
        }
      }
    })
    slots.push(slot)
  }

  return {
    size: count,
    render(tasks) {
      return new Promise((resolve, reject) => {
        queue.push({ tasks, resolve, reject })
        dispatch()
      })
    },
    async close() {
      await Promise.all(slots.map((s) => s.worker.terminate()))
    },
  }
}
