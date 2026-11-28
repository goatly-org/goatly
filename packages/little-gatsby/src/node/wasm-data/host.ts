/**
 * The main thread's side of the WASM data side (LITTLE_GATSBY_WASM_DATA, see
 * packages/little-gatsby-wasm/DATA-SIDE-DESIGN.md): lowers the page queries, creates the shared
 * memory the query workers attach to, and – once the workers were spawned, while they start –
 * builds and seals the node store from the persisted logfile datastore.
 *
 * - `LITTLE_GATSBY_WASM_DATA=1`: queries the WASM side supports run there (one call per batch of
 *   pages), the others in JS. `=verify`: both run, the JS result is used, differences are
 *   counted and written to `.cache/wasm-data-mismatch.jsonl` (`LITTLE_GATSBY_WASM_DATA_STRICT=1`:
 *   the build fails on any).
 * - `LITTLE_GATSBY_WASM_DATA_MIN` (default 2000): the least pages to query with WASM-supported
 *   queries; below it the store is not built (warm and small incremental builds stay on JS).
 * - `LITTLE_GATSBY_WASM_DATA_FILE`: the module (default: little-gatsby-wasm's dist/lg-data.wasm).
 *
 * Only query workers use it; queries in the main thread (small or incremental builds) run in JS.
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { GraphQLSchema } from "../gql"
import { preparedDocument } from "../query/graphql-runner"
import { reporter } from "../reporter"
import { lowerQuery, type PlanIR, type Sel } from "./lower"
import {
  REASONS,
  createDataHost,
  loadDataModule,
  type DataHost,
  type DataWorkerData,
  type StoreType,
} from "./runtime"

export type WasmDataMode = "on" | "verify"

/** the flag (undefined: off) */
export function wasmDataMode(env: NodeJS.ProcessEnv = process.env): WasmDataMode | undefined {
  const value = env.LITTLE_GATSBY_WASM_DATA?.toLowerCase()
  if (!value || value === "0" || value === "false" || value === "off") return undefined
  return value === "verify" ? "verify" : "on"
}

/**
 * The slots of the state shared with the workers (Int32): the store's status, counters the
 * workers add to, the fallback reasons, then each query's plan id.
 */
export const WasmState = {
  /** 0: building, 1: sealed, 2: failed (the workers run every page in JS) */
  STATUS: 0,
  OK: 1,
  FALLBACK: 2,
  MISMATCH: 3,
  TRAPS: 4,
  /** µs in runBatch, summed over the workers (wraps after 35 minutes: only for stats) */
  MICROS: 5,
  REASONS: 6,
  PLANS: 32,
} as const

/** what a query worker gets (structured-cloneable) */
export interface WasmWorkerOptions {
  data: DataWorkerData
  /** Int32 slots, see WasmState */
  state: SharedArrayBuffer
  /** the declared variables of each query (by index in `queryTexts`) */
  planVars: Array<string[] | null>
  verify: boolean
  /** verify: where mismatches are written */
  mismatchFile: string
  /**
   * Int32 call gates, one per worker (`gate`: this worker's): the GATE_CALL bit while it is in a
   * call into the shared memory, the GATE_STOPPED bit once the main thread is about to terminate
   * it (the worker makes no call after that)
   */
  gates: SharedArrayBuffer
  gate: number
}

export const GATE_CALL = 1
export const GATE_STOPPED = 2
/** workers (and their replacements) of a build that get the WASM data side */
const GATES = 256
/** the longest a worker's termination waits for its call to return */
const STOP_WAIT_MS = 10_000

export interface WasmData {
  mode: WasmDataMode
  /** queries the lowering supports (the store may still reject some) */
  lowered: number
  /**
   * the options of one more worker (a stack and TLS block of its own); undefined: it runs its
   * queries in JS (a worker died in a call, or too many workers)
   */
  workerOptions(): WasmWorkerOptions | undefined
  /** before a worker is terminated: waits until it is out of its call (see GATE_STOPPED) */
  stopWorker(options: WasmWorkerOptions): void
  /** a worker exited: if it was in a call, the shared memory is not used any more */
  workerExited(options: WasmWorkerOptions): void
  /** builds and seals the store (synchronous: call it right after spawning the workers) */
  build(): void
  /** the counters of the workers, as a line for the log */
  summary(): string
  mismatches(): number
  close(): void
}

/** dist/lg-data.wasm of little-gatsby-wasm (from src/node/wasm-data or dist/node/wasm-data) */
function defaultWasmFile() {
  const here = path.dirname(fileURLToPath(import.meta.url))
  return path.resolve(here, "../../../../little-gatsby-wasm/dist/lg-data.wasm")
}

/** the fields each type's plans read (lgd_init's projection; `id` comes from the record header) */
export function projectionOf(irs: Array<PlanIR | undefined>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  const add = (type: string, field?: string) => {
    let s = out.get(type)
    if (!s) out.set(type, (s = new Set()))
    if (field !== undefined && field !== "id") s.add(field)
  }
  const sel = (items: Sel, type: string | undefined) => {
    for (const [, op] of items) {
      switch (op.k) {
        case "leaf":
        case "date":
          if (type) add(type, op.field)
          break
        case "object":
          if (type) add(type, op.field)
          sel(op.sel, undefined)
          break
        case "link":
          if (type) add(type, op.field)
          add(op.target)
          sel(op.sel, op.target)
          break
        case "findOne":
          add(op.type)
          sel(op.sel, op.type)
          break
        case "findMany":
          add(op.type)
          for (const s of op.sort) add(op.type, s.path[0])
          if (op.filter) {
            if ("link" in op.filter) {
              add(op.type, op.filter.link)
              add(op.filter.target)
            } else add(op.type, op.filter.path[0])
          }
          for (const [, c] of op.sel)
            if (typeof c === "object" && "nodes" in c) sel(c.nodes, op.type)
          break
      }
    }
  }
  for (const ir of irs) if (ir) sel(ir.root, undefined)
  return out
}

/** the logfile store's image (see LogFileDataStore.persistedImage) */
interface ImageSource {
  persistedImage?(): { types: StoreType[]; structures: unknown[]; dataPath: string } | undefined
}

/**
 * Prepares the WASM data side for the query workers of a build, or undefined (flag off, or it
 * can't be used: a warning says why where it's unexpected). `components`: component path → index
 * in `queryTexts`; `queryComponents`: the pages to query, by component path.
 */
export function prepareWasmData(input: Parameters<typeof prepare>[0]): WasmData | undefined {
  try {
    return prepare(input)
  } catch (e) {
    reporter.warn(
      `LITTLE_GATSBY_WASM_DATA is ignored: the WASM data side could not be prepared: ${(e as Error)?.message ?? e}`,
    )
    return undefined
  }
}

function prepare(input: {
  ds: unknown
  schema: GraphQLSchema
  queryTexts: string[]
  componentQueries: Record<string, number>
  /** component paths of the pages whose queries run */
  dirtyComponents: string[]
  cacheDir: string
  env?: NodeJS.ProcessEnv
}): WasmData | undefined {
  const env = input.env ?? process.env
  const mode = wasmDataMode(env)
  if (!mode) return undefined
  const off = (reason: string, warn = false) => {
    if (warn) reporter.warn(`LITTLE_GATSBY_WASM_DATA is ignored: ${reason}`)
    else reporter.verbose(`wasm-data: not used: ${reason}`)
    return undefined
  }
  const source = input.ds as ImageSource
  if (typeof source.persistedImage !== "function")
    return off("the datastore is not the logfile datastore", true)
  if (typeof SharedArrayBuffer === "undefined" || typeof WebAssembly === "undefined")
    return off("no shared WebAssembly memory in this runtime", true)
  // lowering (each query once)
  const irs: Array<PlanIR | undefined> = []
  const planVars: Array<string[] | null> = []
  const reasons: string[] = []
  for (const query of input.queryTexts) {
    const prepared = preparedDocument(query, input.schema)
    const lowered = prepared.errors.length
      ? { unsupported: "the query has errors" }
      : lowerQuery(input.schema, prepared.document)
    if ("ir" in lowered) {
      irs.push(lowered.ir)
      planVars.push(lowered.vars)
      reasons.push("")
    } else {
      irs.push(undefined)
      planVars.push(null)
      reasons.push(lowered.unsupported)
    }
  }
  const componentsOf = (index: number) =>
    Object.entries(input.componentQueries)
      .filter(([, i]) => i === index)
      .map(([c]) => path.basename(c))
  const logReasons = (why: string[]) => {
    why.forEach((reason, i) => {
      if (reason) reporter.verbose(`wasm-data: ${componentsOf(i).join(", ")}: ${reason}`)
    })
  }
  const eligible = input.dirtyComponents.filter((c) => {
    const index = input.componentQueries[c]
    return index !== undefined && irs[index] !== undefined
  }).length
  const min = Number(env.LITTLE_GATSBY_WASM_DATA_MIN)
  const threshold = Number.isFinite(min) && min >= 0 && env.LITTLE_GATSBY_WASM_DATA_MIN ? min : 2000
  if (!eligible || eligible < threshold) {
    logReasons(reasons)
    return off(`${eligible} pages with supported queries (fewer than ${threshold})`)
  }
  const image = source.persistedImage()
  if (!image) return off("the datastore is partitioned or not persisted", true)
  const file = env.LITTLE_GATSBY_WASM_DATA_FILE || defaultWasmFile()
  let mod: WebAssembly.Module | undefined
  let host: DataHost
  try {
    mod = loadDataModule(file)
    if (!mod) return off(`${file} is missing (pnpm --filter little-gatsby-wasm build:data)`, true)
    host = createDataHost({ module: mod, dataPath: image.dataPath })
  } catch (e) {
    return off(`the WASM module could not be loaded: ${(e as Error)?.message ?? e}`, true)
  }
  const stateBuffer = new SharedArrayBuffer((WasmState.PLANS + input.queryTexts.length) * 4)
  const state = new Int32Array(stateBuffer)
  for (let i = 0; i < input.queryTexts.length; i++) state[WasmState.PLANS + i] = -1
  const mismatchFile = path.join(input.cacheDir, "wasm-data-mismatch.jsonl")
  if (mode === "verify") fs.rmSync(mismatchFile, { force: true })
  let closed = false
  const gatesBuffer = new SharedArrayBuffer(GATES * 4)
  const gates = new Int32Array(gatesBuffer)
  let nextGate = 0
  /** a worker exited (or was terminated) in a call: its allocator lock may be held for good */
  let poisoned = false
  const poison = (why: string) => {
    if (poisoned) return
    poisoned = true
    // (workers check it before each call: no new calls; the main thread makes none either)
    Atomics.store(state, WasmState.STATUS, 2)
    reporter.warn(`The WASM data side is not used any more – the page queries run in JS: ${why}`)
  }
  return {
    mode,
    lowered: irs.filter(Boolean).length,
    workerOptions() {
      if (poisoned || closed || nextGate >= GATES) return undefined
      return {
        data: host.workerData(),
        state: stateBuffer,
        planVars,
        verify: mode === "verify",
        mismatchFile,
        gates: gatesBuffer,
        gate: nextGate++,
      }
    },
    stopWorker(options) {
      // (a flag first: a worker between two calls must not start the next one – waiting for an idle
      // moment only could wait for good)
      Atomics.or(gates, options.gate, GATE_STOPPED)
      const deadline = performance.now() + STOP_WAIT_MS
      for (;;) {
        const now = Atomics.load(gates, options.gate)
        if (!(now & GATE_CALL)) return
        const left = deadline - performance.now()
        if (left <= 0) return poison("a query worker was stopped in a call that did not return")
        Atomics.wait(gates, options.gate, now, left)
      }
    },
    workerExited(options) {
      if (Atomics.or(gates, options.gate, GATE_STOPPED) & GATE_CALL)
        poison("a query worker exited during a call")
      // (its stack and TLS block: a replacement gets new ones. Not once a thread may have died
      // holding the allocator's lock)
      else if (!poisoned) host.releaseWorker(options.data)
    },
    build() {
      try {
        const projection = projectionOf(irs)
        // (types the plans read that have no nodes – e.g. Author without authors – are empty
        // types of the store, with an index no record uses)
        const types = [...image.types]
        let free = Math.max(-1, ...types.map((t) => t.index)) + 1
        for (const name of projection.keys())
          if (!types.some((t) => t.name === name))
            types.push({ name, index: free++, addresses: new Float64Array(0) })
        const res = host.build({
          types,
          projection,
          structures: image.structures,
          plans: irs,
        })
        res.planIds.forEach((id, i) => (state[WasmState.PLANS + i] = id))
        logReasons(
          res.reasons.map((r, i) => (irs[i] ? (res.planIds[i]! < 0 ? r : "") : reasons[i]!)),
        )
        const accepted = res.planIds.filter((id) => id >= 0).length
        const mb = (host.committedBytes() / 1048576).toFixed(0)
        reporter.verbose(
          `wasm-data: store of ${image.types.reduce((n, t) => n + t.addresses.length, 0)} nodes built in ${(res.ms / 1000).toFixed(2)}s, ${mb} MB shared memory, ${accepted} of ${input.queryTexts.length} queries in WASM${res.stats.ms ? ` (${JSON.stringify(res.stats.ms)})` : ""}`,
        )
        Atomics.store(state, WasmState.STATUS, accepted ? 1 : 2)
      } catch (e) {
        Atomics.store(state, WasmState.STATUS, 2)
        reporter.warn(
          `The WASM data side could not build its store – the page queries run in JS: ${(e as Error)?.message ?? e}`,
        )
      }
      Atomics.notify(state, WasmState.STATUS)
    },
    summary() {
      const ok = Atomics.load(state, WasmState.OK)
      const fallback = Atomics.load(state, WasmState.FALLBACK)
      const traps = Atomics.load(state, WasmState.TRAPS)
      const ms = Atomics.load(state, WasmState.MICROS) / 1000
      const why = REASONS.map((r, i) => [r, Atomics.load(state, WasmState.REASONS + i)] as const)
        .filter(([, n]) => n > 0)
        .map(([r, n]) => `${r}: ${n}`)
      return `wasm-data: ${ok} pages in WASM (${(ms / 1000).toFixed(2)}s in the workers), ${fallback} fallbacks${why.length ? ` (${why.join(", ")})` : ""}${traps ? `, ${traps} worker(s) trapped` : ""}${mode === "verify" ? `, ${Atomics.load(state, WasmState.MISMATCH)} mismatches` : ""}`
    },
    mismatches: () => Atomics.load(state, WasmState.MISMATCH),
    close() {
      if (closed) return
      closed = true
      host.close()
    },
  }
}
