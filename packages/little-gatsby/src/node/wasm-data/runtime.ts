/**
 * The JS side of `lg-data.wasm` (crates/lg-data, built by little-gatsby-wasm's `build:data`): a
 * TS port of little-gatsby-wasm's `src/data.mjs` (little-gatsby can't depend on that package).
 *
 * The module runs on one shared `WebAssembly.Memory`: the main thread instantiates it, builds and
 * seals the node store (`createDataHost`), every query worker instantiates it on the same memory
 * with a stack and TLS block of its own (`attachData`) and runs batches of pages: one call per
 * batch, which returns each page's `data` JSON and dependencies.
 */
import fs from "node:fs"

/** a worker's stack in the shared heap */
const STACK_BYTES = 1 << 20
/** shared memory pages: 32 MiB initially, 4 GiB at most */
const INITIAL_PAGES = 512
const MAXIMUM_PAGES = 65536
/** the fallback reasons (index: the reason byte of a FALLBACK page) */
export const REASONS = [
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
const decoderTakesShared = (() => {
  try {
    decoder.decode(new Uint8Array(new SharedArrayBuffer(8)))
    return true
  } catch {
    return false
  }
})()

type Exports = Record<string, any>

/** compiles the module (undefined when the file is missing) */
export function loadDataModule(file: string): WebAssembly.Module | undefined {
  if (!fs.existsSync(file)) return undefined
  return new WebAssembly.Module(fs.readFileSync(file))
}

/** the wasi_snapshot_preview1 imports the module declares (no node:wasi): ENOSYS for others */
function wasiStub(mod: WebAssembly.Module, memory: WebAssembly.Memory) {
  const ENOSYS = 52
  const dv = () => new DataView(memory.buffer)
  const impl: Record<string, (...args: any[]) => number> = {
    fd_write(fd: number, iovs: number, iovsLen: number, nwrittenPtr: number) {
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
      dv().setBigUint64(outPtr, ns, true)
      return 0
    },
    random_get(ptr: number, len: number) {
      const tmp = new Uint8Array(len)
      crypto.getRandomValues(tmp)
      new Uint8Array(memory.buffer, ptr, len).set(tmp)
      return 0
    },
    proc_exit(code: number) {
      throw new Error(`lg-data: wasm proc_exit(${code})`)
    },
    sched_yield: () => 0,
    environ_sizes_get(countPtr: number, sizePtr: number) {
      const d = dv()
      d.setUint32(countPtr, 0, true)
      d.setUint32(sizePtr, 0, true)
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

function instantiate(mod: WebAssembly.Module, memory: WebAssembly.Memory, fd: () => number) {
  return new WebAssembly.Instance(mod, {
    env: {
      memory,
      // a positional read of the data file into the memory (one fd serves every thread)
      lg_pread: (ptr: number, len: number, pos: number) => {
        try {
          return fs.readSync(fd(), new Uint8Array(memory.buffer, ptr, len), 0, len, pos)
        } catch {
          return -1
        }
      },
    },
    wasi_snapshot_preview1: wasiStub(mod, memory),
  }).exports as Exports
}

/** views of the memory, re-created when it grew (another thread may grow it) */
class Mem {
  u8!: Uint8Array
  dv!: DataView
  private len = -1
  /** a non-shared copy buffer (TextDecoder may reject shared views) */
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
  put(x: Exports, bytes: Uint8Array): number {
    const ptr = x.lgd_scratch(bytes.length)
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
    return this.str(ptr + 4, this.dv.getUint32(ptr, true))
  }
}

export interface BatchPage {
  planId: number
  /** the declared variables, as JSON */
  vars: string
}
export interface BatchResult {
  /** 0: OK, 1: FALLBACK (the page runs in JS) */
  status: number
  reason: string
  data: string
  n: string[]
  c: string[]
}

/** the most bytes each of a thread's input and output buffers keeps between batches */
const TRIM_BYTES = 8 << 20

function makeRunBatch(x: Exports, mem: Mem) {
  return function runBatch(pages: BatchPage[]): BatchResult[] {
    // input: u32 count, then per page u32 planId | u32 varsLen | vars JSON
    const parts = pages.map((p) => encoder.encode(p.vars))
    let len = 4
    for (const b of parts) len += 8 + b.length
    const ptr = x.lgd_scratch(len)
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
    const out = x.lgd_run_batch(ptr, len)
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
      if (status === 0)
        results[i] = {
          status,
          reason: "ok",
          data: mem.str(p, dataLen),
          n: list(mem.str(p + dataLen, nLen)),
          c: list(mem.str(p + dataLen + nLen, cLen)),
        }
      else
        results[i] = {
          status,
          reason: REASONS[reason] ?? String(reason),
          data: "",
          n: [],
          c: [],
        }
      p += dataLen + nLen + cLen
    }
    // (results are copied out: a batch that grew the buffers past TRIM_BYTES gives the bytes back,
    // so a worker that exits, which never frees them, leaves at most that much behind)
    x.lgd_thread_trim(TRIM_BYTES)
    return results
  }
}

/** what a query worker needs to attach to the store (structured-cloneable) */
export interface DataWorkerData {
  module: WebAssembly.Module
  memory: WebAssembly.Memory
  fd: number
  dataPath: string
  stackPtr: number
  stackTop: number
  tlsPtr: number
  tlsLen: number
  tlsBase: number
}

export interface StoreType {
  name: string
  index: number
  addresses: Float64Array
}

export interface BuildStats {
  plans: Array<{ ok: boolean; reason?: string } | undefined>
  bytes?: Record<string, number>
  ms?: Record<string, number>
  [key: string]: unknown
}

/** the main thread's side: one shared memory, the module instantiated on it */
export function createDataHost(options: { module: WebAssembly.Module; dataPath: string }) {
  const mod = options.module
  const memory = new WebAssembly.Memory({
    initial: INITIAL_PAGES,
    maximum: MAXIMUM_PAGES,
    shared: true,
  })
  const dataPath = options.dataPath
  let fd: number | undefined = fs.openSync(dataPath, "r")
  const x = instantiate(mod, memory, () => fd!)
  const mem = new Mem(memory)
  const tlsSize: number = x.__tls_size.value
  const tlsAlign: number = Math.max(16, x.__tls_align.value)
  const check = (status: number, what: string) => {
    if (status !== 0) throw new Error(`lg-data: ${what}: ${mem.message(x.lgd_error())}`)
  }
  const json = (value: unknown) => encoder.encode(JSON.stringify(value))
  return {
    memory,
    /**
     * Builds and seals the store: the projection (`fields` of each type: what the plans read),
     * the shared structures, every type's records, the plans. `planIds`: -1 where rejected.
     */
    build(input: {
      types: StoreType[]
      projection: Map<string, Set<string>>
      structures: unknown[]
      plans: Array<object | undefined>
    }): { stats: BuildStats; planIds: number[]; reasons: string[]; ms: number } {
      const t = performance.now()
      const config = json({
        types: input.types.map((type) => ({
          name: type.name,
          index: type.index,
          fields: input.projection.has(type.name) ? [...input.projection.get(type.name)!] : null,
        })),
      })
      check(x.lgd_init(mem.put(x, config), config.length), "init")
      const structures = json(input.structures)
      check(x.lgd_set_structures(mem.put(x, structures), structures.length), "structures")
      for (const type of input.types) {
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
      mem.refresh()
      const planIds = input.plans.map((_, i) => (stats.plans?.[i]?.ok ? i : -1))
      const reasons = input.plans.map((_, i) =>
        planIds[i]! >= 0 ? "" : stats.plans?.[i]?.reason || early[i] || "rejected",
      )
      return { stats, planIds, reasons, ms: performance.now() - t }
    },
    /** a stack and a TLS block for one worker (in the shared heap) */
    workerData(): DataWorkerData {
      const stackPtr: number = x.lgd_alloc(STACK_BYTES)
      const tlsLen = tlsSize + tlsAlign
      const tlsPtr: number = x.lgd_alloc(tlsLen)
      if (!stackPtr || !tlsPtr) throw new Error("lg-data: out of shared memory for a worker")
      return {
        module: mod,
        memory,
        fd: fd!,
        dataPath,
        stackPtr,
        stackTop: (stackPtr + STACK_BYTES) & ~15,
        tlsPtr,
        tlsLen,
        tlsBase: (tlsPtr + tlsAlign - 1) & ~(tlsAlign - 1),
      }
    },
    /** frees a worker's stack and TLS (after it exited) */
    releaseWorker(d: DataWorkerData) {
      x.lgd_free(d.stackPtr, STACK_BYTES)
      x.lgd_free(d.tlsPtr, d.tlsLen)
    },
    /** this thread runs batches too (tests) */
    runBatch: makeRunBatch(x, mem),
    committedBytes: () => memory.buffer.byteLength,
    close() {
      if (fd !== undefined) fs.closeSync(fd)
      fd = undefined
    },
  }
}

export type DataHost = ReturnType<typeof createDataHost>

/**
 * Attaches a worker thread to the store: instantiates the module on the shared memory and switches
 * to this worker's stack and TLS before any other call.
 */
export function attachData(wd: DataWorkerData) {
  let fd: number | undefined = wd.fd
  let ownFd = false
  const getFd = () => {
    // (the main thread's descriptor is valid in every thread; reopened only once it was closed)
    if (fd === undefined) {
      fd = fs.openSync(wd.dataPath, "r")
      ownFd = true
    }
    return fd
  }
  const x = instantiate(wd.module, wd.memory, getFd)
  x.__stack_pointer.value = wd.stackTop
  x.__wasm_init_tls(wd.tlsBase)
  const mem = new Mem(wd.memory)
  return {
    runBatch: makeRunBatch(x, mem),
    /** 0: the plan was accepted */
    planStatus: (id: number): number => x.lgd_plan_status(id),
    /** this thread's private WASM bytes (input and output buffers) */
    threadBytes: (): number => x.lgd_thread_bytes(),
    detach() {
      x.lgd_thread_release()
      if (ownFd && fd !== undefined) fs.closeSync(fd)
      fd = undefined
    },
  }
}
