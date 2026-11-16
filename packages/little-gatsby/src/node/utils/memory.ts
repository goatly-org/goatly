import fs from "node:fs"
import os from "node:os"

const MB = 1024 * 1024

/**
 * Memory (MB) the process can still use: the kernel's MemAvailable (free + reclaimable page cache)
 * on Linux, os.freemem() elsewhere – bounded by a cgroup / container limit.
 */
export function availableMemoryMb(): number {
  let available = os.freemem() / MB
  try {
    const meminfo = fs.readFileSync("/proc/meminfo", "utf8")
    const match = /^MemAvailable:\s+(\d+) kB/m.exec(meminfo)
    if (match) available = Number(match[1]) / 1024
  } catch {}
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
