/**
 * The WASM data side of the page queries (docs/architecture-wasm-data.md): page queries run in
 * goatly-data.wasm (the package @goatly/wasm) – in the query workers and in the main thread –
 * and in JS where it can't run them.
 *
 * Per build (or per run of query workers): the page queries are lowered to plans (lower.ts); the
 * node store is built in one shared WebAssembly memory from the logfile datastore's segment files
 * and sealed; pages then run in
 * batches, one call per batch, which returns each page's `data` JSON and dependencies (byte for
 * byte what the JS path writes). The JS path stays for everything else:
 * queries the lowering does not support (custom resolvers, SitePage, …), pages WASM answers with
 * a fallback, datastores without a store image, runtimes without shared WebAssembly memory, or a
 * missing module (a warning).
 *
 * `GOATLY_WASM_DATA=0` runs every page query in JS. `=verify` runs the supported pages in
 * both, uses the JS result and writes differences to `.cache/wasm-data-mismatch.jsonl`
 * (`GOATLY_WASM_DATA_STRICT=1`: the build fails on any). `GOATLY_WASM_DATA_FILE`:
 * another goatly-data.wasm.
 */
import fs from "node:fs"
import path from "node:path"
import type {
  BatchPage,
  BatchResult,
  DataHost,
  DataSegment,
  DataWorkerData,
  PlanIR,
  StoreType,
} from "@goatly/wasm"
import type { GraphQLSchema } from "../gql"
import { preparedDocument } from "../query/graphql-runner"
import { reporter } from "../reporter"
import type { Page } from "../types"
import { lowerQuery } from "./lower"
import {
  GATE_CALL,
  GATE_STOPPED,
  WASM_BATCH,
  WasmState,
  countResults,
  pageVars,
  recordMismatch,
  resultJsonOf,
  sameResult,
} from "./runner"

type Lib = typeof import("@goatly/wasm")

export type WasmDataMode = "on" | "off" | "verify"

/** GOATLY_WASM_DATA: on unless `0` (`false`, `off`); `verify` runs both paths */
export function wasmDataMode(env: NodeJS.ProcessEnv = process.env): WasmDataMode {
  const value = env.GOATLY_WASM_DATA?.trim().toLowerCase()
  if (value === "0" || value === "false" || value === "off") return "off"
  return value === "verify" ? "verify" : "on"
}

// ---- the module ----------------------------------------------------------------------------------

type Runtime = { lib: Lib; module: WebAssembly.Module } | { unavailable: string; warn: boolean }
const runtimes = new Map<string, Promise<Runtime>>()
const warned = new Set<string>()

/** the package and its compiled module (once per process and file) */
function loadRuntime(env: NodeJS.ProcessEnv): Promise<Runtime> {
  const key = env.GOATLY_WASM_DATA_FILE || ""
  let runtime = runtimes.get(key)
  if (!runtime) {
    runtime = (async (): Promise<Runtime> => {
      let lib: Lib
      try {
        lib = await import("@goatly/wasm")
      } catch (e) {
        return {
          unavailable: `the package @goatly/wasm could not be loaded (${(e as Error)?.message ?? e})`,
          warn: true,
        }
      }
      if (!lib.wasmSupported())
        return { unavailable: "this runtime has no shared WebAssembly memory", warn: false }
      const file = key || lib.wasmFile
      try {
        const module = lib.loadDataModule(file)
        if (!module)
          return {
            unavailable: `${file} is missing (it is built with Rust: pnpm --filter @goatly/wasm build)`,
            warn: true,
          }
        return { lib, module }
      } catch (e) {
        return {
          unavailable: `${file} could not be compiled: ${(e as Error)?.message ?? e}`,
          warn: true,
        }
      }
    })()
    runtimes.set(key, runtime)
  }
  return runtime
}

/**
 * The package and its compiled module for another use than the page queries (the work queue
 * experiment, build/shared-queue.ts), or why they are not available
 */
export async function loadWasmRuntime(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ lib: Lib; module: WebAssembly.Module } | { unavailable: string }> {
  return loadRuntime(env)
}

function unavailable(runtime: Extract<Runtime, { unavailable: string }>) {
  const message = `Page queries run in JS: ${runtime.unavailable}`
  // (a missing module once per process: every build would say the same)
  if (runtime.warn && !warned.has(message)) {
    warned.add(message)
    reporter.warn(message)
  } else reporter.verbose(`wasm-data: not used: ${runtime.unavailable}`)
  return undefined
}

// ---- the plans -----------------------------------------------------------------------------------

interface Plans {
  irs: Array<PlanIR | undefined>
  /** each query's declared variables (null: not lowered) */
  vars: Array<string[] | null>
  /** why a query was not lowered ("" where it was) */
  reasons: string[]
}

function lowerQueries(schema: GraphQLSchema, queryTexts: readonly string[]): Plans {
  const plans: Plans = { irs: [], vars: [], reasons: [] }
  for (const query of queryTexts) {
    const prepared = preparedDocument(query, schema)
    const lowered = prepared.errors.length
      ? { unsupported: "the query has errors" }
      : lowerQuery(schema, prepared.document)
    if ("ir" in lowered) {
      plans.irs.push(lowered.ir)
      plans.vars.push(lowered.vars)
      plans.reasons.push("")
    } else {
      plans.irs.push(undefined)
      plans.vars.push(null)
      plans.reasons.push(lowered.unsupported)
    }
  }
  return plans
}

/** each query text once, and each component's index in them */
export function indexQueries(componentQueries: Record<string, string>) {
  const queryTexts: string[] = []
  const indexes = new Map<string, number>()
  const components: Record<string, number> = {}
  for (const [componentPath, query] of Object.entries(componentQueries)) {
    let index = indexes.get(query)
    if (index === undefined) indexes.set(query, (index = queryTexts.push(query) - 1))
    components[componentPath] = index
  }
  return { queryTexts, components }
}

/** logs why queries run in JS (verbose), by the components that use them */
function logReasons(reasons: readonly string[], components: Record<string, number>) {
  reasons.forEach((reason, i) => {
    if (!reason) return
    const names = Object.entries(components)
      .filter(([, index]) => index === i)
      .map(([c]) => path.basename(c))
    reporter.verbose(`wasm-data: ${names.join(", ")}: in JS: ${reason}`)
  })
}

// ---- the store -----------------------------------------------------------------------------------

/**
 * a datastore's description of its nodes in its files (LogFileDataStore): the segments, each with
 * the virtual offsets it holds
 */
interface StoreImage {
  types: StoreType[]
  structures: unknown[]
  segments: DataSegment[]
}
interface ImageSource {
  /** the nodes as they were persisted (what query workers load) */
  persistedImage?(): StoreImage | undefined
  /** the nodes as they are now (writes flushed to the segments) */
  liveImage?(): StoreImage | undefined
}

/** the host for an image: its files opened now (undefined: a warning, the queries run in JS) */
function openHost(lib: Lib, module: WebAssembly.Module, image: StoreImage, where: string) {
  try {
    const host = lib.createDataHost({ module, segments: image.segments })
    const bytes = image.segments.reduce((sum, s) => sum + s.length, 0)
    reporter.verbose(
      `wasm-data: reading ${image.segments.length} segment file${image.segments.length === 1 ? "" : "s"} (${(bytes / 1048576).toFixed(0)} MB, ${where})`,
    )
    return host
  } catch (e) {
    reporter.warn(`Page queries run in JS: goatly-data.wasm failed: ${(e as Error)?.message ?? e}`)
    return undefined
  }
}

/** builds and seals the store: the plan ids (-1: rejected), false when none was accepted */
function buildStore(
  host: DataHost,
  image: StoreImage,
  plans: Plans,
  components: Record<string, number>,
  where: string,
): number[] | false {
  try {
    const res = host.build({ types: image.types, structures: image.structures, plans: plans.irs })
    logReasons(
      res.reasons.map((r, i) => (plans.irs[i] ? r : plans.reasons[i]!)),
      components,
    )
    const accepted = res.planIds.filter((id) => id >= 0).length
    reporter.verbose(
      `wasm-data: store of ${res.stats.nodes} nodes built in ${(res.ms / 1000).toFixed(2)}s (${where}), ${(host.committedBytes() / 1048576).toFixed(0)} MB shared memory, ${accepted} of ${plans.irs.length} queries in WASM`,
    )
    return accepted > 0 && res.planIds
  } catch (e) {
    reporter.warn(
      `The WASM data side could not build its store – the page queries run in JS: ${(e as Error)?.message ?? e}`,
    )
    return false
  }
}

function summaryOf(lib: Lib, state: Int32Array, where: string, mode: WasmDataMode) {
  const ok = Atomics.load(state, WasmState.OK)
  const fallback = Atomics.load(state, WasmState.FALLBACK)
  const traps = Atomics.load(state, WasmState.TRAPS)
  const s = Atomics.load(state, WasmState.MICROS) / 1e6
  const why = lib.REASONS.map((r, i) => [r, Atomics.load(state, WasmState.REASONS + i)] as const)
    .filter(([, n]) => n > 0)
    .map(([r, n]) => `${r}: ${n}`)
  return `wasm-data: ${ok} pages in WASM (${where}, ${s.toFixed(2)}s), ${fallback} fallbacks${why.length ? ` (${why.join(", ")})` : ""}${traps ? `, ${traps} trapped` : ""}${mode === "verify" ? `, ${Atomics.load(state, WasmState.MISMATCH)} mismatches` : ""}`
}

const mismatchFileOf = (cacheDir: string) => path.join(cacheDir, "wasm-data-mismatch.jsonl")

/**
 * At the start of a build: removes the previous build's mismatches (verify mode). Once per build,
 * not per run of WASM page queries: a build can have several, and each appends to the file.
 */
export function resetWasmMismatches(cacheDir: string, env: NodeJS.ProcessEnv = process.env) {
  if (wasmDataMode(env) === "verify") fs.rmSync(mismatchFileOf(cacheDir), { force: true })
}

/** the end of a run: its line in the log, and verify mode's mismatches */
function finish(summary: string, mode: WasmDataMode, mismatches: number, file: string) {
  reporter.info(summary)
  if (mode !== "verify" || !mismatches) return
  const message = `wasm-data: ${mismatches} page(s) differ between WASM and JS – see ${file}`
  if (process.env.GOATLY_WASM_DATA_STRICT === "1") reporter.panic(message)
  reporter.warn(message)
}

interface PrepareInput {
  ds: unknown
  schema: GraphQLSchema
  queryTexts: string[]
  /** component path → index in `queryTexts` */
  componentQueries: Record<string, number>
  /** the component paths of the pages whose queries are to run */
  components: Iterable<string>
  cacheDir: string
  env?: NodeJS.ProcessEnv
}

/** the mode, module and plans when some page to run has a lowered query (else undefined) */
async function prepare(input: PrepareInput, image: keyof ImageSource) {
  const env = input.env ?? process.env
  const mode = wasmDataMode(env)
  if (mode === "off") return undefined
  const source = input.ds as ImageSource
  if (typeof source[image] !== "function") {
    reporter.verbose(
      "wasm-data: not used: the datastore has no image of its nodes (only the logfile store has one)",
    )
    return undefined
  }
  const plans = lowerQueries(input.schema, input.queryTexts)
  let eligible = 0
  for (const c of input.components) {
    const index = input.componentQueries[c]
    if (index !== undefined && plans.irs[index]) eligible++
  }
  if (!eligible) {
    logReasons(plans.reasons, input.componentQueries)
    return undefined
  }
  const runtime = await loadRuntime(env)
  if ("unavailable" in runtime) return unavailable(runtime)
  const mismatchFile = mismatchFileOf(input.cacheDir)
  return { mode, plans, mismatchFile, source, ...runtime }
}

// ---- the main thread -----------------------------------------------------------------------------

export interface WasmPageResult {
  resultJson: string
  n: string[]
  c: string[]
}

export interface MainThreadWasm {
  mode: WasmDataMode
  /**
   * Runs the pages WASM can answer (the store is built at the first call): their results, by page
   * path. Pages not in it run in JS. Verify mode: `compare` them with the JS results.
   */
  run(pages: readonly Page[]): Map<string, WasmPageResult>
  /** verify mode: the JS result of a page WASM answered (`errors`: how many the query reported) */
  compare(
    page: Page,
    wasm: WasmPageResult,
    js: { resultJson: string; n: string[]; c: string[]; errors: number },
  ): void
  /** the run's line in the log (when pages ran), and verify mode's verdict */
  finish(): void
}

/**
 * The WASM data side of page queries in the main thread (small builds, incremental builds, pages
 * the query workers left): undefined when it is off or none of `components` has a query it
 * supports. The store is built from the datastore's nodes as they are when the first page runs.
 */
export async function prepareMainThreadWasm(
  input: Omit<PrepareInput, "queryTexts" | "componentQueries"> & {
    /** component path → query text */
    componentQueries: Record<string, string>
  },
): Promise<MainThreadWasm | undefined> {
  const { queryTexts, components } = indexQueries(input.componentQueries)
  const prepared = await prepare(
    { ...input, queryTexts, componentQueries: components },
    "liveImage",
  )
  if (!prepared) return undefined
  const { mode, plans, mismatchFile, lib, module, source } = prepared
  const state = new Int32Array(WasmState.PLANS)
  /** undefined: not built yet; null: not available */
  let store: { host: DataHost; planIds: number[] } | null | undefined
  const ensureStore = () => {
    if (store !== undefined) return store
    store = null
    const image = source.liveImage!()
    if (!image) {
      reporter.verbose("wasm-data: not used: the datastore has no image of its nodes")
      return store
    }
    // (its files opened right away: a persist() may delete segments while it is used)
    const host = openHost(lib, module, image, "main thread")
    if (!host) return store
    const planIds = buildStore(host, image, plans, components, "main thread")
    if (planIds) store = { host, planIds }
    else host.close()
    return store
  }
  return {
    mode,
    run(pages) {
      const out = new Map<string, WasmPageResult>()
      const batch: Array<{ page: Page; item: BatchPage }> = []
      for (const page of pages) {
        const index = components[page.componentPath]
        if (index === undefined || !plans.irs[index]) continue
        const built = ensureStore()
        if (!built) return out
        const planId = built.planIds[index]!
        const vars = planId >= 0 ? pageVars(page, plans.vars[index]!) : undefined
        if (vars !== undefined) batch.push({ page, item: { planId, vars } })
      }
      for (let from = 0; from < batch.length && store; from += WASM_BATCH) {
        const chunk = batch.slice(from, from + WASM_BATCH)
        const t = performance.now()
        let results: BatchResult[]
        try {
          results = store.host.runBatch(chunk.map((p) => p.item))
        } catch (e) {
          // (a trap: the store is not used any more in this build)
          Atomics.add(state, WasmState.TRAPS, 1)
          reporter.warn(
            `The WASM data side failed – the page queries run in JS: ${(e as Error)?.message ?? e}`,
          )
          store.host.close()
          store = null
          break
        }
        countResults(state, results, lib.REASONS, (performance.now() - t) * 1000)
        results.forEach((r, k) => {
          if (r.status !== 0) return
          const { page } = chunk[k]!
          out.set(page.path, { resultJson: resultJsonOf(page, r.data), n: r.n, c: r.c })
        })
      }
      return out
    },
    compare(page, wasm, js) {
      if (!sameResult(wasm, js)) recordMismatch(state, mismatchFile, { path: page.path, wasm, js })
    },
    finish() {
      store?.host.close()
      if (Atomics.load(state, WasmState.OK) + Atomics.load(state, WasmState.FALLBACK) === 0) return
      finish(
        summaryOf(lib, state, "main thread", mode),
        mode,
        Atomics.load(state, WasmState.MISMATCH),
        mismatchFile,
      )
    },
  }
}

// ---- the query workers ---------------------------------------------------------------------------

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

/** workers (and their replacements) of a run that get the WASM data side */
const GATES = 256
/** how often a worker's termination checks whether it is out of its call */
const STOP_POLL_MS = 5

export interface WorkerWasm {
  mode: WasmDataMode
  /**
   * the options of one more worker (a stack and TLS block of its own); undefined: it runs its
   * queries in JS (a worker died in a call, or too many workers)
   */
  workerOptions(): WasmWorkerOptions | undefined
  /**
   * before a worker is terminated: it makes no call into the shared memory any more (see
   * GATE_STOPPED); a promise when it is in one, which resolves once that call returned (or the
   * worker exited, or the memory is not used any more). Never blocks the main thread
   */
  stopWorker(options: WasmWorkerOptions): Promise<void> | undefined
  /** a worker exited: frees what it had in the shared memory, unless it was in a call */
  workerExited(options: WasmWorkerOptions): void
  /**
   * whether the query of a component (none: nothing to query) runs in WASM, outside verify mode
   * (which runs it in JS, too): by the lowering, once built by the store's plans
   */
  covers(componentPath: string): boolean
  /** `fn` runs when the data side is given up during the run (the page queries run in JS then) */
  onGiveUp(fn: () => void): void
  /** builds and seals the store (synchronous: call it right after spawning the workers) */
  build(): void
  /** the run's line in the log, and verify mode's verdict; closes the store's files */
  finish(): void
  close(): void
}

/**
 * The WASM data side of a run of query workers, or undefined (off, or no page to run has a query
 * it supports). The workers read the persisted nodes: the store is built from the same image
 * (`build()`, while they start).
 */
export async function prepareWorkerWasm(input: PrepareInput): Promise<WorkerWasm | undefined> {
  const prepared = await prepare(input, "persistedImage")
  if (!prepared) return undefined
  const { mode, plans, mismatchFile, lib, module, source } = prepared
  const image = source.persistedImage!()
  if (!image) {
    reporter.verbose("wasm-data: not used: the datastore's nodes are not persisted")
    return undefined
  }
  // (its files opened right away, before an await: a later persist() – the deferred pages' pass –
  // may delete segments of this image while these workers still read them)
  const host = openHost(lib, module, image, "query workers")
  if (!host) return undefined
  const stateBuffer = new SharedArrayBuffer((WasmState.PLANS + input.queryTexts.length) * 4)
  const state = new Int32Array(stateBuffer)
  for (let i = 0; i < input.queryTexts.length; i++) state[WasmState.PLANS + i] = -1
  let closed = false
  const gatesBuffer = new SharedArrayBuffer(GATES * 4)
  const gates = new Int32Array(gatesBuffer)
  let nextGate = 0
  /** a worker exited (or was terminated) in a call: its allocator lock may be held for good */
  let poisoned = false
  let givenUp: (() => void) | undefined
  /** the gates of the workers that exited (nothing to wait for) */
  const exited = new Set<number>()
  const poison = (why: string) => {
    if (poisoned) return
    poisoned = true
    // (workers check it before each call: no new calls; the main thread makes none either)
    Atomics.store(state, WasmState.STATUS, 2)
    reporter.warn(`The WASM data side is not used any more – the page queries run in JS: ${why}`)
    givenUp?.()
  }
  const close = () => {
    if (closed) return
    closed = true
    host.close()
  }
  return {
    mode,
    workerOptions() {
      if (poisoned || closed || nextGate >= GATES) return undefined
      try {
        return {
          data: host.workerData(),
          state: stateBuffer,
          planVars: plans.vars,
          verify: mode === "verify",
          mismatchFile,
          gates: gatesBuffer,
          gate: nextGate++,
        }
      } catch {
        return undefined
      }
    },
    stopWorker(options) {
      // (a flag first: a worker between two calls must not start the next one – waiting for an idle
      // moment only could wait for good)
      Atomics.or(gates, options.gate, GATE_STOPPED)
      const free = () =>
        poisoned || exited.has(options.gate) || !(Atomics.load(gates, options.gate) & GATE_CALL)
      if (free()) return undefined
      // (in a call: terminated once it returns – not on a timer, which could kill it holding the
      // allocator's lock. Once poisoned nothing uses the memory: a worker that may wait on a lock a
      // dead thread holds is terminated at once)
      return new Promise<void>((resolve) => {
        const check = () => (free() ? resolve() : void setTimeout(check, STOP_POLL_MS))
        check()
      })
    },
    workerExited(options) {
      exited.add(options.gate)
      if (Atomics.or(gates, options.gate, GATE_STOPPED) & GATE_CALL)
        poison("a query worker exited during a call")
      // (its buffers, stack and TLS block: a replacement gets new ones. Not once a thread may have
      // died holding the allocator's lock)
      else if (!poisoned) host.releaseWorker(options.data)
    },
    covers(componentPath) {
      const index = input.componentQueries[componentPath]
      if (index === undefined) return true
      const status = Atomics.load(state, WasmState.STATUS)
      return (
        mode !== "verify" &&
        !poisoned &&
        !!plans.irs[index] &&
        (status === 0 || (status === 1 && state[WasmState.PLANS + index]! >= 0))
      )
    },
    onGiveUp(fn) {
      givenUp = fn
    },
    build() {
      const planIds = buildStore(host, image, plans, input.componentQueries, "query workers")
      if (planIds) planIds.forEach((id, i) => (state[WasmState.PLANS + i] = id))
      Atomics.store(state, WasmState.STATUS, planIds ? 1 : 2)
      Atomics.notify(state, WasmState.STATUS)
    },
    finish() {
      close()
      finish(
        summaryOf(lib, state, "query workers", mode),
        mode,
        Atomics.load(state, WasmState.MISMATCH),
        mismatchFile,
      )
    },
    close,
  }
}
