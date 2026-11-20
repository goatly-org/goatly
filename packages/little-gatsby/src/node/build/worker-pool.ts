import os from "node:os"
import { Worker } from "node:worker_threads"
import { REPORTER_BRIDGE_ENV, reporter } from "../reporter"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { outOfMemoryHint, planWorkerHeap, workerLimitMb, type WorkerHeap } from "../utils/memory"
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

/** tasks per message by attempt: a page whose worker ran out of memory is tried at most 3 times */
const RETRY_BATCH = [Infinity, 4, 1]
const OOM = "ERR_WORKER_OUT_OF_MEMORY"

/** the batches of one render() call (split up when they are rendered again) */
interface Group {
  pending: number
  settled: boolean
  resolve: (r: RenderBatchResult) => void
  reject: (e: Error) => void
  result: RenderBatchResult
}
interface Job {
  tasks: RenderTask[]
  attempt: number
  group: Group
  /** heap limits of the workers that ran out of memory with these tasks */
  tried: number[]
}
interface Slot {
  /** 0: started with the first heap limit, 1, 2: a replacement with a higher one */
  rung: number
  limitMb?: number
  worker: Worker
  dead: boolean
  job?: Job
  /** id of the message in flight */
  messageId?: number
}

const pageList = (tasks: RenderTask[]) =>
  tasks
    .slice(0, 5)
    .map((t) => t.pagePath)
    .join(", ") + (tasks.length > 5 ? ` and ${tasks.length - 5} more` : "")

/**
 * A pool of worker threads, each holding the SSR bundle. Batches are dispatched to idle workers. A
 * worker that runs out of memory is replaced (with a higher heap limit, unless the user chose one)
 * and its batch is rendered again in smaller batches; any other death fails the batch.
 */
export function createWorkerPool(
  options: RendererOptions,
  count: number,
  heap: WorkerHeap = planWorkerHeap({ workers: count }),
): RenderPool {
  const top = heap.ladder.length - 1
  const slots: Slot[] = []
  const queue: Job[] = []
  const live = () => slots.filter((s) => !s.dead)
  let respawnsLeft = 2 * count + 2
  let nextId = 0
  let closed = false
  /** no worker is left: render() fails */
  let stopped: Error | undefined

  const settle = (group: Group, error?: Error, result?: RenderBatchResult) => {
    if (group.settled) return
    if (error) {
      group.settled = true
      return group.reject(error)
    }
    group.result.rendered += result!.rendered
    group.result.errors.push(...result!.errors)
    Object.assign(group.result.staticQueryHashes, result!.staticQueryHashes)
    if (--group.pending === 0) {
      group.settled = true
      group.resolve(group.result)
    }
  }

  const dispatch = () => {
    for (const slot of slots) {
      if (slot.dead || slot.job) continue
      // batches rendered again go to a worker with a higher limit than the one they failed in
      const i = queue.findIndex(
        (j) =>
          !j.group.settled && (j.attempt <= slot.rung || !live().some((o) => o.rung >= j.attempt)),
      )
      if (i < 0) continue
      const [job] = queue.splice(i, 1)
      slot.job = job
      slot.messageId = nextId++
      slot.worker.postMessage({ id: slot.messageId, tasks: job!.tasks })
    }
    // (batches of a group that failed meanwhile)
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i]!.group.settled) queue.splice(i, 1)
  }

  const spawn = (rung: number): Slot => {
    const limitMb = workerLimitMb(heap, rung)
    const worker = new Worker(workerFile, {
      workerData: { __littleGatsbyRenderWorker: true, options },
      env: { ...process.env, ...REPORTER_BRIDGE_ENV, NODE_ENV: "production" },
      // (worker threads get V8's default limit otherwise – see planWorkerHeap)
      ...(limitMb ? { resourceLimits: { maxOldGenerationSizeMb: limitMb } } : {}),
    })
    const slot: Slot = { rung, limitMb, worker, dead: false }
    worker.on("message", (msg: { id: number; result?: RenderBatchResult; error?: string }) => {
      const job = slot.job
      if (slot.dead || !job || msg?.id !== slot.messageId) return
      slot.job = undefined
      if (msg.error) settle(job.group, new Error(msg.error))
      else settle(job.group, undefined, msg.result!)
      dispatch()
    })
    const die = (error: Error) => {
      if (slot.dead) return
      slot.dead = true
      const job = slot.job
      slot.job = undefined
      if (closed) return
      void worker.terminate()
      const oom = (error as NodeJS.ErrnoException).code === OOM
      let replacement: Slot | undefined
      if (oom && respawnsLeft > 0) {
        respawnsLeft--
        let next = Math.min(rung + 1, top)
        // one worker at the highest limit at a time (several could exhaust the machine's memory)
        if (next === top && top > 0 && live().some((s) => s.rung === top)) next = top - 1
        replacement = spawn(next)
      }
      if (job && !job.group.settled) {
        const attempt = job.attempt + 1
        const tried = limitMb ? [...job.tried, limitMb] : job.tried
        if (!oom) {
          error.message += ` (while rendering ${pageList(job.tasks)})`
          settle(job.group, error)
        } else if (attempt >= RETRY_BATCH.length) {
          const list = [...new Set(tried)].join(", ")
          settle(
            job.group,
            new Error(
              `The page "${job.tasks[0]!.pagePath}"${job.tasks.length > 1 ? ` (or ${pageList(job.tasks.slice(1))})` : ""} ran out of memory while it was rendered in a worker thread${list ? ` (heap limits tried: ${list} MB)` : ""}. ${outOfMemoryHint(heap)}`,
            ),
          )
        } else {
          const size = RETRY_BATCH[attempt]!
          const parts: Job[] = []
          for (let i = 0; i < job.tasks.length; i += size)
            parts.push({ tasks: job.tasks.slice(i, i + size), attempt, group: job.group, tried })
          job.group.pending += parts.length - 1
          queue.unshift(...parts)
        }
      }
      if (oom)
        reporter.warn(
          `A render worker ran out of memory (heap limit ${limitMb ? `${limitMb} MB` : "no limit"})` +
            (job ? ` while rendering ${pageList(job.tasks)}` : "") +
            (job && !job.group.settled
              ? ` – rendering ${job.tasks.length === 1 ? "it" : "them"} again${
                  replacement?.limitMb
                    ? ` in a new worker with a heap limit of ${replacement.limitMb} MB`
                    : ""
                }`
              : "") +
            ".",
        )
      if (!live().length) {
        stopped = new Error(`No render worker is left: ${error.message}`)
        for (const j of queue.splice(0)) settle(j.group, stopped)
      }
      dispatch()
    }
    worker.on("error", (e) => die(e instanceof Error ? e : new Error(String(e))))
    // e.g. process.exit() in SSR code: no error event – the batch would never settle
    worker.on("exit", (code) => die(new Error(`render worker exited with code ${code}`)))
    slots.push(slot)
    return slot
  }

  reporter.receiveWorkerOutput()
  for (let i = 0; i < count; i++) spawn(0)

  return {
    size: count,
    render(tasks) {
      return new Promise((resolve, reject) => {
        if (stopped) return reject(stopped)
        const group: Group = {
          pending: 1,
          settled: false,
          resolve,
          reject,
          result: { rendered: 0, errors: [], staticQueryHashes: {} },
        }
        queue.push({ tasks, attempt: 0, group, tried: [] })
        dispatch()
      })
    },
    async close() {
      closed = true
      // (nothing waits forever for a batch)
      const error = new Error("the render pool was closed")
      for (const job of queue.splice(0)) settle(job.group, error)
      for (const slot of slots) if (slot.job) settle(slot.job.group, error)
      await Promise.all(slots.map((s) => s.worker.terminate()))
    },
  }
}
