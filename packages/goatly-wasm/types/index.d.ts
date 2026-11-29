// The types of goatly-wasm (src/index.ts; test/types.ts checks that they match).

// ---- the plan IR (crate/README.md, "The plan IR") ----------------------------------------------

export interface Shape {
  nonNull: boolean
  /** [] a single value, [itemNonNull] a list */
  list: [] | [boolean]
}
export type Arg = { lit: unknown } | { var: string } | { list: Arg[] }
export type Filter =
  | { path: [string]; op: "eq" | "in"; value: Arg }
  | { link: string; list: boolean; target: string; op: "eq"; value: Arg }
export type Op =
  | { k: "typename"; name: string }
  | { k: "leaf"; field: string; scalar: string; shape: Shape }
  | { k: "date"; field: string; program: Array<string | { t: string }>; shape: Shape }
  | { k: "object"; field: string; sel: Sel; shape: Shape }
  | { k: "link"; field: string; target: string; sel: Sel; shape: Shape }
  | { k: "findOne"; type: string; id: Arg; sel: Sel; nonNull: boolean }
  | {
      k: "findMany"
      type: string
      connType: string
      filter: Filter | null
      sort: Array<{ path: [string]; desc: boolean }>
      skip: Arg | null
      limit: Arg | null
      sel: Array<[string, ConnectionSel]>
    }
export type ConnectionSel = "totalCount" | { typename: string } | { nodes: Sel }
/** the selections in response order: [response key, op] */
export type Sel = Array<[string, Op]>
export interface PlanIR {
  vars: Array<{ name: string; type: string; default?: unknown }>
  root: Sel
}

/** the fields each type's plans read (`id` left out: it comes from the record header) */
export function projectionOf(plans: ReadonlyArray<PlanIR | undefined>): Map<string, Set<string>>

// ---- the runtime ---------------------------------------------------------------------------------

/** dist/goatly-data.wasm */
export const wasmFile: string
/** the fallback reasons (index: the reason byte of a FALLBACK page) */
export const REASONS: readonly string[]

/** whether this runtime has what the module needs: shared memory and WebAssembly threads */
export function wasmSupported(): boolean
/** compiles the module (`file`: default dist/goatly-data.wasm); undefined when the file is missing */
export function loadDataModule(file?: string): WebAssembly.Module | undefined

export interface BatchPage {
  /** the plan's id (its index in `host.build`'s plans) */
  planId: number
  /** the plan's declared variables, as JSON (`undefined` values left out) */
  vars: string
}
export interface BatchResult {
  /** 0: OK, 1: FALLBACK (the page runs in JS) */
  status: number
  /** why it fell back (one of REASONS), "ok" otherwise */
  reason: string
  /** the bytes JSON.stringify writes for the result's `data` */
  data: string
  /** the node dependencies, as `serializeDependencies` writes them */
  n: string[]
  /** the connection dependencies, likewise */
  c: string[]
}

/**
 * A file the store's records are read from: it holds the virtual offsets [base, base + length)
 * (the records' addresses), at `offset - base` in the file. A single data file is one at base 0.
 */
export interface DataSegment {
  base: number
  length: number
  path: string
}
/** a segment opened by the host (the descriptor is valid in every thread of the process) */
export interface OpenSegment extends DataSegment {
  fd: number
}
/** the index of the segment that holds `pos` (-1: none), from `hint` (the last hit) or a search */
export function segmentIndexOf(segments: readonly DataSegment[], pos: number, hint?: number): number
/**
 * `env.goatly_pread` over open segments (exported for the tests): reads up to `len` bytes at the
 * virtual offset `pos` into the memory at `ptr` (both taken as unsigned i32s), never past the end
 * of the segment that holds `pos`; 0 where no segment does, -1 on an I/O error
 */
export function makePread(
  memory: WebAssembly.Memory,
  table: () => readonly OpenSegment[],
): (ptr: number, len: number, pos: number) => number

/** what a worker thread needs to attach to the store (structured-cloneable) */
export interface DataWorkerData {
  module: WebAssembly.Module
  memory: WebAssembly.Memory
  /** the main thread's descriptors of the store's files, by base (valid in every thread) */
  segments: OpenSegment[]
  stackPtr: number
  stackTop: number
  tlsPtr: number
  tlsLen: number
  tlsBase: number
}

/** one node type of the store: its index and its records' addresses, in list order */
export interface StoreType {
  name: string
  index: number
  addresses: Float64Array
}

export interface BuildStats {
  plans: Array<{ ok: boolean; reason?: string | null } | undefined>
  nodes: number
  types: Array<Record<string, unknown>>
  bytes: Record<string, number>
  ms: Record<string, number>
  [key: string]: unknown
}

export interface BuildResult {
  stats: BuildStats
  /** each plan's id for `runBatch`: -1 where it was rejected */
  planIds: number[]
  /** why each rejected plan was rejected ("" for the others) */
  reasons: string[]
  ms: number
}

export interface DataHost {
  memory: WebAssembly.Memory
  /**
   * Builds and seals the store: every type of the datastore (with its records' addresses), the
   * datastore's shared msgpackr structures, and the plans (`undefined`: none for that id). Once.
   */
  build(input: {
    types: readonly StoreType[]
    structures: unknown[]
    plans: ReadonlyArray<PlanIR | undefined>
  }): BuildResult
  /** a stack and a TLS block for one more worker thread (in the shared heap) */
  workerData(): DataWorkerData
  /** frees a worker's buffers, stack and TLS block: once it is gone and was not in a call */
  releaseWorker(d: DataWorkerData): void
  /** runs a batch in this thread (after `build`) */
  runBatch(pages: readonly BatchPage[]): BatchResult[]
  /** the private buffer bytes of this thread */
  threadBytes(): number
  /** the memory's size */
  committedBytes(): number
  /** the allocator's live bytes */
  bytesInUse(): number
  /** the store's files and their descriptors (until `close()`) */
  segments(): readonly OpenSegment[]
  /** closes every file (after the workers that read them) */
  close(): void
}

/**
 * The main thread's side: one shared memory with the module instantiated on it, reading the
 * records from `segments` (sorted by base, not overlapping) or from one data file (`dataPath`).
 * Every file is opened now and stays open until `close()`.
 */
export function createDataHost(options: {
  module: WebAssembly.Module
  dataPath?: string
  segments?: readonly DataSegment[]
}): DataHost

/**
 * A worker's call gate: `enter()` before each call of an export that can take the shared
 * allocator's lock (false: the call is not made), `leave()` after it
 */
export interface CallGate {
  enter(): boolean
  leave(): void
}

/** thrown by a worker's `runBatch` when its gate refused a call */
export class CallRefused extends Error {}

export interface AttachedData {
  /** throws `CallRefused` when the gate refused one of its calls */
  runBatch(pages: readonly BatchPage[]): BatchResult[]
  /** this thread's private WASM bytes (input and output buffers; never allocates) */
  threadBytes(): number
  /** frees this thread's buffers (before it exits): false when the gate refused the call */
  detach(): boolean
}

/**
 * attaches a worker thread to the store (its own stack and TLS block on the shared memory); `gate`
 * around each call that can take the shared allocator's lock
 */
export function attachData(wd: DataWorkerData, gate?: CallGate): AttachedData
