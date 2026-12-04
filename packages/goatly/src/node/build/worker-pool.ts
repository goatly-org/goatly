import { Worker } from "node:worker_threads"
import { REPORTER_BRIDGE_ENV, reporter } from "../reporter"
import { coreUtilsStorageEnv } from "../compat/module-hooks"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { cpuCount } from "../utils/cpus"
import {
  outOfMemoryHint,
  planWorkerHeap,
  workerLimitMb,
  workerResourceLimits,
  type WorkerHeap,
} from "../utils/memory"
import {
  addPageDataStats,
  createRenderer,
  emptyPageDataStats,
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

/**
 * 2 CPUs: the fewest pages of a build that gets a worker on each of them (see defaultWorkers).
 * Two query workers built 4,954 pages 5% slower than the main thread alone, 9,905 pages 10%
 * faster.
 */
export const TWO_CPU_MIN_PAGES = 8000

/**
 * The most worker threads of a build of so many pages: `renderWorkers` in gatsby-config,
 * GOATLY_RENDER_WORKERS, else one less than the CPUs it may use (see cpuCount: GOATLY_CPU_COUNT or
 * Gatsby's GATSBY_CPU_COUNT, else the CPUs the process may run on, within its cgroups' CPU quota),
 * at most 16 – like Gatsby, whose worker pool has one process less than its CPU count. The CPU left
 * over is for the main thread and the collector's threads: with 4 CPUs a fourth worker built
 * 30,000 pages no faster than three, with a third more memory.
 *
 * With 2 CPUs that is one worker, which is no worker thread at all: the main thread builds the
 * pages alone, and the second CPU has little to do. A build of TWO_CPU_MIN_PAGES pages and more
 * gets two workers there: the main thread then only hands out the pages, and both CPUs build them
 * – 30,000 pages 18% faster (the whole build; 31% for another site) with a third less memory.
 * Smaller builds don't make up for what two workers cost to start (each loads the data), and
 * neither does a single worker next to the main thread: both, or none (see runBuild).
 */
export function defaultWorkers(configured?: number): (pages: number) => number {
  if (configured && configured > 0) return () => configured
  const env = Number(process.env.GOATLY_RENDER_WORKERS)
  if (env > 0) return () => env
  const cpus = cpuCount({ warn: (message) => reporter.warn(message) })
  const count = Math.max(1, Math.min(cpus - 1, 16))
  return (pages) => (cpus === 2 && pages >= TWO_CPU_MIN_PAGES ? 2 : count)
}

/** GOATLY_WORKERS=<n>: a fixed number of workers instead of the adaptive pool */
export function fixedWorkerCount(): number | undefined {
  const raw = process.env.GOATLY_WORKERS
  if (raw === undefined || raw.trim() === "") return undefined
  const n = Number(raw)
  if (Number.isInteger(n) && n > 0) return n
  reporter.warn(`GOATLY_WORKERS=${raw} is not a positive whole number – ignored`)
  return undefined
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
  /** the SSR bundle is loaded */
  ready: boolean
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
 * and its batch is rendered again in smaller batches. Any other death of a worker fails the pool:
 * its batches, later render() calls and – when nothing else reported it – close().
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
  /** the pool failed (a worker died, not out of memory, or none is left) */
  let failure: Error | undefined
  /** …and no batch was rejected with that error yet: close() throws it */
  let unreported: Error | undefined

  const fail = (group: Group, error: Error) => {
    if (group.settled) return
    group.settled = true
    if (error === unreported) unreported = undefined
    group.reject(error)
  }
  const settle = (group: Group, result: RenderBatchResult) => {
    if (group.settled) return
    group.result.rendered += result.rendered
    group.result.errors.push(...result.errors)
    group.result.missing.push(...result.missing)
    addPageDataStats(group.result.pageData, result.pageData)
    Object.assign(group.result.staticQueryHashes, result.staticQueryHashes)
    if (--group.pending === 0) {
      group.settled = true
      group.resolve(group.result)
    }
  }
  /**
   * fails every batch, queued or in flight (`reported`: the death that caused it already failed a
   * batch with its own error – close() doesn't throw this one over it)
   */
  const stop = (error: Error, reported = false) => {
    if (failure) return
    failure = error
    unreported = reported ? undefined : error
    for (const job of queue.splice(0)) fail(job.group, error)
    for (const slot of slots) {
      if (!slot.job) continue
      const { group } = slot.job
      slot.job = undefined
      fail(group, error)
    }
  }

  const dispatch = () => {
    if (failure || closed) return
    for (const slot of slots) {
      if (slot.dead || !slot.ready || slot.job) continue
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
      workerData: { __goatlyRenderWorker: true, options },
      env: {
        ...process.env,
        ...REPORTER_BRIDGE_ENV,
        ...coreUtilsStorageEnv(),
        NODE_ENV: "production",
      },
      // (worker threads get V8's default limit otherwise – see planWorkerHeap; Bun has none)
      ...workerResourceLimits(heap, limitMb),
    })
    const slot: Slot = { rung, limitMb, worker, ready: false, dead: false }
    worker.on(
      "message",
      (msg: { type?: "ready"; id: number; result?: RenderBatchResult; error?: string }) => {
        if (slot.dead) return
        // (batches only go to workers that loaded the SSR bundle: running out of memory while
        // loading it is not the fault of a batch)
        if (msg?.type === "ready") {
          slot.ready = true
          return dispatch()
        }
        const job = slot.job
        if (!job || msg?.id !== slot.messageId) return
        slot.job = undefined
        if (msg.error) fail(job.group, new Error(msg.error))
        else settle(job.group, msg.result!)
        dispatch()
      },
    )
    const die = (error: Error) => {
      if (slot.dead) return
      slot.dead = true
      const job = slot.job
      slot.job = undefined
      if (closed) return
      void worker.terminate()
      const loading = !slot.ready ? " while loading the SSR bundle" : ""
      if ((error as NodeJS.ErrnoException).code !== OOM) {
        error.message += job
          ? ` (while rendering ${pageList(job.tasks)})`
          : loading && ` (${loading.trim()})`
        const reported = !!job && !job.group.settled
        if (job) fail(job.group, error)
        return stop(error, reported)
      }
      let replacement: Slot | undefined
      if (respawnsLeft > 0) {
        respawnsLeft--
        let next = Math.min(rung + 1, top)
        // one worker at the highest limit at a time (several could exhaust the machine's memory)
        if (next === top && top > 0 && live().some((s) => s.rung === top)) next = top - 1
        replacement = spawn(next)
      }
      let again = false
      /** the page failed the build (its own error, not "No render worker is left") */
      let pageFailed = false
      if (job && !job.group.settled) {
        const tried = limitMb ? [...job.tried, limitMb] : job.tried
        // (pages are tried again in smaller batches – the last time alone: only then it fails)
        const attempt = Math.min(job.attempt + 1, RETRY_BATCH.length - 1)
        if (job.attempt + 1 >= RETRY_BATCH.length && job.tasks.length === 1) {
          const list = [...new Set(tried)].join(", ")
          fail(
            job.group,
            new Error(
              `The page "${job.tasks[0]!.pagePath}" ran out of memory while it was rendered in a worker thread${list ? ` (heap limits tried: ${list} MB)` : ""}. ${outOfMemoryHint(heap, Math.max(0, ...tried))}`,
            ),
          )
          pageFailed = true
        } else {
          const size = RETRY_BATCH[attempt]!
          const parts: Job[] = []
          for (let i = 0; i < job.tasks.length; i += size)
            parts.push({ tasks: job.tasks.slice(i, i + size), attempt, group: job.group, tried })
          job.group.pending += parts.length - 1
          queue.unshift(...parts)
          again = true
        }
      }
      const left = live().length > 0
      reporter.warn(
        `A render worker ran out of memory (heap limit ${limitMb ? `${limitMb} MB` : "none"})` +
          (job ? ` while rendering ${pageList(job.tasks)}` : loading) +
          (again && left ? ` – rendering ${job!.tasks.length === 1 ? "it" : "them"} again` : "") +
          "." +
          (replacement?.limitMb
            ? ` Starting a new worker with a heap limit of ${replacement.limitMb} MB.`
            : ""),
      )
      if (!left)
        stop(
          new Error(
            `No render worker is left: the last one ran out of memory${loading} (heap limit ${limitMb ? `${limitMb} MB` : "none"}). ${outOfMemoryHint(heap, limitMb)}`,
          ),
          pageFailed,
        )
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
        if (failure || closed) return reject(failure ?? new Error("the render pool was closed"))
        const group: Group = {
          pending: 1,
          settled: false,
          resolve,
          reject,
          result: {
            rendered: 0,
            errors: [],
            staticQueryHashes: {},
            missing: [],
            pageData: emptyPageDataStats(),
          },
        }
        queue.push({ tasks, attempt: 0, group, tried: [] })
        dispatch()
      })
    },
    async close() {
      closed = true
      // (nothing waits forever for a batch)
      const error = new Error("the render pool was closed")
      for (const job of queue.splice(0)) fail(job.group, error)
      for (const slot of slots) if (slot.job) fail(slot.job.group, error)
      await Promise.all(slots.map((s) => s.worker.terminate()))
      // a worker died while no batch could fail with it (e.g. an exception after its last batch)
      if (unreported) throw unreported
    },
  }
}
