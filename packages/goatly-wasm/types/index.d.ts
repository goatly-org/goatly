// The types of @goatly/wasm (src/index.ts; test/types.ts checks that they match).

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
 * (the records' addresses), at `offset - base` in the file (a segment file of the logfile store).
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
 * records from `segments` (the logfile store's segment files, sorted by base, not overlapping).
 * Every file is opened now and stays open until `close()`.
 */
export function createDataHost(options: {
  module: WebAssembly.Module
  segments: readonly DataSegment[]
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

// ---- the work queue (an experiment: docs/experiments-wasm-scheduling.md) ------------------------

/** the slots of a seat's record (an Int32Array over the queue's memory) and its layout */
export const SchedRecord: {
  /** set by the main thread: the seat takes nothing any more */
  readonly STOP: 0
  /** what the worker does: 0 idle, 1 queries, 2 renders buffered pages */
  readonly STATE: 1
  /** the items of its claim in flight, and that claim's attempt level */
  readonly CLAIM_N: 2
  readonly LEVEL: 3
  /** its heap and budget (MB) when it took the claim */
  readonly UNIT_HEAP: 4
  readonly UNIT_BUDGET: 5
  /** takes that returned items, and compare-and-swaps another worker won */
  readonly TAKES: 6
  readonly MISSES: 7
  /** the worker is inside a take */
  readonly TAKING: 8
  readonly CLAIM: 9
  readonly CLAIM_MAX: 64
  readonly SLOTS: 73
}

/** what a worker thread needs to run on the queue's memory (structured-cloneable) */
export interface SchedWorkerData {
  module: WebAssembly.Module
  memory: WebAssembly.Memory
  stackPtr: number
  stackTop: number
  tlsPtr: number
  tlsLen: number
  tlsBase: number
}

/** a run's queue and its items, by address (structured-cloneable) */
export interface SchedRunData {
  ptr: number
  items: number
  table: number
  bytes: number
}

/** the main thread's side of one run's queue */
export interface SchedRun {
  data: SchedRunData
  /** a new seat (one per worker thread of the run, never reused), undefined: none is left */
  seat(): number | undefined
  record(seat: number): Int32Array
  /** the items of the seat's claim in flight */
  claim(seat: number): number[]
  /** `item` waits to be built again at the attempt `level` (no live seat holds it) */
  requeue(item: number, level: number): void
  done(item: number): void
  /** every item the seat holds */
  held(seat: number): number[]
  /** every item nobody holds and that is not done */
  unowned(): number[]
  /** items from this index on are not handed out yet */
  setBarrier(index: number): void
  /** the least rung of a worker that may take a level's items */
  setMinRung(level: number, rung: number): void
  /** false: a take of the seat was still running (collect what it holds again once its thread is gone) */
  stop(seat: number, stopped?: boolean): boolean
  /** items not handed out yet (an estimate while workers take) */
  pending(): number
  free(): void
}

export interface SchedHost {
  memory: WebAssembly.Memory
  workerData(): SchedWorkerData
  releaseWorker(d: SchedWorkerData): void
  /** a queue of `items` (each item's bytes, as its worker gets them) */
  start(items: readonly Uint8Array[]): SchedRun
}

/**
 * The main thread's side of the work queue: a shared memory of its own, on which each run gets a
 * queue with its items' bytes.
 */
export function createSchedHost(options: { module: WebAssembly.Module }): SchedHost

/** a worker thread's seat at a run's queue */
export interface SchedSeat {
  record: Int32Array
  /** the items of the last `take` */
  claim: number[]
  /** takes at most `max[level]` items into `claim`: their attempt level, -1: nothing to take now */
  take(rung: number, max: readonly [number, number, number]): number
  /** a copy of an item's bytes */
  item(i: number): Uint8Array
}

export interface AttachedSched {
  open(run: SchedRunData, seat: number): SchedSeat
}

/** A worker thread's side: instantiates the module on the queue's memory, with its own stack. */
export function attachSched(wd: SchedWorkerData): AttachedSched
