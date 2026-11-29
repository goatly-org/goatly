/**
 * What the main thread and the query workers share to run pages with the WASM data side (see
 * host.ts): a page's variables for a batch, its result JSON, the counters of a build and the
 * mismatch log of verify mode.
 */
import fs from "node:fs"
import type { Page } from "../types"

/** pages per call into WASM */
export const WASM_BATCH = 64

/**
 * The slots of a build's counters (Int32; shared with the query workers): the store's status,
 * counters, the fallback reasons, then each query's plan id.
 */
export const WasmState = {
  /** 0: building, 1: sealed, 2: failed or stopped (every page runs in JS) */
  STATUS: 0,
  OK: 1,
  FALLBACK: 2,
  MISMATCH: 3,
  TRAPS: 4,
  /** µs in runBatch, summed over the threads (wraps after 35 minutes: only for stats) */
  MICROS: 5,
  REASONS: 6,
  PLANS: 32,
} as const

/** a query worker's call gate (see host.ts' WasmWorkerOptions): in a call / about to be stopped */
export const GATE_CALL = 1
export const GATE_STOPPED = 2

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

/**
 * The variables of a page for its plan (`names`: the query's declared variables), as JSON:
 * undefined when one can't go to WASM as it is (the page runs in JS).
 */
export function pageVars(page: Page, names: readonly string[]): string | undefined {
  const source: Record<string, unknown> = { ...page, ...page.context }
  const vars: Record<string, unknown> = {}
  for (const name of names) {
    const value = source[name]
    if (value === undefined) continue
    if (!plainValue(value)) return undefined
    vars[name] = value
  }
  return JSON.stringify(vars)
}

/** the page's resultJson, as `JSON.stringify({ data, pageContext: page.context })` writes it */
export const resultJsonOf = (page: Page, data: string) =>
  page.context === undefined
    ? `{"data":${data}}`
    : `{"data":${data},"pageContext":${JSON.stringify(page.context)}}`

/** counts a batch's results in the build's counters */
export function countResults(
  state: Int32Array,
  results: ReadonlyArray<{ status: number; reason: string }>,
  reasons: readonly string[],
  micros: number,
) {
  Atomics.add(state, WasmState.MICROS, Math.round(micros))
  for (const r of results) {
    if (r.status === 0) Atomics.add(state, WasmState.OK, 1)
    else {
      Atomics.add(state, WasmState.FALLBACK, 1)
      const reason = reasons.indexOf(r.reason)
      if (reason >= 0) Atomics.add(state, WasmState.REASONS + reason, 1)
    }
  }
}

/** the most mismatches verify mode writes to its file */
const MISMATCHES_WRITTEN = 50

/** verify mode: a page whose WASM result differs from the JS one (counted, the first ones logged) */
export function recordMismatch(
  state: Int32Array,
  file: string,
  entry: { path: string; wasm: unknown; js: unknown },
) {
  const n = Atomics.add(state, WasmState.MISMATCH, 1)
  if (n >= MISMATCHES_WRITTEN) return
  try {
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`)
  } catch {}
}

/** whether a WASM result is the JS one: the same resultJson and dependencies, no JS errors */
export function sameResult(
  wasm: { resultJson: string; n: readonly string[]; c: readonly string[] },
  js: { resultJson: string; n?: readonly string[]; c?: readonly string[]; errors: number },
) {
  return (
    !js.errors &&
    wasm.resultJson === js.resultJson &&
    js.n !== undefined &&
    js.c !== undefined &&
    js.n.join("\n") === wasm.n.join("\n") &&
    js.c.join("\n") === wasm.c.join("\n")
  )
}
