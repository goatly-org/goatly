/**
 * The JS side of goatly-data.wasm (the crate in ../crate): the one place that knows its ABI.
 *
 * The module runs on one shared `WebAssembly.Memory`. The main thread instantiates it, builds and
 * seals the node store (`createDataHost`) and can run batches itself (`host.runBatch`); every
 * worker thread instantiates it on the same memory with a stack and TLS block of its own
 * (`attachData`) and runs batches of pages: one call per batch, which returns each page's `data`
 * JSON and its dependencies.
 */
import fs from "node:fs"
import { fileURLToPath } from "node:url"
import { projectionOf, type PlanIR } from "./plan"

/** dist/goatly-data.wasm, next to this file once built */
export const wasmFile: string = fileURLToPath(new URL("./goatly-data.wasm", import.meta.url))

/** a worker's stack in the shared heap */
const STACK_BYTES = 1 << 20
/** shared memory pages: 32 MiB initially, 4 GiB at most */
const INITIAL_PAGES = 512
const MAXIMUM_PAGES = 65536
/** the most bytes each of a thread's input and output buffers keeps between batches */
const TRIM_BYTES = 8 << 20

/** the fallback reasons (index: the reason byte of a FALLBACK page) */
export const REASONS: readonly string[] = [
  "ok",
  "not-ready",
  "no-plan",
  "vars",
  "non-null",
  "shape",
  "leaf",
  "date",
  "link",
  "filter",
  "pagination",
  "find-one",
  "cold-read",
  "unrenderable",
  "input",
]

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8")
/** whether TextDecoder takes views of a SharedArrayBuffer (else they are copied first) */
const decoderTakesShared = (() => {
  try {
    decoder.decode(new Uint8Array(new SharedArrayBuffer(8)))
    return true
  } catch {
    return false
  }
})()

type Exports = Record<string, any>

/** whether this runtime has what the module needs: shared memory and WebAssembly threads */
export function wasmSupported(): boolean {
  if (typeof SharedArrayBuffer === "undefined" || typeof WebAssembly === "undefined") return false
  try {
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true })
    return memory.buffer instanceof SharedArrayBuffer
  } catch {
    return false
  }
}

/** compiles the module (`file`: default dist/goatly-data.wasm); undefined when the file is missing */
export function loadDataModule(file: string = wasmFile): WebAssembly.Module | undefined {
  if (!fs.existsSync(file)) return undefined
  return new WebAssembly.Module(fs.readFileSync(file))
}

/** the wasi_snapshot_preview1 imports the module declares (no node:wasi): ENOSYS for others */
function wasiStub(mod: WebAssembly.Module, memory: WebAssembly.Memory) {
  const ENOSYS = 52
  const dv = () => new DataView(memory.buffer)
  const impl: Record<string, (...args: any[]) => number> = {
    // (panic messages)
    fd_write(fd: number, iovs: number, iovsLen: number, nwrittenPtr: number) {
      iovs >>>= 0
      nwrittenPtr >>>= 0
      const d = dv()
      let n = 0
      let text = ""
      for (let i = 0; i < iovsLen; i++) {
        const ptr = d.getUint32(iovs + i * 8, true)
        const len = d.getUint32(iovs + i * 8 + 4, true)
        text += decoder.decode(new Uint8Array(memory.buffer, ptr, len).slice())
        n += len
      }
      if (fd === 1) process.stdout.write(text)
      else process.stderr.write(text)
      d.setUint32(nwrittenPtr, n, true)
      return 0
    },
    clock_time_get(id: number, _precision: bigint, outPtr: number) {
      const ns = id === 0 ? BigInt(Date.now()) * 1000000n : process.hrtime.bigint()
      dv().setBigUint64(outPtr >>> 0, ns, true)
      return 0
    },
    random_get(ptr: number, len: number) {
      const tmp = new Uint8Array(len)
      crypto.getRandomValues(tmp)
      new Uint8Array(memory.buffer, ptr >>> 0, len).set(tmp)
      return 0
    },
    proc_exit(code: number) {
      throw new Error(`goatly-data: wasm proc_exit(${code})`)
    },
    sched_yield: () => 0,
    environ_sizes_get(countPtr: number, sizePtr: number) {
      const d = dv()
      d.setUint32(countPtr >>> 0, 0, true)
      d.setUint32(sizePtr >>> 0, 0, true)
      return 0
    },
    environ_get: () => 0,
  }
  const wasi: Record<string, (...args: any[]) => number> = {}
  for (const imp of WebAssembly.Module.imports(mod))
    if (imp.module === "wasi_snapshot_preview1" && imp.kind === "function")
      wasi[imp.name] = impl[imp.name] ?? (() => ENOSYS)
  return wasi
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

/** checks a segment table: sorted by base, no overlaps, sane numbers */
function checkSegments(segments: readonly DataSegment[]) {
  let end = 0
  for (const s of segments) {
    if (!Number.isFinite(s.base) || !(s.length >= 0) || s.base < end)
      throw new Error(
        `goatly-data: the segments overlap or are not sorted by base (${s.path} at ${s.base})`,
      )
    end = s.base + s.length
  }
}

/**
 * The index of the segment that holds `pos` (-1: none), from `hint` (the last hit) or a binary
 * search
 */
export function segmentIndexOf(segments: readonly DataSegment[], pos: number, hint = -1): number {
  const at = (i: number) => {
    const s = segments[i]
    return s !== undefined && pos >= s.base && pos < s.base + s.length
  }
  if (hint >= 0 && at(hint)) return hint
  let lo = 0
  let hi = segments.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (segments[mid]!.base <= pos) lo = mid
    else hi = mid - 1
  }
  return at(lo) ? lo : -1
}

/**
 * `env.goatly_pread` of one instance (its own last-hit cache): reads up to `len` bytes at the virtual
 * offset `pos` from the segment that holds it – never past that segment's end (a short read there;
 * the crate does not continue a read after a short one) – and reads fully otherwise. 0 at an
 * offset no segment holds, -1 on an I/O error. (Exported for the tests.)
 */
export function makePread(memory: WebAssembly.Memory, table: () => readonly OpenSegment[]) {
  let last = -1
  return (ptr: number, len: number, pos: number): number => {
    try {
      // (an i32 argument arrives signed: an address at 2 GiB or above is negative)
      ptr >>>= 0
      len >>>= 0
      const segments = table()
      const i = (last = segmentIndexOf(segments, pos, last))
      if (i < 0) return 0
      const s = segments[i]!
      const n = Math.min(len, s.base + s.length - pos)
      const view = new Uint8Array(memory.buffer, ptr, n)
      let done = 0
      while (done < n) {
        const k = fs.readSync(s.fd, view, done, n - done, pos - s.base + done)
        if (k <= 0) break
        done += k
      }
      return done
    } catch {
      return -1
    }
  }
}

function instantiate(
  mod: WebAssembly.Module,
  memory: WebAssembly.Memory,
  table: () => readonly OpenSegment[],
) {
  return new WebAssembly.Instance(mod, {
    env: {
      memory,
      // a positional read of the store's files into the memory (the host's descriptors serve
      // every thread)
      goatly_pread: makePread(memory, table),
    },
    wasi_snapshot_preview1: wasiStub(mod, memory),
  }).exports as Exports
}

/** views of the memory, re-created when it grew (another thread may grow it) */
class Mem {
  u8!: Uint8Array
  dv!: DataView
  private len = -1
  /** a non-shared copy buffer (for a TextDecoder that rejects shared views) */
  private copy = new Uint8Array(0)
  constructor(readonly memory: WebAssembly.Memory) {
    this.refresh()
  }
  refresh() {
    const b = this.memory.buffer
    if (b.byteLength !== this.len) {
      this.u8 = new Uint8Array(b)
      this.dv = new DataView(b)
      this.len = b.byteLength
    }
  }
  /** `bytes` in this thread's input buffer: their address */
  put(x: Exports, bytes: Uint8Array): number {
    const ptr = x.goatly_scratch(bytes.length) >>> 0
    this.refresh()
    this.u8.set(bytes, ptr)
    return ptr
  }
  str(ptr: number, len: number): string {
    if (len === 0) return ""
    const view = this.u8.subarray(ptr, ptr + len)
    if (decoderTakesShared) return decoder.decode(view)
    if (this.copy.length < len) this.copy = new Uint8Array(Math.max(len, 2 * this.copy.length))
    this.copy.set(view)
    return decoder.decode(this.copy.subarray(0, len))
  }
  /** a `[u32 len][utf8]` message */
  message(ptr: number): string {
    this.refresh()
    if (!ptr) return ""
    ptr >>>= 0
    return this.str(ptr + 4, this.dv.getUint32(ptr, true))
  }
}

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
 * A worker's call gate (see `attachData`): `enter()` before each call of an export that can take
 * the shared allocator's lock (false: the call is not made), `leave()` after it
 */
export interface CallGate {
  enter(): boolean
  leave(): void
}

/** thrown by a worker's `runBatch` when its gate refused a call (no call was made since) */
export class CallRefused extends Error {
  constructor() {
    super("goatly-data: the call gate is closed")
    this.name = "CallRefused"
  }
}

function makeRunBatch(x: Exports, mem: Mem, gate?: CallGate) {
  /** one export call, through the gate */
  const call = <T>(f: () => T): T => {
    if (gate && !gate.enter()) throw new CallRefused()
    try {
      return f()
    } finally {
      gate?.leave()
    }
  }
  return function runBatch(pages: readonly BatchPage[]): BatchResult[] {
    // input: u32 count, then per page u32 planId | u32 varsLen | vars JSON
    const parts = pages.map((p) => encoder.encode(p.vars))
    let len = 4
    for (const b of parts) len += 8 + b.length
    const ptr: number = call(() => x.goatly_scratch(len)) >>> 0
    mem.refresh()
    const dv = mem.dv
    dv.setUint32(ptr, pages.length, true)
    let at = ptr + 4
    for (let i = 0; i < pages.length; i++) {
      dv.setUint32(at, pages[i]!.planId, true)
      dv.setUint32(at + 4, parts[i]!.length, true)
      mem.u8.set(parts[i]!, at + 8)
      at += 8 + parts[i]!.length
    }
    const out: number = call(() => x.goatly_run_batch(ptr, len)) >>> 0
    mem.refresh()
    const d = mem.dv
    const count = d.getUint32(out, true)
    const results: BatchResult[] = []
    let p = out + 4
    const list = (s: string) => (s === "" ? [] : s.split("\n"))
    for (let i = 0; i < count; i++) {
      const status = mem.u8[p]!
      const reason = mem.u8[p + 1]!
      const dataLen = d.getUint32(p + 4, true)
      const nLen = d.getUint32(p + 8, true)
      const cLen = d.getUint32(p + 12, true)
      p += 16
      results[i] =
        status === 0
          ? {
              status,
              reason: "ok",
              data: mem.str(p, dataLen),
              n: list(mem.str(p + dataLen, nLen)),
              c: list(mem.str(p + dataLen + nLen, cLen)),
            }
          : { status, reason: REASONS[reason] ?? String(reason), data: "", n: [], c: [] }
      p += dataLen + nLen + cLen
    }
    // (the results are copied out: buffers a batch grew past TRIM_BYTES give the bytes back; not
    // once the gate is closed – the next batch is not run either)
    if (!gate || gate.enter())
      try {
        x.goatly_thread_trim(TRIM_BYTES)
      } finally {
        gate?.leave()
      }
    return results
  }
}

/** what a worker thread needs to attach to the store (structured-cloneable) */
export interface DataWorkerData {
  module: WebAssembly.Module
  memory: WebAssembly.Memory
  /**
   * the main thread's descriptors of the store's files, by base (valid in every thread of the
   * process; the paths for messages only: a file may be deleted meanwhile, its descriptor still
   * reads it)
   */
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

/**
 * The main thread's side: one shared memory with the module instantiated on it. The records are
 * read from `segments` (the logfile store's segment files, each holding [base, base + length) of
 * the addresses). Each file is
 * opened read-only now and stays open until `close()`: a file deleted after (a datastore's
 * compaction) is still read through its descriptor, on every platform (Windows: libuv opens files
 * with FILE_SHARE_DELETE; on NTFS with Windows 10 1809+ the name goes at once as on Linux, on
 * FAT/exFAT it stays "delete pending" until close() – see the package README). Windows serializes
 * the positional reads of the threads on one descriptor (correct, possibly slower).
 */
export function createDataHost(options: {
  module: WebAssembly.Module
  segments: readonly DataSegment[]
}) {
  const mod = options.module
  const wanted = options.segments
  checkSegments(wanted)
  let segments: OpenSegment[] | undefined = []
  try {
    for (const s of wanted)
      segments.push({
        base: s.base,
        length: s.length,
        path: s.path,
        fd: fs.openSync(s.path, "r"),
      })
  } catch (e) {
    for (const s of segments) fs.closeSync(s.fd)
    throw e
  }
  const table = () => {
    if (segments === undefined) throw new Error("goatly-data: the host was closed")
    return segments
  }
  // (the descriptors are closed when the rest of the setup fails: a module that does not match,
  // a memory reservation refused – the caller falls back to JS and may try again)
  let memory: WebAssembly.Memory, x: Exports, mem: Mem
  let tlsSize: number, tlsAlign: number, slotOffset: number
  try {
    memory = new WebAssembly.Memory({
      initial: INITIAL_PAGES,
      maximum: MAXIMUM_PAGES,
      shared: true,
    })
    x = instantiate(mod, memory, table)
    mem = new Mem(memory)
    tlsSize = x.__tls_size.value
    tlsAlign = Math.max(16, x.__tls_align.value)
    /** where a thread's buffer slot is in its TLS block (for freeing a gone worker's buffers) */
    slotOffset = (x.goatly_thread_slot() >>> 0) - (x.__tls_base.value >>> 0)
    if (slotOffset < 0 || slotOffset + 4 > tlsSize)
      throw new Error(`goatly-data: unexpected TLS layout (slot at ${slotOffset} of ${tlsSize})`)
  } catch (e) {
    for (const s of segments) fs.closeSync(s.fd)
    segments = undefined
    throw e
  }
  const check = (status: number, what: string) => {
    if (status !== 0) throw new Error(`goatly-data: ${what}: ${mem.message(x.goatly_error())}`)
  }
  const json = (value: unknown) => encoder.encode(JSON.stringify(value))
  const runBatch = makeRunBatch(x, mem)
  let sealed = false
  return {
    memory,
    /**
     * Builds and seals the store: every type of the datastore (`types`, with the records'
     * addresses), the datastore's shared msgpackr structures, and the plans (`undefined`: none
     * for that id). The store holds only the fields the plans read; types they read that have no
     * nodes are added empty. Once per host.
     */
    build(input: {
      types: readonly StoreType[]
      structures: unknown[]
      plans: ReadonlyArray<PlanIR | undefined>
    }): BuildResult {
      if (sealed) throw new Error("goatly-data: the store was built already")
      const t = performance.now()
      const projection = projectionOf(input.plans)
      const types = [...input.types]
      let free = Math.max(-1, ...types.map((type) => type.index)) + 1
      for (const name of projection.keys())
        if (!types.some((type) => type.name === name))
          types.push({ name, index: free++, addresses: new Float64Array(0) })
      const config = json({
        types: types.map((type) => ({
          name: type.name,
          index: type.index,
          fields: projection.has(type.name) ? [...projection.get(type.name)!] : null,
        })),
      })
      check(x.goatly_init(mem.put(x, config), config.length), "init")
      const structures = json(input.structures)
      check(x.goatly_set_structures(mem.put(x, structures), structures.length), "structures")
      for (const type of types) {
        const a = type.addresses
        const bytes = new Uint8Array(a.buffer, a.byteOffset, a.byteLength)
        check(
          x.goatly_ingest_type(type.index, mem.put(x, bytes), a.length),
          `ingest of ${type.name}`,
        )
      }
      const early: string[] = input.plans.map((ir, i) => {
        if (!ir) return "not lowered"
        const b = json(ir)
        return x.goatly_register_plan(i, mem.put(x, b), b.length) === 0
          ? ""
          : mem.message(x.goatly_error())
      })
      const p = x.goatly_finish()
      if (!p) throw new Error(`goatly-data: finish: ${mem.message(x.goatly_error())}`)
      const stats = JSON.parse(mem.message(p)) as BuildStats
      check(x.goatly_seal(), "seal")
      sealed = true
      x.goatly_thread_trim(TRIM_BYTES)
      mem.refresh()
      const planIds = input.plans.map((_, i) => (stats.plans?.[i]?.ok ? i : -1))
      const reasons = input.plans.map((_, i) =>
        planIds[i]! >= 0 ? "" : stats.plans?.[i]?.reason || early[i] || "rejected",
      )
      return { stats, planIds, reasons, ms: performance.now() - t }
    },
    /** a stack and a TLS block for one more worker thread (in the shared heap) */
    workerData(): DataWorkerData {
      const open = table()
      const stackPtr: number = x.goatly_alloc(STACK_BYTES) >>> 0
      const tlsLen = tlsSize + tlsAlign
      const tlsPtr: number = x.goatly_alloc(tlsLen) >>> 0
      if (!stackPtr || !tlsPtr) throw new Error("goatly-data: out of shared memory for a worker")
      // (zeroed: until the worker initializes it, its buffer slot reads as empty – releaseWorker)
      mem.refresh()
      mem.u8.fill(0, tlsPtr, tlsPtr + tlsLen)
      return {
        module: mod,
        memory,
        segments: open.map((s) => ({ ...s })),
        stackPtr,
        stackTop: ((stackPtr + STACK_BYTES) & ~15) >>> 0,
        tlsPtr,
        tlsLen,
        tlsBase: ((tlsPtr + tlsAlign - 1) & ~(tlsAlign - 1)) >>> 0,
      }
    },
    /**
     * Frees what a worker had in the shared heap: its input and output buffers (also when it was
     * terminated without `detach()`), its stack and TLS block. Only once it is gone and was not
     * in a call.
     */
    releaseWorker(d: DataWorkerData) {
      x.goatly_release_thread_at(d.tlsBase + slotOffset)
      x.goatly_free(d.stackPtr, STACK_BYTES)
      x.goatly_free(d.tlsPtr, d.tlsLen)
    },
    /** runs a batch in this thread (after `build`) */
    runBatch,
    /** the private buffer bytes of this thread */
    threadBytes: (): number => x.goatly_thread_bytes() >>> 0,
    /** the memory's size */
    committedBytes: () => memory.buffer.byteLength,
    /** the allocator's live bytes */
    bytesInUse: (): number => x.goatly_bytes_in_use() >>> 0,
    /** the store's files and their descriptors (until `close()`) */
    segments: (): readonly OpenSegment[] => segments ?? [],
    /** closes every file (after the workers that read them: their descriptors are these) */
    close() {
      if (segments === undefined) return
      const open = segments
      segments = undefined
      for (const s of open) fs.closeSync(s.fd)
    },
  }
}

export type DataHost = ReturnType<typeof createDataHost>

/**
 * Attaches a worker thread to the store: instantiates the module on the shared memory and switches
 * to this worker's stack and TLS block before any other call. `gate`: around each call that can
 * take the shared allocator's lock (a thread terminated while it holds it would hang every other
 * thread): `runBatch` throws `CallRefused` when it refuses one, `detach` then frees nothing.
 */
export function attachData(wd: DataWorkerData, gate?: CallGate) {
  // (the main thread's descriptors are valid in every thread; they are closed after the workers)
  const x = instantiate(wd.module, wd.memory, () => wd.segments)
  x.__stack_pointer.value = wd.stackTop
  x.__wasm_init_tls(wd.tlsBase)
  const mem = new Mem(wd.memory)
  return {
    runBatch: makeRunBatch(x, mem, gate),
    /** this thread's private WASM bytes (input and output buffers; never allocates) */
    threadBytes: (): number => x.goatly_thread_bytes() >>> 0,
    /**
     * frees this thread's buffers (before it exits; a later call allocates them again): false when
     * the gate refused the call
     */
    detach(): boolean {
      if (gate && !gate.enter()) return false
      try {
        x.goatly_thread_release()
      } finally {
        gate?.leave()
      }
      return true
    },
  }
}

export type AttachedData = ReturnType<typeof attachData>

// ---- the work queue (an experiment: crate/src/sched.rs, docs/experiments-wasm-scheduling.md) ----

/** the slots of a seat's record and its layout (crate/src/sched.rs, `rec`) */
export const SchedRecord = {
  STOP: 0,
  STATE: 1,
  CLAIM_N: 2,
  LEVEL: 3,
  UNIT_HEAP: 4,
  UNIT_BUDGET: 5,
  TAKES: 6,
  MISSES: 7,
  TAKING: 8,
  CLAIM: 9,
  CLAIM_MAX: 64,
  SLOTS: 73,
} as const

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
  /** how many items */
  items: number
  /** the address of items + 1 u32 offsets into the items' bytes, and of those bytes */
  table: number
  bytes: number
}

function checkSchedLayout(x: Exports) {
  const layout: number = x.goatly_sched_layout?.() >>> 0
  const expected = (SchedRecord.SLOTS << 16) | (SchedRecord.CLAIM << 8) | SchedRecord.CLAIM_MAX
  if (layout !== expected)
    throw new Error("goatly-data: this goatly-data.wasm has no work queue this loader knows")
}

/**
 * The main thread's side of the work queue: a shared memory of its own (not the node store's: a
 * worker never allocates here, so it can be terminated at any time), on which each run gets a
 * queue (`start`) with its items' bytes.
 */
export function createSchedHost(options: { module: WebAssembly.Module }) {
  const mod = options.module
  const memory = new WebAssembly.Memory({
    initial: INITIAL_PAGES,
    maximum: MAXIMUM_PAGES,
    shared: true,
  })
  const x = instantiate(mod, memory, () => [])
  checkSchedLayout(x)
  const mem = new Mem(memory)
  const tlsSize: number = x.__tls_size.value
  const tlsAlign = Math.max(16, x.__tls_align.value)
  const alloc = (len: number): number => {
    const ptr: number = x.goatly_alloc(len) >>> 0
    if (!ptr) throw new Error("goatly-data: out of shared memory for the work queue")
    mem.refresh()
    return ptr
  }
  return {
    memory,
    /** a stack and a TLS block for one more worker thread */
    workerData(): SchedWorkerData {
      const stackPtr = alloc(STACK_BYTES)
      const tlsLen = tlsSize + tlsAlign
      const tlsPtr = alloc(tlsLen)
      mem.u8.fill(0, tlsPtr, tlsPtr + tlsLen)
      return {
        module: mod,
        memory,
        stackPtr,
        stackTop: ((stackPtr + STACK_BYTES) & ~15) >>> 0,
        tlsPtr,
        tlsLen,
        tlsBase: ((tlsPtr + tlsAlign - 1) & ~(tlsAlign - 1)) >>> 0,
      }
    },
    /** frees a worker's stack and TLS block, once its thread is gone */
    releaseWorker(d: SchedWorkerData) {
      x.goatly_free(d.stackPtr, STACK_BYTES)
      x.goatly_free(d.tlsPtr, d.tlsLen)
    },
    /** a queue of `items` (each item's bytes, as its worker gets them) */
    start(items: readonly Uint8Array[]) {
      let total = 0
      for (const b of items) total += b.length
      const tableLen = 4 * (items.length + 1)
      const table = alloc(tableLen)
      const bytes = alloc(Math.max(1, total))
      const ptr: number = x.goatly_sched_new(items.length) >>> 0
      if (!ptr) throw new Error("goatly-data: out of shared memory for the work queue")
      mem.refresh()
      let at = 0
      for (let i = 0; i < items.length; i++) {
        mem.dv.setUint32(table + 4 * i, at, true)
        mem.u8.set(items[i]!, bytes + at)
        at += items[i]!.length
      }
      mem.dv.setUint32(table + 4 * items.length, at, true)
      let seats = 0
      let freed = false
      const record = (seat: number): Int32Array => {
        const at: number = x.goatly_sched_record(ptr, seat) >>> 0
        if (!at) throw new Error(`goatly-data: no seat ${seat} in the work queue`)
        return new Int32Array(memory.buffer, at, SchedRecord.SLOTS) as Int32Array
      }
      const list = (next: (from: number) => number) => {
        const found: number[] = []
        for (let i = next(0); i >= 0; i = next(i + 1)) found.push(i)
        return found
      }
      return {
        data: { ptr, items: items.length, table, bytes } satisfies SchedRunData,
        /** a new seat (one per worker thread of the run), undefined: none is left */
        seat: (): number | undefined => (seats + 1 < 1024 ? ++seats : undefined),
        record,
        /** the items of the seat's claim in flight */
        claim(seat: number): number[] {
          const r = record(seat)
          const n = Math.min(Atomics.load(r, SchedRecord.CLAIM_N), SchedRecord.CLAIM_MAX)
          const claim: number[] = []
          for (let k = 0; k < n; k++) claim.push(Atomics.load(r, SchedRecord.CLAIM + k))
          return claim
        },
        requeue: (item: number, level: number) => x.goatly_sched_requeue(ptr, item, level),
        done: (item: number) => x.goatly_sched_done(ptr, item),
        /** every item the seat holds */
        held: (seat: number) => list((from) => x.goatly_sched_held(ptr, seat, from)),
        /** every item nobody holds and that is not done */
        unowned: () => list((from) => x.goatly_sched_unowned(ptr, from)),
        setBarrier: (index: number) => x.goatly_sched_set_barrier(ptr, index),
        setMinRung: (level: number, rung: number) => x.goatly_sched_set_min_rung(ptr, level, rung),
        /**
         * stops a seat; false: a take of it was still running (collect what it holds again once
         * its thread is gone)
         */
        stop: (seat: number, stopped = true): boolean =>
          x.goatly_sched_stop(ptr, seat, stopped ? 1 : 0) !== 0,
        pending: (): number => x.goatly_sched_pending(ptr) >>> 0,
        /** frees the queue and its items (after the run's workers are gone) */
        free() {
          if (freed) return
          freed = true
          x.goatly_sched_free(ptr)
          x.goatly_free(table, tableLen)
          x.goatly_free(bytes, Math.max(1, total))
        },
      }
    },
  }
}

export type SchedHost = ReturnType<typeof createSchedHost>
export type SchedRun = ReturnType<SchedHost["start"]>

/** A worker thread's side: instantiates the module on the queue's memory, with its own stack. */
export function attachSched(wd: SchedWorkerData) {
  const x = instantiate(wd.module, wd.memory, () => [])
  x.__stack_pointer.value = wd.stackTop
  x.__wasm_init_tls(wd.tlsBase)
  checkSchedLayout(x)
  const mem = new Mem(wd.memory)
  return {
    /** this thread's seat at a run's queue */
    open(run: SchedRunData, seat: number) {
      mem.refresh()
      const at: number = x.goatly_sched_record(run.ptr, seat) >>> 0
      if (!at) throw new Error(`goatly-data: no seat ${seat} in the work queue`)
      const record: Int32Array = new Int32Array(wd.memory.buffer, at, SchedRecord.SLOTS)
      const claim: number[] = []
      return {
        record,
        /**
         * Takes the next batch – at most `max[level]` items – into `claim` (reused): its attempt
         * level, -1 when there is nothing to take now
         */
        claim,
        take(rung: number, max: readonly [number, number, number]): number {
          const taken: number = x.goatly_sched_take(run.ptr, seat, rung, max[0], max[1], max[2])
          const n = taken & 0xff
          claim.length = 0
          for (let k = 0; k < n; k++) claim.push(Atomics.load(record, SchedRecord.CLAIM + k))
          return n ? taken >>> 8 : -1
        },
        /** a copy of an item's bytes */
        item(i: number): Uint8Array {
          const from = mem.dv.getUint32(run.table + 4 * i, true)
          const to = mem.dv.getUint32(run.table + 4 * i + 4, true)
          return mem.u8.slice(run.bytes + from, run.bytes + to)
        },
      }
    },
  }
}

export type AttachedSched = ReturnType<typeof attachSched>
export type SchedSeat = ReturnType<AttachedSched["open"]>
