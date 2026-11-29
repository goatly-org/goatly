/**
 * A query worker's side of the WASM data side (see host.ts): attaches to the shared store once it
 * is sealed, and runs batches of pages – one call per batch, which returns each page's `data` JSON
 * and dependencies (`n`/`c` exactly as `serializeDependencies` writes them).
 */
import {
  CallRefused,
  REASONS,
  attachData,
  type BatchPage,
  type BatchResult,
  type CallGate,
} from "little-gatsby-wasm"
import type { Page } from "../types"
import type { WasmWorkerOptions } from "./host"
import { GATE_CALL, WasmState, countResults, pageVars, recordMismatch } from "./runner"

export { WASM_BATCH, resultJsonOf, sameResult } from "./runner"

export interface WasmPage extends BatchPage {
  page: Page
}

export function createWasmRunner(options: WasmWorkerOptions) {
  const state = new Int32Array(options.state)
  const gates = new Int32Array(options.gates)
  let data: ReturnType<typeof attachData> | undefined
  /** off for this worker: the store failed, a call trapped, it was detached or is being stopped */
  let off = false
  /**
   * around each export call that can take the shared allocator's lock – not around the JS that
   * encodes and decodes a batch, where a worker can run out of heap: see host.ts' gates
   */
  const gate: CallGate = {
    // (not while the main thread is about to terminate this worker)
    enter: () => Atomics.compareExchange(gates, options.gate, 0, GATE_CALL) === 0,
    leave() {
      Atomics.and(gates, options.gate, ~GATE_CALL)
      Atomics.notify(gates, options.gate)
    },
  }

  /** attached once the store is sealed (the main thread seals it before the first query) */
  const ready = (): boolean => {
    if (off) return false
    if (data) return true
    const status = Atomics.load(state, WasmState.STATUS)
    if (status === 0) return false
    if (status !== 1) {
      off = true
      return false
    }
    try {
      data = attachData(options.data, gate)
    } catch (e) {
      off = true
      Atomics.add(state, WasmState.TRAPS, 1)
      process.stderr.write(`wasm-data: attaching failed: ${(e as Error)?.message ?? e}\n`)
    }
    return !!data
  }

  return {
    verify: options.verify,
    /** the page as a WASM page, or undefined (its query, or its variables, run in JS) */
    page(page: Page, index: number | undefined): WasmPage | undefined {
      if (index === undefined || !ready()) return undefined
      const planId = Atomics.load(state, WasmState.PLANS + index)
      const names = options.planVars[index]
      if (planId < 0 || !names) return undefined
      const vars = pageVars(page, names)
      return vars === undefined ? undefined : { page, planId, vars }
    },
    /** runs a batch; undefined when it can't (this worker stops using WASM) */
    run(pages: WasmPage[]): BatchResult[] | undefined {
      if (!data || off) return undefined
      // (the main thread stopped using the store: a worker died in a call)
      if (Atomics.load(state, WasmState.STATUS) !== 1) {
        off = true
        return undefined
      }
      const t = performance.now()
      let results: BatchResult[]
      try {
        results = data.runBatch(pages)
      } catch (e) {
        off = true
        // (the main thread is about to terminate this worker: these pages run in JS meanwhile)
        if (e instanceof CallRefused) return undefined
        Atomics.add(state, WasmState.TRAPS, 1)
        process.stderr.write(
          `wasm-data: a call trapped – this worker runs its queries in JS: ${(e as Error)?.message ?? e}\n`,
        )
        return undefined
      }
      countResults(state, results, REASONS, (performance.now() - t) * 1000)
      return results
    },
    /** verify: a page whose WASM result differs from the JS one */
    mismatch(entry: { path: string; wasm: unknown; js: unknown }) {
      recordMismatch(state, options.mismatchFile, entry)
    },
    /** this worker's private WASM bytes */
    threadBytes: () => (data ? data.threadBytes() : 0),
    /** frees this worker's buffers: it runs no more batches (before it is shut down) */
    detach() {
      if (!data || off) return
      off = true
      data.detach()
    },
  }
}

export type WasmRunner = ReturnType<typeof createWasmRunner>
