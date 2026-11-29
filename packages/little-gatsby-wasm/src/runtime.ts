/**
 * The JS side of lg-data.wasm (the crate in ../crate): the one place that knows its ABI.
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

/** dist/lg-data.wasm, next to this file once built */
export const wasmFile: string = fileURLToPath(new URL("./lg-data.wasm", import.meta.url))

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

/** compiles the module (`file`: default dist/lg-data.wasm); undefined when the file is missing */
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
      throw new Error(`lg-data: wasm proc_exit(${code})`)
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

/** checks a segment table: sorted by base, no overlaps, sane numbers */
function checkSegments(segments: readonly DataSegment[]) {
  let end = 0
  for (const s of segments) {
    if (!Number.isFinite(s.base) || !(s.length >= 0) || s.base < end)
      throw new Error(
        `lg-data: the segments overlap or are not sorted by base (${s.path} at ${s.base})`,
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
 * `env.lg_pread` of one instance (its own last-hit cache): reads up to `len` bytes at the virtual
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
      lg_pread: makePread(memory, table),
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
    const ptr = x.lgd_scratch(bytes.length) >>> 0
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
    super("lg-data: the call gate is closed")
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
    const ptr: number = call(() => x.lgd_scratch(len)) >>> 0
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
    const out: number = call(() => x.lgd_run_batch(ptr, len)) >>> 0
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
        x.lgd_thread_trim(TRIM_BYTES)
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
 * read from `segments` (the files of a partitioned store, each holding [base, base + length) of
 * the addresses) or from one data file (`dataPath`: every address, at its offset). Each file is
 * opened read-only now and stays open until `close()`: a file deleted after (a datastore's
 * compaction) is still read through its descriptor, on every platform (Windows: libuv opens files
 * with FILE_SHARE_DELETE; on NTFS with Windows 10 1809+ the name goes at once as on Linux, on
 * FAT/exFAT it stays "delete pending" until close() – see the package README). Windows serializes
 * the positional reads of the threads on one descriptor (correct, possibly slower).
 */
export function createDataHost(options: {
  module: WebAssembly.Module
  dataPath?: string
  segments?: readonly DataSegment[]
}) {
  const mod = options.module
  const wanted: readonly DataSegment[] =
    options.segments ??
    (options.dataPath !== undefined ? [{ base: 0, length: Infinity, path: options.dataPath }] : [])
  if (!options.segments && options.dataPath === undefined)
    throw new Error("lg-data: createDataHost needs `segments` or `dataPath`")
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
    if (segments === undefined) throw new Error("lg-data: the host was closed")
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
    slotOffset = (x.lgd_thread_slot() >>> 0) - (x.__tls_base.value >>> 0)
    if (slotOffset < 0 || slotOffset + 4 > tlsSize)
      throw new Error(`lg-data: unexpected TLS layout (slot at ${slotOffset} of ${tlsSize})`)
  } catch (e) {
    for (const s of segments) fs.closeSync(s.fd)
    segments = undefined
    throw e
  }
  const check = (status: number, what: string) => {
    if (status !== 0) throw new Error(`lg-data: ${what}: ${mem.message(x.lgd_error())}`)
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
      if (sealed) throw new Error("lg-data: the store was built already")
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
      check(x.lgd_init(mem.put(x, config), config.length), "init")
      const structures = json(input.structures)
      check(x.lgd_set_structures(mem.put(x, structures), structures.length), "structures")
      for (const type of types) {
        const a = type.addresses
        const bytes = new Uint8Array(a.buffer, a.byteOffset, a.byteLength)
        check(x.lgd_ingest_type(type.index, mem.put(x, bytes), a.length), `ingest of ${type.name}`)
      }
      const early: string[] = input.plans.map((ir, i) => {
        if (!ir) return "not lowered"
        const b = json(ir)
        return x.lgd_register_plan(i, mem.put(x, b), b.length) === 0
          ? ""
          : mem.message(x.lgd_error())
      })
      const p = x.lgd_finish()
      if (!p) throw new Error(`lg-data: finish: ${mem.message(x.lgd_error())}`)
      const stats = JSON.parse(mem.message(p)) as BuildStats
      check(x.lgd_seal(), "seal")
      sealed = true
      x.lgd_thread_trim(TRIM_BYTES)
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
      const stackPtr: number = x.lgd_alloc(STACK_BYTES) >>> 0
      const tlsLen = tlsSize + tlsAlign
      const tlsPtr: number = x.lgd_alloc(tlsLen) >>> 0
      if (!stackPtr || !tlsPtr) throw new Error("lg-data: out of shared memory for a worker")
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
      x.lgd_release_thread_at(d.tlsBase + slotOffset)
      x.lgd_free(d.stackPtr, STACK_BYTES)
      x.lgd_free(d.tlsPtr, d.tlsLen)
    },
    /** runs a batch in this thread (after `build`) */
    runBatch,
    /** the private buffer bytes of this thread */
    threadBytes: (): number => x.lgd_thread_bytes() >>> 0,
    /** the memory's size */
    committedBytes: () => memory.buffer.byteLength,
    /** the allocator's live bytes */
    bytesInUse: (): number => x.lgd_bytes_in_use() >>> 0,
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
    threadBytes: (): number => x.lgd_thread_bytes() >>> 0,
    /**
     * frees this thread's buffers (before it exits; a later call allocates them again): false when
     * the gate refused the call
     */
    detach(): boolean {
      if (gate && !gate.enter()) return false
      try {
        x.lgd_thread_release()
      } finally {
        gate?.leave()
      }
      return true
    },
  }
}

export type AttachedData = ReturnType<typeof attachData>
