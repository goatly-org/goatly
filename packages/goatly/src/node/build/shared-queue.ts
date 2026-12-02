/**
 * The query workers' work queue in a shared WebAssembly memory (the crate of @goatly/wasm,
 * sched.rs; docs/experiments-wasm-scheduling.md), used by every build with query workers – there is
 * no switch. Workers take their batches themselves instead of one message round trip per batch
 * through the main thread (build/query-workers.ts, build/query-worker.ts); the main thread still
 * gets every batch's results by message, and reads from the shared memory what a worker held when
 * it is gone. Only where goatly-data.wasm can't be loaded (not built, no shared WebAssembly
 * memory) the workers get their pages by message.
 *
 * GOATLY_DISPATCH_STATS=1 measures both ways alike: how long workers waited for their next batch,
 * and what the pool cost the main thread.
 */
import { serialize } from "node:v8"
import type { SchedHost, SchedRun, SchedRunData, SchedWorkerData } from "@goatly/wasm"
import { reporter } from "../reporter"
import { loadWasmRuntime } from "../wasm-data/host"
import type { WorkItem } from "./query-worker"

export type { SchedHost, SchedRun, SchedRunData, SchedWorkerData }

const on = (value: string | undefined) => {
  const v = value?.trim().toLowerCase()
  return v === "1" || v === "true" || v === "on"
}

export const dispatchStatsWanted = (env: NodeJS.ProcessEnv = process.env) =>
  on(env.GOATLY_DISPATCH_STATS)

/** the queue's memory of a build, when goatly-data.wasm can be loaded */
export async function createSharedQueue(
  env: NodeJS.ProcessEnv = process.env,
): Promise<SchedHost | undefined> {
  const runtime = await loadWasmRuntime(env)
  if ("unavailable" in runtime) {
    // (a missing module is warned about once, by the page queries' side: wasm-data/host.ts)
    reporter.verbose(
      `the query workers get their pages by message, not from a shared queue: ${runtime.unavailable}`,
    )
    return undefined
  }
  try {
    const host = runtime.lib.createSchedHost({ module: runtime.module })
    reporter.verbose("query workers take their pages from a shared queue")
    return host
  } catch (e) {
    reporter.warn(
      `The query workers get their pages by message, not from a shared queue: ${(e as Error)?.message ?? e}`,
    )
    return undefined
  }
}

/**
 * A run's queue: every item as the bytes a worker decodes when it takes it (the structured clone
 * a message would carry), once, in the shared memory
 */
export function startSharedRun(host: SchedHost, items: readonly WorkItem[]): SchedRun {
  return host.start(items.map((item) => serialize(item)))
}

/** how a worker sizes its batches (the main thread's numbers when it hands them out itself) */
export interface QueueTuning {
  /** pages per query batch, by attempt level */
  queryBatch: [number, number, number]
  firstBatch: number
  flushChunk: number
  bufferShare: number
  batchShare: number
  heapParkRatio: number
  /** the worker's heap limit (MB), when it has one, and the heap assumed when it has none */
  limitMb?: number
  unlimitedHeapMb: number
}

/** what waiting for the next batch cost a worker (GOATLY_DISPATCH_STATS) */
export interface DispatchStats {
  /** batches a worker got right after it finished one */
  batches: number
  /** the time (ms) between the results of a batch and the items of the next, in total and at most */
  waitMs: number
  maxWaitMs: number
  /** the most heap (MB) the worker had in use after a batch */
  heapPeakMb: number
}

export const emptyDispatchStats = (): DispatchStats => ({
  batches: 0,
  waitMs: 0,
  maxWaitMs: 0,
  heapPeakMb: 0,
})

export function addDispatchStats(sum: DispatchStats, stats: DispatchStats | undefined) {
  if (!stats) return
  sum.batches += stats.batches
  sum.waitMs += stats.waitMs
  sum.maxWaitMs = Math.max(sum.maxWaitMs, stats.maxWaitMs)
  sum.heapPeakMb = Math.max(sum.heapPeakMb, stats.heapPeakMb)
}
