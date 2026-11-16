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

export interface QueryWorkerPlan {
  /** query workers that fit into memory (0 or 1: run queries in the main thread) */
  count: number
  /** estimated memory of one query worker (MB) */
  perWorkerMb: number
  /** heap limit to give each worker (MB) */
  heapLimitMb: number
}

/**
 * How many query workers fit into the available memory. Every worker rebuilds the data layer –
 * about as large as the main thread's heap after bootstrap – unless the datastore is shared
 * between threads (`lazy` stores read nodes on demand).
 */
export function planQueryWorkers(options: {
  wanted: number
  heapUsedMb: number
  sharedDatastore: boolean
  availableMb?: number
}): QueryWorkerPlan {
  const perWorkerMb = options.sharedDatastore
    ? 512
    : Math.max(512, Math.ceil(options.heapUsedMb * 1.25 + 256))
  // keep head room for the main thread (rendering, page-data, Vite)
  const available = (options.availableMb ?? availableMemoryMb()) - 1024
  const fit = Math.max(0, Math.floor(available / perWorkerMb))
  // V8 lets a heap grow towards its limit before it collects old garbage: workers of a shared store
  // need little (nodes are read on demand), a lower limit keeps their peak close to that
  const override = Number(process.env.LITTLE_GATSBY_WORKER_HEAP_MB)
  return {
    count: Math.min(options.wanted, fit),
    perWorkerMb,
    heapLimitMb:
      override > 0
        ? override
        : options.sharedDatastore
          ? 1536
          : Math.max(2048, Math.ceil(perWorkerMb * 1.5)),
  }
}

const isBun = typeof (process.versions as Record<string, string | undefined>).bun === "string"

/**
 * V8 settings for a build (Node only, process-wide, read by isolates created afterwards):
 * - `--max-old-space-size` given to the main thread (the bin sets 75% of the memory) would also be
 *   every worker's limit and override their `resourceLimits`: reset, so worker limits apply
 * - V8 lets a heap grow to about 4× its live size before a major GC once its limit is 2 GB or more;
 *   `--heap-growing-percent` keeps heaps closer to their live size (LITTLE_GATSBY_HEAP_GROWING_PERCENT,
 *   0: V8's default)
 */
export function configureBuildHeap() {
  if (isBun) return
  try {
    v8.setFlagsFromString("--max-old-space-size=0")
    const growing = Number(process.env.LITTLE_GATSBY_HEAP_GROWING_PERCENT ?? 50)
    if (growing > 0) v8.setFlagsFromString(`--heap-growing-percent=${Math.round(growing)}`)
  } catch {}
}

/** A full, memory-reducing GC (releases heap pages, not only objects) – e.g. before workers start. */
export function collectGarbage() {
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
    gc!({ type: "major", execution: "sync", flavor: "last-resort" })
  } catch {}
}
