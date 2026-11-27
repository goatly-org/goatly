import { performance } from "node:perf_hooks"
import { Worker } from "node:worker_threads"
import { REPORTER_BRIDGE_ENV, reporter } from "../reporter"
import { fileURLToPath } from "node:url"
import path from "node:path"
import {
  availableMemoryMb,
  outOfMemoryHint,
  workerBudgetMb,
  workerLimitMb,
  type WorkerHeap,
} from "../utils/memory"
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
  WorkSpan,
} from "./query-worker"

const workerFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "query-worker.js")
const MB = 1024 * 1024
/**
 * Pages per query batch, by attempt: a page whose worker ran out of memory is tried again in a
 * smaller batch (at most 3 times – the last time alone).
 */
const QUERY_BATCH = [50, 10, 1]
const MAX_ATTEMPTS = QUERY_BATCH.length
/** buffered pages rendered per message once the bundles exist */
const FLUSH_CHUNK = 64
/**
 * Share of a worker's heap limit its buffered results may take before the bundles exist (then it
 * gets no more pages until they do), and the share the results of one batch may take.
 */
const BUFFER_SHARE = 0.25
const BATCH_SHARE = 0.1
/** pages in the first batches: result sizes are unknown until a worker replied */
const FIRST_BATCH = 10
/**
 * Before the bundles exist a worker also gets no more pages once this share of its heap is in use
 * (measured – the buffer's size is only estimated; it includes garbage not collected yet)
 */
const HEAP_PARK_RATIO = 0.6
/** heap assumed for budgets when workers have no limit (on Bun: their budget, see planWorkerHeap) */
const UNLIMITED_HEAP_MB = 2048
const OOM = "ERR_WORKER_OUT_OF_MEMORY"

/** where the time of a run went (times in ms since the epoch) */
export interface QueryWorkersTimings extends WorkerTimings {
  /** all workers started (datastores loaded) */
  ready: number
  /** every page query ran (pages are rendered when the bundles exist) */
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
  /** items no worker built because none could be started any more: build them in the main thread */
  unfinished: WorkItem[]
  /**
   * items the workers left because their queries read SitePage nodes the workers' nodes don't have
   * (see `createSitePageDeferrals`): build them once the main thread created the nodes
   */
  deferred: WorkItem[]
  /** SitePage nodes were read in a worker */
  sitePagesRead: boolean
  /** workers that ran out of memory and whose pages were built again */
  recovered: number
}

export interface QueryWorkers {
  size: number
  /**
   * Runs the page queries (work stealing in batches) and renders the pages in the same workers.
   * Workers buffer results until `renderJob` resolves (i.e. the bundles are built) – up to a share
   * of their heap, then they wait – afterwards each batch is queried, rendered and written
   * immediately. Items with a `resultHash` (still valid query results) are only rendered – when
   * their HTML is outdated – so they are handed out once the bundles exist (they come after the
   * items whose query has to run).
   *
   * A worker that runs out of memory is replaced (by one with a higher heap limit, unless the user
   * chose one) and the pages it held are built again: those it was building in smaller batches, at
   * most 3 times. The run fails for any other death of a worker.
   */
  run(
    items: WorkItem[],
    renderJob: Promise<WorkerRenderJob>,
    progress: {
      /** page queries that ran (incl. re-runs of missing cached results and of retried pages) */
      onQueried(queries: number): void
      onRendered(n: number): void
    },
  ): Promise<QueryWorkersRunResult>
  close(): Promise<void>
}

/** what a worker was sent and has not answered yet (`items`: indices of the run's items) */
interface Unit {
  kind: "query" | "render" | "flush" | "finish"
  items: number[]
  id: number
}

interface Slot {
  /** worker id (a replacement takes over the id: plugin caches are per worker id) */
  id: number
  /** 0: started with the first heap limit, 1, 2: a replacement with a higher one */
  rung: number
  limitMb?: number
  /** the heap the worker measures itself against (its budget, else its limit) */
  budgetMb?: number
  worker: Worker
  ready: boolean
  dead: boolean
  /** the render job was sent */
  jobSent: boolean
  finished: boolean
  /** the message in flight (one at a time) */
  unit?: Unit
  /** items the worker queried and keeps for rendering */
  buffered: number[]
  bufferedBytes: number
  /** used heap / heap limit after its last reply */
  heapRatio: number
  /** the worker's query and render time so far (also counted when it dies later) */
  timings?: WorkerTimings
}

interface RunHooks {
  dispatch(slot: Slot): void
  onMessage(slot: Slot, msg: FromWorker): void
  onDeath(slot: Slot, error: Error, oom: boolean): void
}

const pageList = (paths: string[]) =>
  paths.slice(0, 5).join(", ") + (paths.length > 5 ? ` and ${paths.length - 5} more` : "")
const limitText = (mb: number | undefined) => (mb ? `${mb} MB` : "no limit")

/**
 * The result of a run and of the run that built the items it deferred (`second`, with workers whose
 * nodes include SitePage nodes)
 */
export function mergeRunResults(
  first: QueryWorkersRunResult,
  second: QueryWorkersRunResult,
): QueryWorkersRunResult {
  const span = (a: WorkSpan, b: WorkSpan): WorkSpan => ({
    ms: a.ms + b.ms,
    start: Math.min(a.start, b.start),
    end: Math.max(a.end, b.end),
  })
  return {
    queryErrors: [...first.queryErrors, ...second.queryErrors],
    queries: [...first.queries, ...second.queries],
    render: {
      rendered: first.render.rendered + second.render.rendered,
      skipped: first.render.skipped + second.render.skipped,
      digests: { ...first.render.digests, ...second.render.digests },
      errors: [...first.render.errors, ...second.render.errors],
    },
    timings: {
      query: span(first.timings.query, second.timings.query),
      render: span(first.timings.render, second.timings.render),
      ready: first.timings.ready,
      handled: Math.max(first.timings.handled, second.timings.handled),
      renderJob: first.timings.renderJob || second.timings.renderJob,
    },
    unfinished: [...first.unfinished, ...second.unfinished],
    deferred: second.deferred,
    sitePagesRead: first.sitePagesRead || second.sitePagesRead,
    recovered: first.recovered + second.recovered,
  }
}

/** Spawns query/render workers (parallel query running). */
export function createQueryWorkers(
  count: number,
  data: Omit<QueryWorkerData, "__littleGatsbyQueryWorker" | "workerId" | "heapBudgetMb">,
  options: { heap: WorkerHeap; minFreeMb?: number },
): QueryWorkers {
  const { heap } = options
  const top = heap.ladder.length - 1
  reporter.receiveWorkerOutput()
  const slots: Slot[] = []
  const live = () => slots.filter((s) => !s.dead)
  let respawnsLeft = 2 * count + 2
  let hooks: RunHooks | undefined
  /** a death before the run that fails it (not out of memory) */
  let fatal: Error | undefined
  let closed = false
  const clock = () => performance.timeOrigin + performance.now()
  /** workers that started (replacements included): when `count` did, the workers are ready */
  let readyCount = 0
  let readyAt = 0
  let lastReadyAt = 0

  function spawn(id: number, rung: number): Slot {
    const limitMb = workerLimitMb(heap, rung)
    const budgetMb = workerBudgetMb(heap, limitMb)
    const worker = new Worker(workerFile, {
      workerData: {
        ...data,
        workerId: id,
        // (the heap its guard and buffer measure against: Bun's budget, or on Node a share of the
        // free memory below its limit)
        heapBudgetMb: budgetMb !== limitMb || heap.soft ? budgetMb : undefined,
        __littleGatsbyQueryWorker: true,
      } satisfies QueryWorkerData,
      env: { ...process.env, ...REPORTER_BRIDGE_ENV, NODE_ENV: "production" },
      // (worker threads get V8's default limit otherwise – see planWorkerHeap; Bun has none)
      ...(limitMb && !heap.soft ? { resourceLimits: { maxOldGenerationSizeMb: limitMb } } : {}),
    })
    const slot: Slot = {
      id,
      rung,
      limitMb,
      budgetMb,
      worker,
      ready: false,
      dead: false,
      jobSent: false,
      finished: false,
      buffered: [],
      bufferedBytes: 0,
      heapRatio: 0,
    }
    worker.on("message", (msg: FromWorker) => {
      if (slot.dead) return
      if (msg.type === "ready") {
        slot.ready = true
        lastReadyAt = clock()
        if (++readyCount === count) readyAt = lastReadyAt
        hooks?.dispatch(slot)
      } else if (msg.type === "error")
        die(slot, new Error(`query worker failed to start:\n${msg.error}`))
      else hooks?.onMessage(slot, msg)
    })
    worker.on("error", (e) => die(slot, e instanceof Error ? e : new Error(String(e))))
    // e.g. process.exit() in a plugin (no error event); any exit before "finished" is a failure
    worker.on("exit", (code) => die(slot, new Error(`query worker exited with code ${code}`)))
    slots.push(slot)
    return slot
  }

  /** a replacement for a worker that ran out of memory – with the next heap limit, if any */
  function respawn(dead: Slot): Slot | undefined {
    if (respawnsLeft <= 0 || availableMemoryMb() < (options.minFreeMb ?? 512)) return undefined
    respawnsLeft--
    let rung = Math.min(dead.rung + 1, top)
    // one worker at the highest limit at a time (several could exhaust the machine's memory)
    if (rung === top && top > 0 && live().some((s) => s.rung === top)) rung = top - 1
    return spawn(dead.id, rung)
  }

  function die(slot: Slot, error: Error) {
    if (slot.dead) return
    slot.dead = true
    if (closed) return
    void slot.worker.terminate()
    const oom = (error as NodeJS.ErrnoException).code === OOM
    if (hooks) return hooks.onDeath(slot, error, oom)
    // before the run: the worker had no pages yet
    if (oom) {
      const next = respawn(slot)
      reporter.warn(
        `A query worker ran out of memory while starting (heap limit ${limitText(slot.limitMb)})${
          next ? ` – starting another one with a heap limit of ${limitText(next.limitMb)}` : ""
        }.`,
      )
    } else fatal ??= error
  }

  for (let i = 0; i < count; i++) spawn(i, 0)

  return {
    size: count,
    run(items, renderJob, progress) {
      return new Promise<QueryWorkersRunResult>((resolve, reject) => {
        const span = () => ({ ms: 0, start: Infinity, end: -Infinity })
        const timings: QueryWorkersTimings = {
          query: span(),
          render: span(),
          ready: 0,
          handled: 0,
          renderJob: 0,
        }
        const render: WorkerRenderResult = { rendered: 0, skipped: 0, digests: {}, errors: [] }
        // by page path: a page built again replaces the records of its first attempt
        const queries = new Map<string, QueryRecord>()
        const queryErrors = new Map<string, QueryError[]>()
        const attempt = new Uint8Array(items.length)
        /** heap limits of the workers that ran out of memory with an item (for the error) */
        const tried = new Map<number, number[]>()
        /** items whose query ran, and how many of those that need one are left (for the timings) */
        const queried = new Uint8Array(items.length)
        let toQuery = 0
        for (const item of items) if (item.resultHash === undefined) toQuery++
        /** items to build again, by attempt */
        const requeue: number[][] = QUERY_BATCH.map(() => [])
        /** the next item never handed out */
        let next = 0
        /** items not completed (rendered, skipped or failed) */
        let remaining = items.length
        let job: WorkerRenderJob | undefined
        let messageId = 0
        /** estimated heap bytes of an item's results (from the workers' replies) */
        let averageBytes = 4096
        /** query replies that told the size of their results */
        let replies = 0
        let settled = false
        let recovered = 0
        /** items left to the main thread: their queries read SitePage nodes the workers don't have */
        const deferred = new Set<number>()
        let sitePagesRead = false

        const heapBytes = (s: Slot) => (s.budgetMb ?? s.limitMb ?? UNLIMITED_HEAP_MB) * MB
        const done = (unfinished: WorkItem[]) => {
          if (settled) return
          settled = true
          timings.ready = readyAt || lastReadyAt || clock()
          // (workers that died count, too: their time so far came with each reply)
          for (const slot of slots) {
            if (!slot.timings) continue
            for (const key of ["query", "render"] as const) {
              timings[key].ms += slot.timings[key].ms
              timings[key].start = Math.min(timings[key].start, slot.timings[key].start)
              timings[key].end = Math.max(timings[key].end, slot.timings[key].end)
            }
          }
          resolve({
            queryErrors: [...queryErrors.values()].flat(),
            queries: [...queries.values()],
            render,
            timings,
            unfinished,
            recovered,
            deferred: [...deferred].map((i) => items[i]!),
            sitePagesRead,
          })
        }
        const fail = (e: Error) => {
          if (settled) return
          settled = true
          reject(e)
        }
        /** pages for the next batch: as many as fit into the batch's (or buffer's) share of the heap */
        const batchSize = (s: Slot, level: number) => {
          if (!replies) return Math.min(FIRST_BATCH, QUERY_BATCH[level]!)
          const room = s.jobSent
            ? heapBytes(s) * BATCH_SHARE
            : heapBytes(s) * BUFFER_SHARE - s.bufferedBytes
          return Math.max(1, Math.min(QUERY_BATCH[level]!, Math.floor(room / averageBytes)))
        }
        /**
         * before the bundles exist only pages whose query has to run: the others only need rendering
         * (with the bundles) – they wait here, not in a worker's buffer
         */
        const allowed = (s: Slot, i: number) => s.jobSent || items[i]!.resultHash === undefined
        const take = (s: Slot): number[] | undefined => {
          // pages built again first – by a worker with a higher limit than the one they failed in
          for (let level = requeue.length - 1; level >= 0; level--) {
            const queue = requeue[level]!
            if (!queue.length) continue
            if (s.rung < level && live().some((o) => o.rung >= level)) continue
            const size = batchSize(s, level)
            if (s.jobSent) return queue.splice(0, size)
            const picked: number[] = []
            for (let k = 0; k < queue.length && picked.length < size;)
              if (allowed(s, queue[k]!)) picked.push(queue.splice(k, 1)[0]!)
              else k++
            if (picked.length) return picked
          }
          const end = Math.min(items.length, next + batchSize(s, 0))
          const batch: number[] = []
          while (next < end && allowed(s, next)) batch.push(next++)
          return batch.length ? batch : undefined
        }
        const post = (s: Slot, kind: Unit["kind"], indices: number[], msg: ToWorker) => {
          s.unit = { kind, items: indices, id: msg.id }
          s.worker.postMessage(msg)
        }
        const dispatch = (s: Slot) => {
          if (settled || s.dead || !s.ready || s.unit || s.finished) return
          const id = messageId++
          if (job && !s.jobSent) {
            s.jobSent = true
            return post(s, "render", [], { type: "render", id, job })
          }
          if (s.jobSent && s.buffered.length) {
            const fit = Math.floor((heapBytes(s) * BATCH_SHARE) / averageBytes)
            let size = Math.max(1, Math.min(FLUSH_CHUNK, fit))
            // pages built again in batches no larger than their attempt's (the last time alone)
            let n = 0
            for (const i of s.buffered) {
              const limit = attempt[i] ? Math.min(size, QUERY_BATCH[attempt[i]!]!) : size
              if (n >= limit) break
              size = limit
              n++
            }
            const chunk = s.buffered.splice(0, n)
            const paths = chunk.map((i) => items[i]!.page.path)
            return post(s, "flush", chunk, { type: "flush", id, paths })
          }
          // before the bundles exist a worker buffers its results: only as many as its heap holds
          if (
            !s.jobSent &&
            (s.bufferedBytes >= heapBytes(s) * BUFFER_SHARE || s.heapRatio >= HEAP_PARK_RATIO)
          )
            return
          const batch = take(s)
          if (batch)
            return post(s, "query", batch, {
              type: "query",
              id,
              items: batch.map((i) => items[i]!),
            })
          // other workers' pages may still come back (when one of them dies)
          if (remaining > 0 || !job) return
          post(s, "finish", [], { type: "finish", id })
        }
        const dispatchAll = () => {
          for (const s of slots) dispatch(s)
        }
        const complete = (indices: number[], r: WorkerRenderResult) => {
          remaining -= indices.length
          render.rendered += r.rendered
          render.skipped += r.skipped
          Object.assign(render.digests, r.digests)
          render.errors.push(...r.errors)
          progress.onRendered(r.rendered + r.skipped)
        }
        const maybeDone = () => {
          if (remaining !== 0) return
          // replacements still starting are not needed any more
          for (const s of live()) {
            if (s.ready) continue
            s.dead = true
            void s.worker.terminate()
          }
          if (live().every((s) => s.finished)) done([])
        }
        const forget = (indices: number[]) => {
          for (const i of indices) {
            queries.delete(items[i]!.page.path)
            queryErrors.delete(items[i]!.page.path)
            if (queried[i] && items[i]!.resultHash === undefined) toQuery++
            queried[i] = 0
          }
        }
        /** items no worker built (no worker is left) */
        const leftovers = () => {
          const rest = requeue.flatMap((queue) => queue.splice(0))
          while (next < items.length) rest.push(next++)
          forget(rest)
          return rest.map((i) => items[i]!)
        }

        hooks = {
          dispatch,
          onMessage(s, msg) {
            // (only replies to the message in flight: plugins may use the port, too)
            if ((msg.type !== "batch" && msg.type !== "finished") || msg.id !== s.unit?.id) return
            const unit = s.unit
            // a "finish" that failed reports the error, then "finished"
            if (unit.kind === "finish" && msg.type === "batch") {
              render.errors.push(...msg.render.errors)
              return
            }
            s.unit = undefined
            s.timings = msg.timings
            if (msg.type === "finished") {
              s.finished = true
              return maybeDone()
            }
            if (msg.sitePagesRead) sitePagesRead = true
            // (completed here: built once the main thread created the SitePage nodes)
            let deferredHere: number[] = []
            if (msg.deferred.length) {
              const paths = new Set(msg.deferred)
              deferredHere = unit.items.filter((i) => paths.has(items[i]!.page.path))
            }
            for (const i of deferredHere) {
              deferred.add(i)
              queries.delete(items[i]!.page.path)
              queryErrors.delete(items[i]!.page.path)
            }
            for (const q of msg.queries) queries.set(q[0], q)
            if (msg.queries.length) progress.onQueried(msg.queries.length)
            for (const e of msg.queryErrors) {
              const list = queryErrors.get(e.pagePath)
              if (list) list.push(e)
              else queryErrors.set(e.pagePath, [e])
            }
            s.bufferedBytes = msg.bufferedBytes
            s.heapRatio = msg.heapRatio
            if (unit.kind === "query") {
              for (const i of unit.items) {
                if (queried[i]) continue
                queried[i] = 1
                if (items[i]!.resultHash === undefined && --toQuery === 0) timings.handled = clock()
              }
              if (unit.items.length && msg.bytes) {
                const perItem = msg.bytes / unit.items.length
                averageBytes = replies++ ? 0.7 * averageBytes + 0.3 * perItem : perItem
              }
              if (msg.buffered) {
                s.buffered.push(...unit.items.filter((i) => !deferred.has(i)))
                remaining -= deferredHere.length
              } else complete(unit.items, msg.render)
            } else if (unit.kind === "flush") complete(unit.items, msg.render)
            // the renderer could not be set up (its pages fail to render: the build fails)
            else render.errors.push(...msg.render.errors)
            if (remaining === 0) dispatchAll()
            else dispatch(s)
          },
          onDeath(s, error, oom) {
            const unit = s.unit
            s.unit = undefined
            if (settled) return
            // every page is built: only plugin cache writes of this worker are lost
            if (s.ready && (unit?.kind === "finish" || remaining === 0)) {
              reporter.warn(
                `A query worker ${oom ? "ran out of memory" : "stopped"} while saving its caches: some plugin cache entries of this build are not saved.`,
              )
              maybeDone()
              return dispatchAll()
            }
            const suspects =
              unit && (unit.kind === "query" || unit.kind === "flush") ? unit.items : []
            if (!oom) {
              const paths = suspects.map((i) => items[i]!.page.path)
              if (paths.length) error.message += ` (while building ${pageList(paths)})`
              return fail(error)
            }
            // the pages it was building are suspects (tried again in smaller batches), the
            // buffered ones are not
            const others = s.buffered
            s.buffered = []
            forget(others)
            forget(suspects)
            for (const i of others) requeue[attempt[i]!]!.push(i)
            for (const i of suspects) {
              const limits = tried.get(i) ?? []
              if (s.limitMb) limits.push(s.limitMb)
              tried.set(i, limits)
              if (++attempt[i]! >= MAX_ATTEMPTS) {
                // (only a page that ran out of memory alone fails: batch mates are tried alone)
                if (suspects.length > 1) attempt[i] = MAX_ATTEMPTS - 1
                else {
                  const list = [...new Set(limits)].join(", ")
                  return fail(
                    new Error(
                      `The page "${items[i]!.page.path}" ran out of memory in a query worker${
                        list ? ` (heap limits tried: ${list} MB)` : ""
                      }. ${outOfMemoryHint(heap, Math.max(0, ...limits))}`,
                    ),
                  )
                }
              }
              requeue[attempt[i]!]!.push(i)
            }
            recovered++
            const replacement = respawn(s)
            const lost = others.length + suspects.length
            const where = !s.ready
              ? " while starting"
              : suspects.length
                ? ` while building ${pageList(suspects.map((i) => items[i]!.page.path))}`
                : unit?.kind === "render"
                  ? " while loading the renderer"
                  : ""
            const inMainThread = !replacement && !live().length ? " in the main thread" : ""
            reporter.warn(
              `A query worker ran out of memory (heap limit ${limitText(s.limitMb)})${where}.` +
                (lost ? ` ${lost} page(s) will be built again${inMainThread}.` : "") +
                (replacement
                  ? ` Starting a new worker with a heap limit of ${limitText(replacement.limitMb)}.`
                  : ""),
            )
            if (!live().length) return done(leftovers())
            dispatchAll()
          },
        }

        if (fatal) return fail(fatal)
        renderJob.then((j) => {
          job = j
          timings.renderJob = clock()
          dispatchAll()
        }, fail)
        if (!live().length) return done(leftovers())
        dispatchAll()
      })
    },
    async close() {
      closed = true
      hooks = undefined
      await Promise.all(slots.map((s) => s.worker.terminate()))
    },
  }
}
