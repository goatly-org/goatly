import os from "node:os"
import { constants, performance, PerformanceObserver, type PerformanceEntry } from "node:perf_hooks"
import v8 from "node:v8"
import vm from "node:vm"
import { mainRoomMb, memoryReserveMb, WORKER_BASE_MB } from "../build/memory-governor"
import { sampleMemoryOnce } from "./memory-signals"

export { parseVmStatAvailableMb } from "./memory-signals"

const MB = 1024 * 1024

/**
 * Memory (MB) the process can still use now (see sampleMemoryOnce): free + reclaimable memory, the
 * lowest of the system's and every cgroup level's headroom on Linux (other processes in a container
 * count, its clean page cache is free), Activity Monitor's "available" on macOS, os.freemem()
 * elsewhere.
 */
export function availableMemoryMb(): number {
  return Math.max(0, Math.floor(sampleMemoryOnce().availMb))
}

const isBun = typeof (process.versions as Record<string, string | undefined>).bun === "string"

/**
 * The runtime whose heaps are planned (a parameter of the functions below, for tests: vitest runs
 * on Node). Bun's JavaScriptCore has no heap limit per thread: Bun ignores `resourceLimits`, so the
 * limits planned for its worker threads are budgets they measure their heaps against (heapRatio).
 */
export type Runtime = "node" | "bun"
export const RUNTIME: Runtime = isBun ? "bun" : "node"

/** head room for the main thread (rendering, page-data, Vite) when workers are planned */
const MAIN_RESERVE_MB = 1024
/** estimate for one render worker: the SSR bundle and one batch (measured 15–30 MB) – generous */
const RENDER_WORKER_MB = 256
/** the smallest heap limit a replacement worker is started with (MB of free memory kept) */
const REPLACEMENT_RESERVE_MB = 512
/** the smallest heap budget of a worker thread on Bun (with little free memory) */
const MIN_BUDGET_MB = 256

/** memory (MB) of the machine, or of the container (cgroup limit) when that is smaller */
export function totalMemoryMb(): number {
  const total = os.totalmem()
  const constrained =
    typeof process.constrainedMemory === "function" ? process.constrainedMemory() : 0
  return Math.floor((constrained > 0 && constrained < total ? constrained : total) / MB)
}

/** `--max-old-space-size=` as V8 accepts it (`-` or `_` between the words) */
const MAX_OLD_SPACE_SIZE = /^--max[-_]old[-_]space[-_]size=/
/** `--max-old-space-size-percentage=` (Node 22.20+: a share of the memory, wins over the size) */
const MAX_OLD_SPACE_SIZE_PERCENTAGE = /^--max[-_]old[-_]space[-_]size[-_]percentage=/
// (Node's NODE_OPTIONS parser knows double quotes only – it ignores single-quoted tokens)
const unquote = (value: string) => value.replace(/^"(.*)"$/, "$1")

/** the value (MB) of the last `--max-old-space-size=<MB>` in `args`, 0: none */
export function maxOldSpaceSizeArg(args: readonly string[]): number {
  let value = 0
  for (const arg of args) {
    // (NODE_OPTIONS may quote the value: --max-old-space-size="4096")
    if (MAX_OLD_SPACE_SIZE.test(arg))
      value = Math.round(Number(unquote(arg.slice(arg.indexOf("=") + 1)))) || 0
  }
  return value
}

const nodeOptions = (env: NodeJS.ProcessEnv) =>
  (env.NODE_OPTIONS ?? "").split(/\s+/).filter(Boolean).map(unquote)

/** where the heap limit of worker threads comes from */
export type WorkerHeapSource =
  | "default"
  | "GOATLY_WORKER_HEAP_MB"
  | "--max-old-space-size"
  | "--max-old-space-size-percentage"
  | "GOATLY_HEAP_LIMIT"

/**
 * The old generation limit (MB) `--max-old-space-size-percentage=<P>` gives every thread: P% of the
 * memory (or of the container's limit), computed like Node does
 */
function percentageLimitMb(args: readonly string[]): number {
  let percentage = 0
  for (const arg of args)
    if (MAX_OLD_SPACE_SIZE_PERCENTAGE.test(arg))
      percentage = Number(unquote(arg.slice(arg.indexOf("=") + 1))) || 0
  const total = os.totalmem()
  const constrained =
    typeof process.constrainedMemory === "function" ? process.constrainedMemory() : 0
  const memory = constrained > 0 && constrained < total ? constrained : total
  return Math.floor((memory * percentage) / 100 / MB)
}

/**
 * The heap limit (MB) the user chose for Node: `--max-old-space-size` in NODE_OPTIONS or the node
 * arguments (the latter win), or GOATLY_HEAP_LIMIT=<MB>. The `--max-old-space-size` the bin
 * sets when it restarts Node (GOATLY_RESPAWNED) is not one: the bin only restarts Node when
 * the user chose no limit. On Bun only GOATLY_HEAP_LIMIT counts: Bun ignores V8's flags,
 * also in NODE_OPTIONS.
 */
export function userHeapLimit(
  env: NodeJS.ProcessEnv = process.env,
  execArgv: readonly string[] = process.execArgv,
  runtime: Runtime = RUNTIME,
):
  | { mb: number; source: Exclude<WorkerHeapSource, "default" | "GOATLY_WORKER_HEAP_MB"> }
  | undefined {
  if (runtime === "node" && !env.GOATLY_RESPAWNED) {
    const args = [...nodeOptions(env), ...execArgv]
    // (it wins over --max-old-space-size, in every thread)
    const share = percentageLimitMb(args)
    if (share > 0) return { mb: share, source: "--max-old-space-size-percentage" }
    const flag = maxOldSpaceSizeArg(args)
    if (flag > 0) return { mb: flag, source: "--max-old-space-size" }
  }
  const setting = Number(env.GOATLY_HEAP_LIMIT)
  return setting > 0 ? { mb: Math.round(setting), source: "GOATLY_HEAP_LIMIT" } : undefined
}

/**
 * The heap limit (MB) Node gives a thread on this machine when nobody chose one: half the memory, up
 * to about 2 GB (4 GB with 15 GB of memory or more; V8 12). The bin measures it before it restarts
 * Node with a larger limit (GOATLY_NODE_HEAP_MB): afterwards no thread can see it.
 */
export function nodeDefaultHeapMb(
  env: NodeJS.ProcessEnv = process.env,
  execArgv: readonly string[] = process.execArgv,
): number {
  const measured = Number(env.GOATLY_NODE_HEAP_MB)
  if (measured > 0) return Math.round(measured)
  // without a flag this thread has Node's default (worker threads get the same)
  if (!env.GOATLY_RESPAWNED && !userHeapLimit({ ...env, GOATLY_HEAP_LIMIT: "" }, execArgv))
    return Math.round(v8.getHeapStatistics().heap_size_limit / MB)
  const total = totalMemoryMb()
  return Math.min(Math.floor(total / 2), total >= 15360 ? 4096 : 2048) + 48
}

/**
 * Heap limits of worker threads (query and render workers). `limitMb` is the limit of a worker,
 * `ladder` the limits of its replacements after it ran out of memory (the same limit when the user
 * chose one). Undefined `limitMb`: no limit.
 *
 * `soft` (Bun): `limitMb` is a budget, not a limit – Bun ignores `resourceLimits`, and nothing stops
 * a heap from growing beyond it. Query workers measure their heaps against it (heapRatio), so the
 * heap guard and the buffer's parking work as on Node, but no thread runs out of memory on its own
 * (the whole process does, when the system has no memory left): the ladder has one rung.
 */
export interface WorkerHeap {
  limitMb?: number
  ladder: number[]
  source: WorkerHeapSource
  soft?: true
  /**
   * Node: the heap a query worker measures its heap guard and buffer against (heapRatio), when it
   * is smaller than its limit: its share of the free memory. The limits of the workers may together
   * be far more than the free memory (each one at least Node's default, or the user's
   * --max-old-space-size): measured against them, their caches would only be dropped once the
   * machine is out of memory. On Bun the budget is `limitMb`.
   */
  budgetMb?: number
}

export interface HeapInputs {
  env?: NodeJS.ProcessEnv
  execArgv?: readonly string[]
  /** Node's default heap limit (MB), see nodeDefaultHeapMb */
  nodeDefaultMb?: number
  /** the main thread's heap limit (MB): the most a replacement worker gets */
  mainMb?: number
  availableMb?: number
  runtime?: Runtime
}

/**
 * The heap limit of `workers` worker threads, in this order:
 * 1. GOATLY_WORKER_HEAP_MB
 * 2. the limit the user chose for Node (see userHeapLimit) – as in plain Node, it applies to every
 *    thread
 * 3. otherwise an equal share of the free memory among the workers and the main thread, never less
 *    than Node's own default (or `minMb`, e.g. for workers that copy the data layer).
 *
 * A limit is a ceiling, not memory set aside: with `--heap-growing-percent` (configureBuildHeap) a
 * heap stays close to its live size whatever the limit, so a generous limit costs no memory – but a
 * low one fails builds V8 would complete. Without it (GOATLY_HEAP_GROWING_PERCENT=0, or
 * GOATLY_HEAP_LIMIT=off) workers get Node's default.
 * A replacement worker gets twice the limit, then the main thread's (both at most the memory that is
 * free when it starts) unless the user chose a limit.
 *
 * On Bun these are budgets (`soft`, see WorkerHeap): GOATLY_WORKER_HEAP_MB,
 * GOATLY_HEAP_LIMIT, or else the share of the free memory, without Node's default as the
 * floor – a budget fails nothing, and the budgets of workers that stay within them fit into the free
 * memory together, the main thread's reserve left (unless `minMb`, the estimated heap of a worker
 * that copies the data layer, is larger). V8's growth settings don't apply.
 */
export function planWorkerHeap(
  options: HeapInputs & { workers: number; minMb?: number },
): WorkerHeap {
  const env = options.env ?? process.env
  const execArgv = options.execArgv ?? process.execArgv
  const runtime = options.runtime ?? RUNTIME
  const soft = runtime === "bun"
  const fixed = (mb: number, source: WorkerHeapSource, budgetMb?: number): WorkerHeap => ({
    limitMb: mb,
    ladder: [mb, mb, mb],
    source,
    ...(soft ? { soft: true as const } : {}),
    ...(budgetMb !== undefined && budgetMb < mb ? { budgetMb } : {}),
  })
  let available: number | undefined
  /** an equal share of the free memory among the workers and the main thread (its reserve left) */
  const share = () => {
    available ??= options.availableMb ?? availableMemoryMb()
    const mb = Math.floor((available - MAIN_RESERVE_MB) / (Math.max(1, options.workers) + 1))
    return Math.max(MIN_BUDGET_MB, Math.ceil(options.minMb ?? 0), mb)
  }
  const override = Number(env.GOATLY_WORKER_HEAP_MB)
  if (override > 0) return fixed(Math.round(override), "GOATLY_WORKER_HEAP_MB")
  const user = userHeapLimit(env, execArgv, runtime)
  // (a limit for every thread, e.g. --max-old-space-size=6144, is no share of the free memory)
  if (user) return fixed(user.mb, user.source, soft ? undefined : share())
  if (soft) return fixed(share(), "default")
  const floor = Math.max(
    options.nodeDefaultMb ?? nodeDefaultHeapMb(env, execArgv),
    Math.ceil(options.minMb ?? 0),
  )
  const growing = Number(env.GOATLY_HEAP_GROWING_PERCENT ?? 50)
  let first = floor
  if (env.GOATLY_HEAP_LIMIT !== "off" && growing > 0) first = Math.max(floor, share())
  // (internal, for tests: a small first limit that replacements raise – not a user limit)
  const start = Number(env.GOATLY_WORKER_HEAP_START_MB)
  if (start > 0) first = Math.round(start)
  const main = options.mainMb ?? Math.round(v8.getHeapStatistics().heap_size_limit / MB)
  const budgetMb = env.GOATLY_HEAP_LIMIT === "off" ? undefined : share()
  return {
    limitMb: first,
    ladder: [first, 2 * first, Math.max(2 * first, main)],
    source: "default",
    ...(budgetMb !== undefined && budgetMb < first ? { budgetMb } : {}),
  }
}

/** the heap (MB) a worker measures itself against: its budget, else its limit */
export function workerBudgetMb(heap: WorkerHeap, limitMb: number | undefined): number | undefined {
  if (heap.soft) return limitMb
  return heap.budgetMb !== undefined && limitMb !== undefined
    ? Math.min(heap.budgetMb, limitMb)
    : limitMb
}

/** e.g. "heap limit 2869 MB (default)", "heap budget 2869 MB (default)" (Bun), for messages */
export function heapText(heap: WorkerHeap): string {
  if (heap.limitMb === undefined) return "no heap limit"
  const budget = heap.budgetMb !== undefined ? `, budget ${heap.budgetMb} MB` : ""
  return `heap ${heap.soft ? "budget" : "limit"} ${heap.limitMb} MB${budget} (${heap.source})`
}

/**
 * The heap limit (MB) of a worker of attempt `rung` (0: the first, then replacements): replacements
 * get at most the memory that is free when they start – never less than the first limit.
 */
export function workerLimitMb(heap: WorkerHeap, rung: number): number | undefined {
  if (heap.limitMb === undefined) return undefined
  const ladder = heap.ladder
  const wanted = ladder[Math.min(rung, ladder.length - 1)]!
  if (rung === 0 || wanted <= ladder[0]!) return ladder[0]
  return Math.max(ladder[0]!, Math.min(wanted, availableMemoryMb() - REPLACEMENT_RESERVE_MB))
}

/**
 * What to do when a worker thread keeps running out of memory (for error messages). `triedMb`: the
 * highest heap limit a worker had – building in the main thread is only suggested when its limit is
 * higher.
 */
export function outOfMemoryHint(heap: WorkerHeap, triedMb = heap.limitMb ?? 0): string {
  if (heap.soft)
    return "Bun has no heap limit per thread: worker threads only drop their caches when their heaps reach their budgets (GOATLY_WORKER_HEAP_MB=<MB> sets it). Fewer worker threads (`renderWorkers` in gatsby-config, or GOATLY_RENDER_WORKERS=<n>) need less memory."
  const mainMb = Math.round(v8.getHeapStatistics().heap_size_limit / MB)
  // (a limit the user set for Node is the main thread's, too; its heap limit includes the young
  // generation – up to 192 MB, depending on the V8 version – the workers' limits don't)
  const mainThread =
    (heap.source === "default" || heap.source === "GOATLY_WORKER_HEAP_MB") && mainMb > triedMb + 256
      ? " `renderWorkers: 1` in gatsby-config (or GOATLY_RENDER_WORKERS=1 when it doesn't set" +
        ` renderWorkers) builds all pages in the main thread instead (heap limit ${mainMb} MB).`
      : ""
  if (heap.source === "GOATLY_WORKER_HEAP_MB")
    return `The limit comes from GOATLY_WORKER_HEAP_MB: raise it.${mainThread}`
  if (heap.source !== "default")
    return `Worker threads get the limit you set with ${heap.source}: raise it, or set GOATLY_WORKER_HEAP_MB=<MB> (worker threads only).${mainThread}`
  return `That is about as much as a worker thread gets here: the page, or code that runs for it, needs too much memory (e.g. a very large query result, or an endless loop). GOATLY_WORKER_HEAP_MB=<MB> sets the heap limit of worker threads.${mainThread}`
}

export interface QueryWorkerPlan {
  /**
   * query workers that fit into memory by the estimate (0: run queries in the main thread – with a
   * datastore shared between threads at least 1)
   */
  count: number
  /** estimated memory of one query worker (MB), all of it */
  perWorkerMb: number
  /** of that: what its heap and its engine need (MB) */
  needMb: number
  /** of that: its engine (MB) */
  engineMb: number
  /** heap limits of the workers */
  heap: WorkerHeap
}

/** what a node takes in a worker's engine (KB) when nothing was measured: about 20 short fields */
const ENGINE_NODE_KB = 1.5
/** a worker's heap (MB) with a datastore shared between threads, and its index per 4096 nodes */
const SHARED_HEAP_MB = 96

/**
 * How many query workers fit into the available memory, by an estimate of what one takes:
 *
 * - **Its engine** holds every node of the types its queries filter or sort (decoded: not their
 *   size on disk). The main thread's engine did that for createPages: `engine` is what it held
 *   then, a measurement of this site's nodes. A worker's queries may read the other nodes too:
 *   1.5 KB each. Half as much again for the indexes and views of its queries.
 * - **Its heap**: with a datastore shared between threads (`lazy` stores read nodes on demand) the
 *   store's index and what plugins keep – without `nodes` 512 MB for both. Else every worker
 *   rebuilds the data layer, about as large as the main thread's heap after bootstrap.
 * - WORKER_BASE_MB beside (its isolate, its code, its render bundle).
 *
 * The estimate decides how many workers start. The adaptive pool measures what a worker needs
 * once one ran (see memory-governor.ts) and starts the others by that; a fixed pool stays with
 * the plan.
 */
export function planQueryWorkers(
  options: HeapInputs & {
    wanted: number
    heapUsedMb: number
    sharedDatastore: boolean
    /** nodes in the datastore */
    nodes?: number
    /** the main thread's engine before it was dropped: its memory (MB) and the nodes it held */
    engine?: { memoryMb: number; nodes: number }
    /** the machine's memory (MB), or its container's (default: as sampleMemoryOnce() reads it) */
    limitMb?: number
  },
): QueryWorkerPlan {
  const { nodes } = options
  const held = options.engine ?? { memoryMb: 0, nodes: 0 }
  const engineMb =
    nodes === undefined
      ? 0
      : Math.ceil(1.5 * (held.memoryMb + (Math.max(0, nodes - held.nodes) * ENGINE_NODE_KB) / 1024))
  const heapMb = !options.sharedDatastore
    ? Math.max(512, Math.ceil(options.heapUsedMb * 1.25 + 256))
    : nodes === undefined
      ? 512
      : SHARED_HEAP_MB + Math.ceil(nodes / 4096)
  const needMb = heapMb + engineMb
  const perWorkerMb = needMb + WORKER_BASE_MB
  const sample =
    options.availableMb === undefined || options.limitMb === undefined
      ? sampleMemoryOnce()
      : undefined
  const availableMb = options.availableMb ?? Math.max(0, Math.floor(sample!.availMb))
  // (left free: the reserve twice and the main thread's room, as the adaptive pool starts with –
  // at most what a fixed pool always left)
  const limitMb = options.limitMb ?? sample!.limitMb
  const leave = Math.min(MAIN_RESERVE_MB, 2 * memoryReserveMb(limitMb) + mainRoomMb(limitMb, false))
  const fit = Math.max(0, Math.floor((availableMb - leave) / perWorkerMb))
  // (a worker renders as it goes: with little memory it needs less than the main thread, which
  // holds every result until it renders)
  const count = Math.max(options.sharedDatastore ? 1 : 0, Math.min(options.wanted, fit))
  return {
    count,
    perWorkerMb,
    needMb,
    engineMb,
    heap: planWorkerHeap({
      ...options,
      // (the heaps share what the engines leave: no heap limit or budget gives an engine's memory
      // back, see memory-governor.ts)
      availableMb: Math.max(0, availableMb - count * engineMb),
      workers: count,
      // workers that copy the data layer: room for 1.5× the estimate of their heap
      minMb: options.sharedDatastore ? 0 : Math.ceil(heapMb * 1.5),
    }),
  }
}

/** an engine's memory grows by a sixteenth of its size at a time, at least by this (its allocator) */
const ENGINE_GROWTH_MIN = MB
/** where an engine's memory ends (wasm32) */
const ENGINE_MEMORY_END = 4096 * MB

/**
 * What an engine's load of a type will still take (bytes): by what the `read` of its `total` nodes
 * took so far – the engine's memory was `before` bytes when the load began and is `now`. An
 * estimate: the nodes left may be smaller or larger than those read (it is above what the load
 * takes when a type's first nodes are its largest, and by about a tenth at the first reports of an
 * even type). The memory's last step is left out: it grows in steps (ENGINE_GROWTH_MIN), and the
 * last one may be all free – counted, the first step of an engine that holds 600 MB already (40 MB
 * after 2000 of 300,000 nodes) would be 6 GB to come.
 */
export function engineLoadAheadBytes(load: {
  before: number
  now: number
  read: number
  total: number
}): number {
  const { before, now, read, total } = load
  if (read <= 0 || total <= read) return 0
  // (the last step: a sixteenth of the size before it – a seventeenth of the size now)
  const took = now - before - Math.max(ENGINE_GROWTH_MIN, now / 17)
  return took > 0 ? (took / read) * (total - read) : 0
}

/**
 * When a query worker drops its engine for its size (see ENGINE_MAX_MB in query-worker.ts): from
 * `maxBytes` on, checked after every batch. Right after a drop the engine holds what one batch
 * reads (the first one that runs a query: a batch that only renders creates no engine). Dropping
 * it at that size again would only load it again, so after a drop the mark is halfway between
 * that size and the end of the memory – never below `maxBytes` (it moves for an engine that one
 * batch fills to more than 2 GiB). The rule does not help a batch that needs more than what is
 * left of the memory: its queries fail, as without the rule.
 *
 * Returns the check: `size` is the engine's memory now, `drop` drops it (false: it could not).
 */
export function createEngineSizeGuard(
  maxBytes: number,
  endBytes = ENGINE_MEMORY_END,
): (size: number, drop: () => boolean) => boolean {
  let mark = maxBytes
  let dropped = false
  return (size, drop) => {
    // (no engine since the drop: the next batch that loads one tells)
    if (dropped && size === 0) return false
    if (dropped) mark = Math.max(maxBytes, (size + endBytes) / 2)
    dropped = size >= mark && drop()
    return dropped
  }
}

/**
 * How many render workers to start for `batches` batches of pages: at most one per batch and as
 * many as fit into the available memory (fewer than 2: render in the main thread).
 */
export function planRenderWorkers(options: HeapInputs & { wanted: number; batches: number }): {
  count: number
  heap: WorkerHeap
} {
  const availableMb = options.availableMb ?? availableMemoryMb()
  const fit = Math.floor((availableMb - MAIN_RESERVE_MB) / RENDER_WORKER_MB)
  const count = Math.max(1, Math.min(options.wanted, options.batches, fit))
  return { count, heap: planWorkerHeap({ ...options, availableMb, workers: count }) }
}

/**
 * V8 settings for a build (Node only, process-wide, read by isolates created afterwards):
 * - a `--max-old-space-size` of the process (e.g. the bin's 75% of the memory) would be every
 *   worker's limit and override their `resourceLimits`: reset – every build worker gets explicit
 *   limits from planWorkerHeap, which applies a limit the user chose to the workers, too
 * - V8 lets a heap grow to about 4× its live size before a major GC once its limit is 2 GB or more;
 *   `--heap-growing-percent` keeps heaps closer to their live size (GOATLY_HEAP_GROWING_PERCENT,
 *   0: V8's default)
 * (Bun: JavaScriptCore's heap growth is kept – limiting it with BUN_JSC_* settings cost more time
 * than it saved memory; a smaller worker budget is the better lever, see planWorkerHeap)
 */
export function configureBuildHeap() {
  if (isBun) return
  try {
    v8.setFlagsFromString("--max-old-space-size=0")
    const growing = Number(process.env.GOATLY_HEAP_GROWING_PERCENT ?? 50)
    if (growing > 0) v8.setFlagsFromString(`--heap-growing-percent=${Math.round(growing)}`)
  } catch {}
}

/**
 * used heap / heap limit of this thread – / `budgetMb` when that is smaller (a worker's share of
 * the free memory, see WorkerHeap). Bun: / `budgetMb`, the worker's budget (0 without one).
 * Its heap in use is the larger of `heapUsed` (the live objects as of the last collection, plus
 * strings and buffers at once) and `heapTotal` (the heap's blocks, garbage included – down to the
 * live objects after `Bun.gc(true)`, see collectGarbage), like V8's used heap. (Not
 * `v8.getHeapStatistics()`: on Bun it walks the whole heap, tens of milliseconds per million
 * objects, and its limit is 10× the process's peak memory.)
 * `wasmBytes`: the size of a WebAssembly memory of this thread that is no part of its heap (the
 * engine's, which the pool counts beside): Bun counts it in `heapUsed`, see bunHeapBytes.
 */
export function heapRatio(
  budgetMb?: number,
  runtime: Runtime = RUNTIME,
  usage: () => { heapUsed: number; heapTotal: number } = () => process.memoryUsage(),
  wasmBytes = 0,
): number {
  if (runtime === "bun") {
    if (!budgetMb) return 0
    return bunHeapBytes(usage(), wasmBytes) / (budgetMb * MB)
  }
  const heap = v8.getHeapStatistics()
  // (a budget below the limit: the worker's share of the free memory, see WorkerHeap)
  const limit =
    budgetMb && budgetMb * MB < heap.heap_size_limit ? budgetMb * MB : heap.heap_size_limit
  return heap.used_heap_size / limit
}

/**
 * Bun's heap in use (bytes), see heapRatio. JavaScriptCore counts a WebAssembly memory in
 * `heapUsed` – twice once its buffer was read, as of its last full collection (measured, Bun 1.4:
 * a memory of 500 MB reads as 1,018 MB of heap; V8 counts none of it). `wasmBytes` of such memory
 * are taken out – never below `heapTotal`, the heap's own blocks, which hold none of it. While
 * the memory grows `heapUsed` holds anything from none of it to about three times its size: the
 * result is then between `heapTotal` and the heap plus most of the memory's size, until the next
 * full collection (the worker's heap check forces one where that reads as a full heap).
 */
export function bunHeapBytes(
  usage: { heapUsed: number; heapTotal: number },
  wasmBytes = 0,
): number {
  return Math.max(usage.heapTotal, usage.heapUsed - 2 * wasmBytes)
}

/**
 * The heap (MB) this thread uses: V8's used heap; Bun: the larger of `heapUsed` and `heapTotal`
 * (see heapRatio; `wasmBytes`: see there)
 */
export function heapUsedMb(runtime: Runtime = RUNTIME, wasmBytes = 0): number {
  if (runtime === "bun") return bunHeapBytes(process.memoryUsage(), wasmBytes) / MB
  return v8.getHeapStatistics().used_heap_size / MB
}

/** batches between two releases of a query worker's caches, at least and at most */
const RELEASE_SPACING = 8
const MAX_RELEASE_SPACING = 64
/** a release freed little when it freed less than this share of the heap */
const FUTILE_RELEASE = 0.1
/**
 * a release didn't last when the heap is back at this share of what it was: the worker needs what
 * was dropped. It lasted when the heap is still below that this many batches later.
 */
const REBOUND = 0.9
const REBOUND_WINDOW = 64
/**
 * the most of a worker's time its heap guard spends on the collections it forces for a budget –
 * and what they may take in any case (ms: a worker that just started has no time to take a share
 * of)
 */
export const FORCED_GC_SHARE = 0.05
const FORCED_GC_GRACE_MS = 250
/**
 * a budget is a worker's heap limit, for its heap guard, when the limit is less than this multiple
 * of it: then there is no room above the budget to keep caches in
 */
const BUDGET_IS_LIMIT = 1.25
/** the share of a heap limit up to which a worker may keep the caches it needs */
const NEAR_HEAP_LIMIT = 0.7

/**
 * The heap in use (a share of the budget) at which a query worker's heap guard collects garbage
 * for a budget below its heap limit, `live` being what the last collection left: at 70%, and never
 * before garbage could be 15% of the budget or a quarter of the live heap. Garbage is what a
 * collection frees, and a collection costs time by the live heap: with less room than that, a heap
 * that is nearly all live data would be collected over and over for the little garbage a few pages
 * leave.
 */
export function heapCollectAt(live: number): number {
  return Math.max(0.7, live + Math.max(0.15, 0.25 * live))
}

/**
 * The live heap (a share of the budget) at which a query worker drops its caches: 70%, or 15% more
 * than the last release left (`floor`), at most 85%. With a budget below the heap limit (`ceiling`:
 * the limit as a multiple of the budget), a worker whose heap came back after a release needs what
 * was dropped (`need`): its caches stay until the heap is 15% above that – up to 70% of the heap
 * limit, or `hold` (a share of the budget) when that is less.
 */
export function heapReleaseAt(floor: number, need = 0, ceiling = 1, hold = Infinity): number {
  const full = Math.min(0.85, Math.max(0.7, floor + 0.15))
  if (ceiling < BUDGET_IS_LIMIT) return full
  return Math.max(full, Math.min(need + 0.15, NEAR_HEAP_LIMIT * ceiling, hold))
}

/**
 * The heap guard of a heap limit (see createHeapGuard): at 70% of the limit in use – live + 15%
 * when the last release left more, at most 85% – at most every `spacing` batches (8, doubled up to
 * 64 while releases free less than 10%), at 85% at once (unless the last release freed little). A
 * GC runs first: when it frees enough, the pressure was garbage and the caches stay (checks are
 * spaced out further).
 */
function createLimitGuard(o: { ratio(): number; release(): void; gc(full: boolean): void }) {
  let since = Infinity
  let live = 0
  let spacing = RELEASE_SPACING
  let futile = false
  return {
    /** forgets what the last checks found: the next batch is checked */
    reset() {
      since = Infinity
      live = 0
      spacing = RELEASE_SPACING
      futile = false
    },
    /** what it did: dropped the caches, or collected garbage (the caches stay) */
    afterBatch(): "released" | "collected" | undefined {
      since++
      let used = o.ratio()
      const threshold = Math.min(0.85, Math.max(0.7, live + 0.15))
      // (at 85% at once – unless the last release freed little: nothing is left to free then)
      if (!(used >= threshold && (since >= spacing || (used >= 0.85 && !futile)))) return undefined
      // the heap in use includes garbage: collect it first, drop the caches only when that
      // didn't help (and check less often while it is garbage)
      o.gc(false)
      used = o.ratio()
      since = 0
      if (used < threshold) {
        live = used
        spacing = Math.min(MAX_RELEASE_SPACING, spacing * 2)
        return "collected"
      }
      o.release()
      o.gc(true)
      const after = o.ratio()
      futile = used - after < FUTILE_RELEASE
      spacing = futile ? Math.min(MAX_RELEASE_SPACING, spacing * 2) : RELEASE_SPACING
      live = after
      return "released"
    },
  }
}

/** which of createHeapGuard's rules a release is for */
export type ReleaseRule = "limit" | "budget" | "always"

/**
 * JS values held for the engine (see Engine.handleCount) from which dropping the engine frees
 * heap worth the nodes it has to load again – where the heap itself is about to run out
 */
const ENGINE_HANDLES = 1000

/**
 * Whether a query worker drops its engine with a release of its heap guard: only where the heap
 * itself runs out ("limit" – on Node: Bun's is a budget, which fails nothing) and a good part of
 * the heap is the engine's, the JS values it holds for nodes it can't keep as plain data
 * (`handles`); its instance goes with them. Never for a budget: the engine's nodes are not in the
 * heap, and the next query would load them again.
 */
export function releaseDropsEngine(
  rule: ReleaseRule,
  handles: number,
  runtime: Runtime = RUNTIME,
): boolean {
  return rule === "always" || (rule === "limit" && runtime !== "bun" && handles >= ENGINE_HANDLES)
}

/**
 * A release of a query worker's heap guard (see createHeapGuard): the caches that are only kept
 * for reuse – and the engine where releaseDropsEngine says so (`dropEngine` returns whether it
 * could: not while a query runs). Returns whether the engine was dropped.
 */
export function releaseForHeap(
  rule: ReleaseRule,
  worker: {
    /** JS values held for the engine */
    handles: number
    dropEngine(): unknown
    clearEngineCaches(): void
    releaseCaches(): void
    trimStore(): void
  },
  runtime: Runtime = RUNTIME,
): boolean {
  const dropped = releaseDropsEngine(rule, worker.handles, runtime) && !!worker.dropEngine()
  // (the test mode drops everything: where the engine is in use, its caches at least)
  if (!dropped && rule === "always") worker.clearEngineCaches()
  worker.releaseCaches()
  worker.trimStore()
  return dropped
}

/**
 * Drops what a query worker only keeps for reuse (`release`: plugin cache entries, decoded
 * nodes) when live data fills its heap, then collects garbage. Called between
 * batches (nothing in flight). Those caches are bounded by entries, not bytes: large nodes could
 * otherwise run a worker out of memory. (The engine's memory is not the heap's: the pool counts
 * it, see memory-governor.ts.)
 *
 * `ratio` measures the heap against the worker's budget (heapRatio), `ceiling` tells its heap limit
 * as a multiple of that. Two rules apply:
 *
 * - **The heap limit** (createLimitGuard), where V8 itself would run out of memory: at 70–85% of
 *   it the caches are dropped, at most every 8 batches while that frees memory. It is the only rule
 *   when the budget is the limit, or close to it (less than 25% below), and on Bun, whose threads
 *   have no limit but the budget (`ceiling` 1).
 * - **A budget below the limit** – a worker's share of the free memory – is not where the worker
 *   runs out of memory, and what the guard does for it is paid by the live heap: a forced
 *   collection takes about a third of a second per GB, and what a release dropped is built again
 *   by the next queries that need it. So for a budget:
 *   - The heap in use includes garbage, and only a collection tells how much. V8's own collections
 *     tell an upper bound (`collected`); the guard forces one when garbage could be a good part of
 *     the heap (heapCollectAt) – not for the garbage of a few rendered pages – or when a release
 *     is due, and not while forced collections have taken more than 5% of the worker's time.
 *   - The caches are dropped when the live heap reaches heapReleaseAt, at most every 8 batches. A
 *     release that freed less than 10% had nothing to free: the next one waits twice as long (up
 *     to 64 batches). One after which the heap is back where it was dropped what the worker needs:
 *     the next one waits twice as long, too, and only happens once the heap is 15% above what it
 *     came back to (at most 70% of the heap limit, or `hold`). A worker whose data needs more than
 *     its budget so stays above it instead of building its caches again every few batches – the
 *     adaptive pool sees its heap, and gives it a larger budget or retires a worker.
 *
 * `rescale` follows a budget that changed. On Bun without a budget `ratio` is 0 and nothing is
 * released.
 * (GOATLY_HEAP_GUARD=off|always: internal, for tests)
 */
export function createHeapGuard(options: {
  /**
   * `rule`: what the release is for – "limit": the heap itself is about to run out (also a budget
   * that is the limit, and Bun's), "budget": a budget below the limit, "always": the test mode
   */
  release(rule: ReleaseRule): void
  ratio?: () => number
  /** `full`: a memory-reducing GC (after a release), else a plain major GC */
  gc?: (full: boolean) => void
  env?: NodeJS.ProcessEnv
  /**
   * the heap in use (like `ratio`) after V8 last collected the old generation on its own, when it
   * did since the previous call: an upper bound of the live heap (garbage since is in it), without
   * a forced collection – enough to know that the heap is not full
   */
  collected?: () => number | undefined
  /** the heap limit as a multiple of what `ratio` measures against (1: that is the limit) */
  ceiling?: () => number
  /**
   * the most (a share of the budget) up to which a worker keeps the caches it needs, when that is
   * less than 70% of its heap limit: e.g. where nothing else reacts to a worker above its budget
   */
  hold?: () => number
  /** a clock in ms (tests) */
  now?: () => number
}) {
  const mode = (options.env ?? process.env).GOATLY_HEAP_GUARD
  const ratio = options.ratio ?? heapRatio
  const gc = options.gc ?? ((full: boolean) => collectGarbage(full))
  const now = options.now ?? (() => performance.now())
  const started = now()
  /** batches since the last release */
  let since = Infinity
  /** the heap in use after the last collection known of (forced, or V8's own) */
  let live = 0
  let known = false
  /** what the last release left, and what the heap came back to after one */
  let floor = 0
  let need = 0
  let spacing = RELEASE_SPACING
  /** the last release, while it is not known whether it lasted: the live heap before it */
  let dropped: number | undefined
  let releases = 0
  let checks = 0
  let skipped = 0
  let forcedMs = 0
  const ceiling = () => Math.max(1, options.ceiling?.() ?? 1)
  const releaseAt = () => heapReleaseAt(floor, need, ceiling(), options.hold?.())
  const collect = (full: boolean) => {
    const start = now()
    gc(full)
    forcedMs += now() - start
    checks++
  }
  const release = (rule: ReleaseRule) => {
    options.release(rule)
    releases++
  }
  /**
   * the rule of the heap limit: against the limit itself (`limitScale`: the limit as a multiple of
   * the budget), or against a budget that is the limit (1)
   */
  let limitScale = 1
  const limit = createLimitGuard({
    ratio: () => ratio() / limitScale,
    release: () => release("limit"),
    gc: collect,
  })
  /** how far a budget that is the limit was lowered since the limit's rule last looked */
  let lowered = 1
  /** the release lasted: the heap stayed below what it was */
  const lasted = () => {
    dropped = undefined
    need = 0
    spacing = RELEASE_SPACING
  }
  /** `exact`: measured right after a collection (not an upper bound, with the garbage since) */
  const learn = (value: number, exact: boolean) => {
    live = value
    known = true
    if (!exact || dropped === undefined) return
    if (value < REBOUND * dropped) {
      if (since >= REBOUND_WINDOW) lasted()
      return
    }
    // the heap is back where it was: the worker needs what the release dropped
    need = Math.max(need, value)
    spacing = Math.min(MAX_RELEASE_SPACING, spacing * 2)
    dropped = undefined
  }
  return {
    get releases() {
      return releases
    },
    /** the collections it forced so far */
    get checks() {
      return checks
    },
    /** checks left out because forced collections had taken their share of the time */
    get skipped() {
      return skipped
    },
    /** ms spent in forced collections */
    get forcedMs() {
      return forcedMs
    },
    /** the share of the heap in use after the last collection known of, 0: none yet */
    get live() {
      return known ? live : 0
    },
    /**
     * The budget it measures against changed by `factor` (old / new): what it knows about the heap
     * stays true. A lower budget applies from the next batch – what holds a release back still
     * does: the batches since the last one, the time forced collections took, and what the worker
     * showed it needs (a release that didn't last is not tried again for a lower budget). A budget
     * that is the heap limit is checked at once when it was lowered by a tenth.
     */
    rescale(factor: number) {
      if (!(factor > 0) || factor === 1) return
      live *= factor
      floor *= factor
      need *= factor
      if (dropped !== undefined) dropped *= factor
      lowered = Math.max(1, lowered * factor)
    },
    afterBatch() {
      if (mode === "off") return
      since++
      if (mode === "always") {
        release("always")
        collect(true)
        return
      }
      // the heap limit, or a budget that is the limit: its rule applies whatever it costs
      const scale = ceiling() < BUDGET_IS_LIMIT ? 1 : ceiling()
      if (scale !== limitScale) limit.reset()
      else if (scale === 1 && lowered >= 1 / 0.9) {
        limit.reset()
        lowered = 1
      }
      limitScale = scale
      const acted = limit.afterBatch()
      if (acted || scale === 1) {
        if (!acted) return
        lowered = 1
        const left = ratio()
        if (acted === "released") {
          floor = left
          dropped = undefined
          since = 0
        }
        live = left
        known = true
        return
      }
      // a budget below the limit
      let used = ratio()
      // (still below what the last release dropped, a while later: it lasted)
      if (dropped !== undefined && since >= REBOUND_WINDOW && used < REBOUND * dropped) lasted()
      const seen = options.collected?.()
      if (seen !== undefined) learn(Math.min(seen, used), false)
      // a collection is worth its time when garbage may be a good part of the heap, or when the
      // live heap, by what is known, is due for a release (the collection tells for sure)
      const garbage = used >= heapCollectAt(live)
      const due = known && live >= releaseAt() && since >= spacing
      if (!garbage && !due) return
      if (forcedMs > FORCED_GC_GRACE_MS + FORCED_GC_SHARE * (now() - started)) {
        skipped++
        return
      }
      collect(false)
      used = ratio()
      learn(used, true)
      // garbage, or live data the worker showed it needs: the caches stay
      if (used < releaseAt() || since < spacing) return
      release("budget")
      collect(true)
      const after = ratio()
      if (used - after < FUTILE_RELEASE) {
        // nothing much to free: the next release waits longer
        spacing = Math.min(MAX_RELEASE_SPACING, spacing * 2)
        dropped = undefined
      } else dropped = used
      floor = live = after
      known = true
      since = 0
    },
  }
}

/** one of V8's own garbage collections of a thread, see watchGarbageCollections */
export interface Collection {
  /** when it began, on the thread's clock (performance.now()) */
  start: number
  /** how long the thread was paused for it (ms) */
  ms: number
  /** it collected the old generation: the heap in use is about the live heap afterwards */
  major: boolean
}

/**
 * Watches the garbage collections V8 runs on its own in this thread (perf_hooks' "gc" entries).
 * Node reports them when the event loop turns, in the order they ran – so often after the work
 * they interrupted. The collections `collectGarbage` forces are left out (by their flag – which a
 * full one doesn't have – and by when they ran): who forces them measures them. Without the
 * entries (Bun) nothing is reported.
 */
export function watchGarbageCollections(onCollection: (collection: Collection) => void): {
  close(): void
} {
  let observer: PerformanceObserver | undefined
  const take = (entries: PerformanceEntry[]) => {
    for (const entry of entries) {
      const detail = (entry as { detail?: { kind?: number; flags?: number } }).detail
      if (!detail) continue
      // (forced: measured by who forced it)
      if (((detail.flags ?? 0) & constants.NODE_PERFORMANCE_GC_FLAGS_FORCED) !== 0) continue
      const start = entry.startTime
      if (forcedCollections.some(([from, to]) => start >= from && start <= to)) continue
      onCollection({
        start: entry.startTime,
        ms: entry.duration,
        major: detail.kind === constants.NODE_PERFORMANCE_GC_MAJOR,
      })
    }
  }
  try {
    if (!isBun) {
      observer = new PerformanceObserver((list) => take(list.getEntries()))
      observer.observe({ entryTypes: ["gc"] })
    }
  } catch {
    observer = undefined
  }
  return {
    close() {
      observer?.disconnect()
      observer = undefined
    },
  }
}

/**
 * The CPU time (ms) this thread used so far (`process.threadCpuUsage`), or undefined where the
 * runtime doesn't measure it per thread
 */
export function threadCpuMs(): number | undefined {
  try {
    const usage = (
      process as { threadCpuUsage?: () => { user: number; system: number } }
    ).threadCpuUsage?.()
    return usage ? (usage.user + usage.system) / 1000 : undefined
  } catch {
    return undefined
  }
}

/** when this thread last forced collections (performance.now(): from, to), see collectGarbage */
const forcedCollections: Array<[number, number]> = []

/**
 * A full, memory-reducing GC (releases heap pages, not only objects) – e.g. before workers start.
 * `full = false`: a plain major GC.
 */
export function collectGarbage(full = true) {
  const from = performance.now()
  try {
    collect(full)
  } finally {
    // (for watchGarbageCollections, which hears of them later)
    forcedCollections.push([from, performance.now()])
    if (forcedCollections.length > 32) forcedCollections.shift()
  }
}

function collect(full: boolean) {
  try {
    if (isBun) {
      ;(globalThis as any).Bun?.gc?.(true)
      return
    }
    let gc = (globalThis as any).gc as ((options?: unknown) => void) | undefined
    if (typeof gc !== "function") {
      v8.setFlagsFromString("--expose-gc")
      gc = vm.runInNewContext("gc")
    }
    gc!({ type: "major", execution: "sync", ...(full ? { flavor: "last-resort" } : {}) })
  } catch {}
}
