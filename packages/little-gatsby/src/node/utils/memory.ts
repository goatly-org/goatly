import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import v8 from "node:v8"
import vm from "node:vm"

const MB = 1024 * 1024

/**
 * Memory (MB) that is available on macOS, like Activity Monitor computes it:
 * total − (app memory + wired + compressed), from `vm_stat` output. Unlike os.freemem() (only
 * completely free pages – often ~100 MB on a busy Mac) this counts reclaimable file cache and
 * inactive memory as available. undefined when the output can't be parsed.
 */
export function parseVmStatAvailableMb(vmStat: string, totalBytes: number): number | undefined {
  const pageSize = Number(/page size of (\d+) bytes/.exec(vmStat)?.[1])
  const pages = (label: string) => {
    const match = new RegExp(`^${label}:\\s+(\\d+)\\.`, "m").exec(vmStat)
    return match ? Number(match[1]) : NaN
  }
  const appPages = pages("Anonymous pages") - pages("Pages purgeable")
  const usedPages = appPages + pages("Pages wired down") + pages("Pages occupied by compressor")
  if (!(pageSize > 0) || Number.isNaN(usedPages)) return undefined
  return Math.max(0, (totalBytes - usedPages * pageSize) / MB)
}

/**
 * Memory (MB) the process can still use: the kernel's MemAvailable (free + reclaimable page cache)
 * on Linux, Activity Monitor's "available" on macOS, os.freemem() elsewhere – bounded by a
 * cgroup / container limit.
 */
export function availableMemoryMb(): number {
  let available = os.freemem() / MB
  try {
    const meminfo = fs.readFileSync("/proc/meminfo", "utf8")
    const match = /^MemAvailable:\s+(\d+) kB/m.exec(meminfo)
    if (match) available = Number(match[1]) / 1024
  } catch {}
  if (process.platform === "darwin") {
    try {
      const vmStat = execFileSync("/usr/bin/vm_stat", { encoding: "utf8", timeout: 2000 })
      available = parseVmStatAvailableMb(vmStat, os.totalmem()) ?? available
    } catch {}
  }
  const constrained =
    typeof process.constrainedMemory === "function" ? process.constrainedMemory() : 0
  if (constrained > 0 && constrained < os.totalmem()) {
    available = Math.min(available, (constrained - process.memoryUsage().rss) / MB)
  }
  return Math.max(0, Math.floor(available))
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
  | "LITTLE_GATSBY_WORKER_HEAP_MB"
  | "--max-old-space-size"
  | "--max-old-space-size-percentage"
  | "LITTLE_GATSBY_HEAP_LIMIT"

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
 * arguments (the latter win), or LITTLE_GATSBY_HEAP_LIMIT=<MB>. The `--max-old-space-size` the bin
 * sets when it restarts Node (LITTLE_GATSBY_RESPAWNED) is not one: the bin only restarts Node when
 * the user chose no limit. On Bun only LITTLE_GATSBY_HEAP_LIMIT counts: Bun ignores V8's flags,
 * also in NODE_OPTIONS.
 */
export function userHeapLimit(
  env: NodeJS.ProcessEnv = process.env,
  execArgv: readonly string[] = process.execArgv,
  runtime: Runtime = RUNTIME,
):
  | { mb: number; source: Exclude<WorkerHeapSource, "default" | "LITTLE_GATSBY_WORKER_HEAP_MB"> }
  | undefined {
  if (runtime === "node" && !env.LITTLE_GATSBY_RESPAWNED) {
    const args = [...nodeOptions(env), ...execArgv]
    // (it wins over --max-old-space-size, in every thread)
    const share = percentageLimitMb(args)
    if (share > 0) return { mb: share, source: "--max-old-space-size-percentage" }
    const flag = maxOldSpaceSizeArg(args)
    if (flag > 0) return { mb: flag, source: "--max-old-space-size" }
  }
  const setting = Number(env.LITTLE_GATSBY_HEAP_LIMIT)
  return setting > 0 ? { mb: Math.round(setting), source: "LITTLE_GATSBY_HEAP_LIMIT" } : undefined
}

/**
 * The heap limit (MB) Node gives a thread on this machine when nobody chose one: half the memory, up
 * to about 2 GB (4 GB with 15 GB of memory or more; V8 12). The bin measures it before it restarts
 * Node with a larger limit (LITTLE_GATSBY_NODE_HEAP_MB): afterwards no thread can see it.
 */
export function nodeDefaultHeapMb(
  env: NodeJS.ProcessEnv = process.env,
  execArgv: readonly string[] = process.execArgv,
): number {
  const measured = Number(env.LITTLE_GATSBY_NODE_HEAP_MB)
  if (measured > 0) return Math.round(measured)
  // without a flag this thread has Node's default (worker threads get the same)
  if (
    !env.LITTLE_GATSBY_RESPAWNED &&
    !userHeapLimit({ ...env, LITTLE_GATSBY_HEAP_LIMIT: "" }, execArgv)
  )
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
 * 1. LITTLE_GATSBY_WORKER_HEAP_MB
 * 2. the limit the user chose for Node (see userHeapLimit) – as in plain Node, it applies to every
 *    thread
 * 3. otherwise an equal share of the free memory among the workers and the main thread, never less
 *    than Node's own default (or `minMb`, e.g. for workers that copy the data layer).
 *
 * A limit is a ceiling, not memory set aside: with `--heap-growing-percent` (configureBuildHeap) a
 * heap stays close to its live size whatever the limit, so a generous limit costs no memory – but a
 * low one fails builds V8 would complete. Without it (LITTLE_GATSBY_HEAP_GROWING_PERCENT=0, or
 * LITTLE_GATSBY_HEAP_LIMIT=off) workers get Node's default.
 * A replacement worker gets twice the limit, then the main thread's (both at most the memory that is
 * free when it starts) unless the user chose a limit.
 *
 * On Bun these are budgets (`soft`, see WorkerHeap): LITTLE_GATSBY_WORKER_HEAP_MB,
 * LITTLE_GATSBY_HEAP_LIMIT, or else the share of the free memory, without Node's default as the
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
  const override = Number(env.LITTLE_GATSBY_WORKER_HEAP_MB)
  if (override > 0) return fixed(Math.round(override), "LITTLE_GATSBY_WORKER_HEAP_MB")
  const user = userHeapLimit(env, execArgv, runtime)
  // (a limit for every thread, e.g. --max-old-space-size=6144, is no share of the free memory)
  if (user) return fixed(user.mb, user.source, soft ? undefined : share())
  if (soft) return fixed(share(), "default")
  const floor = Math.max(
    options.nodeDefaultMb ?? nodeDefaultHeapMb(env, execArgv),
    Math.ceil(options.minMb ?? 0),
  )
  const growing = Number(env.LITTLE_GATSBY_HEAP_GROWING_PERCENT ?? 50)
  let first = floor
  if (env.LITTLE_GATSBY_HEAP_LIMIT !== "off" && growing > 0) first = Math.max(floor, share())
  // (internal, for tests: a small first limit that replacements raise – not a user limit)
  const start = Number(env.LITTLE_GATSBY_WORKER_HEAP_START_MB)
  if (start > 0) first = Math.round(start)
  const main = options.mainMb ?? Math.round(v8.getHeapStatistics().heap_size_limit / MB)
  const budgetMb = env.LITTLE_GATSBY_HEAP_LIMIT === "off" ? undefined : share()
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
    return "Bun has no heap limit per thread: worker threads only drop their caches when their heaps reach their budgets (LITTLE_GATSBY_WORKER_HEAP_MB=<MB> sets it). Fewer worker threads (`renderWorkers` in gatsby-config, or LITTLE_GATSBY_RENDER_WORKERS=<n>) need less memory."
  const mainMb = Math.round(v8.getHeapStatistics().heap_size_limit / MB)
  // (a limit the user set for Node is the main thread's, too; its heap limit includes the young
  // generation – up to 192 MB, depending on the V8 version – the workers' limits don't)
  const mainThread =
    (heap.source === "default" || heap.source === "LITTLE_GATSBY_WORKER_HEAP_MB") &&
    mainMb > triedMb + 256
      ? " `renderWorkers: 1` in gatsby-config (or LITTLE_GATSBY_RENDER_WORKERS=1 when it doesn't set" +
        ` renderWorkers) builds all pages in the main thread instead (heap limit ${mainMb} MB).`
      : ""
  if (heap.source === "LITTLE_GATSBY_WORKER_HEAP_MB")
    return `The limit comes from LITTLE_GATSBY_WORKER_HEAP_MB: raise it.${mainThread}`
  if (heap.source !== "default")
    return `Worker threads get the limit you set with ${heap.source}: raise it, or set LITTLE_GATSBY_WORKER_HEAP_MB=<MB> (worker threads only).${mainThread}`
  return `That is about as much as a worker thread gets here: the page, or code that runs for it, needs too much memory (e.g. a very large query result, or an endless loop). LITTLE_GATSBY_WORKER_HEAP_MB=<MB> sets the heap limit of worker threads.${mainThread}`
}

export interface QueryWorkerPlan {
  /** query workers that fit into memory (0 or 1: run queries in the main thread) */
  count: number
  /** estimated memory of one query worker (MB) */
  perWorkerMb: number
  /** heap limits of the workers */
  heap: WorkerHeap
}

/**
 * How many query workers fit into the available memory. Every worker rebuilds the data layer –
 * about as large as the main thread's heap after bootstrap – unless the datastore is shared
 * between threads (`lazy` stores read nodes on demand).
 */
export function planQueryWorkers(
  options: HeapInputs & {
    wanted: number
    heapUsedMb: number
    sharedDatastore: boolean
  },
): QueryWorkerPlan {
  const perWorkerMb = options.sharedDatastore
    ? 512
    : Math.max(512, Math.ceil(options.heapUsedMb * 1.25 + 256))
  const availableMb = options.availableMb ?? availableMemoryMb()
  const fit = Math.max(0, Math.floor((availableMb - MAIN_RESERVE_MB) / perWorkerMb))
  const count = Math.min(options.wanted, fit)
  return {
    count,
    perWorkerMb,
    heap: planWorkerHeap({
      ...options,
      availableMb,
      workers: count,
      // workers that copy the data layer: room for 1.5× their estimate
      minMb: options.sharedDatastore ? 0 : Math.ceil(perWorkerMb * 1.5),
    }),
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
 *   `--heap-growing-percent` keeps heaps closer to their live size (LITTLE_GATSBY_HEAP_GROWING_PERCENT,
 *   0: V8's default)
 * (Bun: JavaScriptCore's heap growth is kept – limiting it with BUN_JSC_* settings cost more time
 * than it saved memory; a smaller worker budget is the better lever, see planWorkerHeap)
 */
export function configureBuildHeap() {
  if (isBun) return
  try {
    v8.setFlagsFromString("--max-old-space-size=0")
    const growing = Number(process.env.LITTLE_GATSBY_HEAP_GROWING_PERCENT ?? 50)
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
 */
export function heapRatio(
  budgetMb?: number,
  runtime: Runtime = RUNTIME,
  usage: () => { heapUsed: number; heapTotal: number } = () => process.memoryUsage(),
): number {
  if (runtime === "bun") {
    if (!budgetMb) return 0
    const { heapUsed, heapTotal } = usage()
    return Math.max(heapUsed, heapTotal) / (budgetMb * MB)
  }
  const heap = v8.getHeapStatistics()
  // (a budget below the limit: the worker's share of the free memory, see WorkerHeap)
  const limit =
    budgetMb && budgetMb * MB < heap.heap_size_limit ? budgetMb * MB : heap.heap_size_limit
  return heap.used_heap_size / limit
}

/**
 * The heap (MB) this thread uses: V8's used heap; Bun: the larger of `heapUsed` and `heapTotal`
 * (see heapRatio)
 */
export function heapUsedMb(runtime: Runtime = RUNTIME): number {
  if (runtime === "bun") {
    const { heapUsed, heapTotal } = process.memoryUsage()
    return Math.max(heapUsed, heapTotal) / MB
  }
  return v8.getHeapStatistics().used_heap_size / MB
}

/**
 * Whether a query worker checks its heap (see createHeapGuard): `used` – the heap in use now, `live`
 * – what was left after the last check (shares of the heap limit), `since` – batches since then,
 * `futile` – the last release freed little.
 */
export function shouldReleaseHeap(
  used: number,
  live: number,
  since: number,
  spacing: number,
  futile = false,
) {
  const threshold = Math.min(0.85, Math.max(0.7, live + 0.15))
  // (at 85% at once – unless the last release freed little: nothing is left to free then)
  return used >= threshold && (since >= spacing || (used >= 0.85 && !futile))
}

/**
 * Drops what a query worker only keeps for reuse (`release`: query engine caches, plugin cache
 * entries, decoded nodes) when its heap fills up, then collects garbage. Called between batches
 * (nothing in flight): at 70% of the heap limit in use – live + 15% when the last release left more,
 * at most 85% – at most every `spacing` batches (8, doubled up to 64 while releases free less than
 * 10%), at 85% at once (unless the last release freed little). A GC runs first: when it frees
 * enough, the pressure was garbage and the caches stay (checks are spaced out further). Those caches
 * are bounded by entries, not bytes: large nodes or many views of a large type could otherwise run a
 * worker out of memory. On Bun `ratio` measures against the worker's budget (heapRatio), without one
 * it is 0 and nothing is released.
 * (LITTLE_GATSBY_HEAP_GUARD=off|always: internal, for tests)
 */
export function createHeapGuard(options: {
  release(): void
  ratio?: () => number
  /** `full`: a memory-reducing GC (after a release), else a plain major GC */
  gc?: (full: boolean) => void
  env?: NodeJS.ProcessEnv
}) {
  const mode = (options.env ?? process.env).LITTLE_GATSBY_HEAP_GUARD
  const ratio = options.ratio ?? heapRatio
  const gc = options.gc ?? ((full: boolean) => collectGarbage(full))
  let since = Infinity
  let live = 0
  let spacing = 8
  let futile = false
  let releases = 0
  let checked = false
  let checks = 0
  return {
    get releases() {
      return releases
    },
    /** heap checks so far (each collected garbage) */
    get checks() {
      return checks
    },
    /** the share of the heap in use after the last check (garbage collected), 0: none yet */
    get live() {
      return checked ? live : 0
    },
    /**
     * Forgets what the last checks found (e.g. the budget it measures against was lowered): the
     * next batch is checked
     */
    rebase() {
      since = Infinity
      live = 0
      spacing = 8
      futile = false
      checked = false
    },
    afterBatch() {
      if (mode === "off") return
      since++
      let used = ratio()
      if (mode !== "always") {
        if (!shouldReleaseHeap(used, live, since, spacing, futile)) return
        // the heap in use includes garbage: collect it first, drop the caches only when that
        // didn't help (and check less often while it is garbage)
        gc(false)
        used = ratio()
        since = 0
        checked = true
        checks++
        if (used < Math.min(0.85, Math.max(0.7, live + 0.15))) {
          live = used
          spacing = Math.min(64, spacing * 2)
          return
        }
      }
      options.release()
      gc(true)
      const after = ratio()
      futile = used - after < 0.1
      spacing = futile ? Math.min(64, spacing * 2) : 8
      live = after
      since = 0
      checked = true
      checks++
      releases++
    },
  }
}

/**
 * A full, memory-reducing GC (releases heap pages, not only objects) – e.g. before workers start.
 * `full = false`: a plain major GC.
 */
export function collectGarbage(full = true) {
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
