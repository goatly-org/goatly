/**
 * A query worker's side of the WASM data side (see host.ts): attaches to the shared store once it
 * is sealed, and runs batches of pages – one call per batch, which returns each page's `data` JSON
 * and dependencies (`n`/`c` exactly as `serializeDependencies` writes them).
 */
import fs from "node:fs"
import type { Page } from "../types"
import { GATE_CALL, WasmState, type WasmWorkerOptions } from "./host"
import { REASONS, attachData, type BatchResult } from "./runtime"

/** pages per call */
export const WASM_BATCH = 64

/** a variable value JSON writes as GraphQL reads it (anything else: the page runs in JS) */
function plainValue(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true
  if (typeof value === "number") return Number.isFinite(value)
  if (Array.isArray(value))
    return value.every(
      (v) =>
        v === null ||
        typeof v === "string" ||
        typeof v === "boolean" ||
        (typeof v === "number" && Number.isFinite(v)),
    )
  return false
}

export interface WasmPage {
  page: Page
  planId: number
  vars: string
}

export function createWasmRunner(options: WasmWorkerOptions) {
  const state = new Int32Array(options.state)
  const gates = new Int32Array(options.gates)
  let data: ReturnType<typeof attachData> | undefined
  /** off for this worker: the store failed, or a call trapped */
  let off = false
  let mismatchesWritten = 0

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
      data = attachData(options.data)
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
      const source: Record<string, unknown> = { ...page, ...page.context }
      const vars: Record<string, unknown> = {}
      for (const name of names) {
        const value = source[name]
        if (value === undefined) continue
        if (!plainValue(value)) return undefined
        vars[name] = value
      }
      return { page, planId, vars: JSON.stringify(vars) }
    },
    /** runs a batch; undefined when the call trapped (this worker stops using WASM) */
    run(pages: WasmPage[]): BatchResult[] | undefined {
      if (!data || off) return undefined
      // (the main thread stopped using the store: a worker died in a call)
      if (Atomics.load(state, WasmState.STATUS) !== 1) {
        off = true
        return undefined
      }
      // (not while the main thread is about to terminate this worker: see host.ts' gates)
      if (Atomics.compareExchange(gates, options.gate, 0, GATE_CALL) !== 0) {
        off = true
        return undefined
      }
      const t = performance.now()
      let results: BatchResult[]
      try {
        results = data.runBatch(pages)
      } catch (e) {
        off = true
        Atomics.add(state, WasmState.TRAPS, 1)
        process.stderr.write(
          `wasm-data: a call trapped – this worker runs its queries in JS: ${(e as Error)?.message ?? e}\n`,
        )
        return undefined
      } finally {
        Atomics.and(gates, options.gate, ~GATE_CALL)
        Atomics.notify(gates, options.gate)
      }
      Atomics.add(state, WasmState.MICROS, Math.round((performance.now() - t) * 1000))
      for (const r of results) {
        if (r.status === 0) Atomics.add(state, WasmState.OK, 1)
        else {
          Atomics.add(state, WasmState.FALLBACK, 1)
          const reason = REASONS.indexOf(r.reason)
          if (reason >= 0) Atomics.add(state, WasmState.REASONS + reason, 1)
        }
      }
      return results
    },
    /** verify: a page whose WASM result differs from the JS one */
    mismatch(entry: { path: string; wasm: unknown; js: unknown }) {
      const n = Atomics.add(state, WasmState.MISMATCH, 1)
      if (n >= 50 || mismatchesWritten >= 50) return
      mismatchesWritten++
      try {
        fs.appendFileSync(options.mismatchFile, `${JSON.stringify(entry)}\n`)
      } catch {}
    },
    /** this worker's private WASM bytes */
    threadBytes: () => (data ? data.threadBytes() : 0),
  }
}

export type WasmRunner = ReturnType<typeof createWasmRunner>
