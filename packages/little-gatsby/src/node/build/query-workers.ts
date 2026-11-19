import { performance } from "node:perf_hooks"
import { Worker } from "node:worker_threads"
import { REPORTER_BRIDGE_ENV, reporter } from "../reporter"
import { fileURLToPath } from "node:url"
import path from "node:path"
import type {
  FromWorker,
  QueryError,
  QueryRecord,
  QueryWorkerData,
  ToWorker,
  WorkerRenderJob,
  WorkerRenderResult,
  WorkerTimings,
  WorkItem,
} from "./query-worker"

const workerFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "query-worker.js")
const QUERY_BATCH = 50

/** where the time of a run went (times in ms since the epoch) */
export interface QueryWorkersTimings extends WorkerTimings {
  /** all workers started (datastores loaded) */
  ready: number
  /** every item handed to the workers was queried (and rendered, when the render job was there) */
  handled: number
  /** the render job (i.e. the bundles) was sent to the workers */
  renderJob: number
}

export interface QueryWorkersRunResult {
  queryErrors: QueryError[]
  /** the queries that ran, with their data dependencies */
  queries: QueryRecord[]
  render: WorkerRenderResult
  /** query and render time of all workers (busy time summed up, spans merged) */
  timings: QueryWorkersTimings
}

export interface QueryWorkers {
  size: number
  /**
   * Runs the page queries (work stealing in batches) and renders the pages in the same workers.
   * Workers buffer results until `renderJob` resolves (i.e. the bundles are built), afterwards each
   * batch is queried, rendered and written immediately. Items with a `resultHash` (still valid
   * query results) are only rendered – when their HTML is outdated.
   */
  run(
    items: WorkItem[],
    renderJob: Promise<WorkerRenderJob>,
    progress: {
      /** all workers started */
      onReady?(): void
      /** page queries that ran (incl. re-runs of missing cached results) */
      onQueried(queries: number): void
      onRendered(n: number): void
    },
  ): Promise<QueryWorkersRunResult>
  close(): Promise<void>
}

/** Spawns query/render workers (parallel query running). */
export function createQueryWorkers(
  count: number,
  data: Omit<QueryWorkerData, "__littleGatsbyQueryWorker" | "workerId">,
  options: { heapLimitMb?: number } = {},
): QueryWorkers {
  reporter.receiveWorkerOutput()
  const workers = Array.from({ length: count }, (_, i) => {
    const worker = new Worker(workerFile, {
      workerData: {
        ...data,
        workerId: i,
        __littleGatsbyQueryWorker: true,
      } satisfies QueryWorkerData,
      env: { ...process.env, ...REPORTER_BRIDGE_ENV, NODE_ENV: "production" },
      // worker threads get V8's default heap limit (about 2 GB) otherwise – too small for the data
      // layer of large sites
      ...(options.heapLimitMb
        ? { resourceLimits: { maxOldGenerationSizeMb: options.heapLimitMb } }
        : {}),
    })
    let onMessage: ((msg: FromWorker) => void) | undefined
    // a worker can die at any time – also after "ready" while others are still starting
    const state: { dead?: Error; onDeath?: (e: Error) => void } = {}
    const die = (e: Error) => {
      if (state.dead) return
      state.dead = e
      state.onDeath?.(e)
    }
    worker.on("error", (e) => {
      const error = e instanceof Error ? e : new Error(String(e))
      if ((error as NodeJS.ErrnoException).code === "ERR_WORKER_OUT_OF_MEMORY")
        error.message = `A query worker ran out of memory (heap limit ${options.heapLimitMb ?? "default"} MB). Set LITTLE_GATSBY_WORKER_HEAP_MB to a higher limit (MB).\n${error.message}`
      die(error)
    })
    worker.on("exit", (code) => die(new Error(`query worker exited with code ${code}`)))
    const ready = new Promise<void>((resolve, reject) => {
      worker.on("message", (msg: FromWorker) => {
        if (msg.type === "ready") resolve()
        else if (msg.type === "error")
          reject(new Error(`query worker failed to start:\n${msg.error}`))
        else onMessage?.(msg)
      })
      worker.on("error", reject)
      // e.g. process.exit() in a plugin during start-up (no message, no error event)
      worker.once("exit", (code) =>
        reject(new Error(`query worker exited with code ${code} during start-up`)),
      )
    })
    ready.catch(() => {})
    return {
      worker,
      ready,
      state,
      post: (msg: ToWorker) => worker.postMessage(msg),
      setHandler(fn: (msg: FromWorker) => void) {
        onMessage = fn
      },
    }
  })

  return {
    size: count,
    async run(items, renderJob, progress) {
      const clock = () => performance.timeOrigin + performance.now()
      await Promise.all(workers.map((w) => w.ready))
      progress.onReady?.()
      const span = () => ({ ms: 0, start: Infinity, end: -Infinity })
      const timings: QueryWorkersTimings = {
        query: span(),
        render: span(),
        ready: clock(),
        handled: 0,
        renderJob: 0,
      }
      const total: QueryWorkersRunResult = {
        queryErrors: [],
        queries: [],
        render: { rendered: 0, skipped: 0, digests: {}, errors: [] },
        timings,
      }
      const mergeTimings = (t: WorkerTimings) => {
        for (const key of ["query", "render"] as const) {
          timings[key].ms += t[key].ms
          timings[key].start = Math.min(timings[key].start, t[key].start)
          timings[key].end = Math.max(timings[key].end, t[key].end)
        }
      }
      let handled = 0
      const merge = (r: WorkerRenderResult) => {
        total.render.rendered += r.rendered
        total.render.skipped += r.skipped
        Object.assign(total.render.digests, r.digests)
        total.render.errors.push(...r.errors)
        progress.onRendered(r.rendered + r.skipped)
      }

      let failed: Error | undefined
      const jobReady = renderJob.then(
        (job) => {
          timings.renderJob = clock()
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
                if (next < items.length) {
                  const batch = items.slice(next, next + QUERY_BATCH)
                  next += batch.length
                  w.post({ type: "query", id: id++, items: batch })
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
                  for (const q of msg.queries) total.queries.push(q)
                  if (msg.handled) {
                    handled += msg.handled
                    if (handled === items.length) timings.handled = clock()
                  }
                  if (msg.queries.length) progress.onQueried(msg.queries.length)
                  merge(msg.render)
                  if (msg.id !== undefined) void sendNext()
                } else if (msg.type === "finished") {
                  mergeTimings(msg.timings)
                  resolve()
                }
              })
              // any exit before "finished" is a failure (also code 0, e.g. process.exit()) – also
              // one that happened before this run started
              if (w.state.dead) return reject(w.state.dead)
              w.state.onDeath = (e) => reject(e)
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
