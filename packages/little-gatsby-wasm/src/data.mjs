// The JS glue of crates/lg-data (dist/lg-data.wasm): the data side of the query workers in WASM.
// See ../../../crates/lg-data/README.md for the ABI and the plan IR, ../DATA-SIDE-DESIGN.md for
// the design.
//
// Main thread:
//   const host = createDataHost({ module, dataPath })        // one shared memory, instantiated
//   host.build({ types, structures, addresses, plans })       // init, ingest, register, finish, seal
//   const wd = host.workerData(slot)                          // → workerData (structured-cloneable)
// Worker:
//   const data = attachData(wd)                               // same memory, own stack + TLS
//   data.runBatch([{ planId, vars }])                         // → [{ status, reason, data, n, c }]
//
// `buildFromLogFileStore(host, ds, plans)` reads the inputs of `build` from a little-gatsby
// LogFileDataStore (persisted, single layout).
import fs from "node:fs"
import path from "node:path"

const DIST = path.join(import.meta.dirname, "../dist/lg-data.wasm")
/** a worker's stack in the shared heap */
export const STACK_BYTES = 1 << 20
/** shared memory pages: 32 MiB initially, 4 GiB at most */
export const INITIAL_PAGES = 512
export const MAXIMUM_PAGES = 65536
/** the fallback reasons (index = the reason byte of a FALLBACK page) */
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
let decoderTakesShared
try {
  decoder.decode(new Uint8Array(new SharedArrayBuffer(8)))
  decoderTakesShared = true
} catch {
  decoderTakesShared = false
}

/** compiles dist/lg-data.wasm (or `file`); undefined when the file is missing */
export function loadDataModule(file = process.env.LITTLE_GATSBY_WASM_DATA_FILE || DIST) {
  if (!fs.existsSync(file)) return undefined
  return new WebAssembly.Module(fs.readFileSync(file))
}

/**
 * The six wasi_snapshot_preview1 imports the module declares (no node:wasi): fd_write to
 * stdout/stderr (panic messages), clocks, random, proc_exit (throws), empty environ; anything else
 * ENOSYS.
 */
function wasiStub(mod, memory) {
  const ENOSYS = 52
  const dv = () => new DataView(memory.buffer)
  const impl = {
    fd_write(fd, iovs, iovsLen, nwrittenPtr) {
      const d = dv()
      let n = 0
      const parts = []
      for (let i = 0; i < iovsLen; i++) {
        const ptr = d.getUint32(iovs + i * 8, true)
        const len = d.getUint32(iovs + i * 8 + 4, true)
        parts.push(new Uint8Array(memory.buffer, ptr, len).slice())
        n += len
      }
      const text = parts.map((p) => decoder.decode(p)).join("")
      if (fd === 1) process.stdout.write(text)
      else process.stderr.write(text)
      d.setUint32(nwrittenPtr, n, true)
      return 0
    },
    clock_time_get(id, _precision, outPtr) {
      const ns = id === 0 ? BigInt(Date.now()) * 1000000n : process.hrtime.bigint()
      dv().setBigUint64(outPtr, ns, true)
      return 0
    },
    random_get(ptr, len) {
      const tmp = new Uint8Array(len)
      crypto.getRandomValues(tmp)
      new Uint8Array(memory.buffer, ptr, len).set(tmp)
      return 0
    },
    proc_exit(code) {
      throw new Error(`lg-data: wasm proc_exit(${code})`)
    },
    sched_yield: () => 0,
    environ_sizes_get(countPtr, sizePtr) {
      const d = dv()
      d.setUint32(countPtr, 0, true)
      d.setUint32(sizePtr, 0, true)
      return 0
    },
    environ_get: () => 0,
  }
  const wasi = {}
  for (const imp of WebAssembly.Module.imports(mod))
    if (imp.module === "wasi_snapshot_preview1" && imp.kind === "function")
      wasi[imp.name] = impl[imp.name] ?? (() => ENOSYS)
  return wasi
}

/** `env.lg_pread(ptr, len, pos)`: a positional read of the data file into the memory */
function preadImport(memory, getFd) {
  return (ptr, len, pos) => {
    try {
      return fs.readSync(getFd(), new Uint8Array(memory.buffer, ptr, len), 0, len, pos)
    } catch {
      return -1
    }
  }
}

function instantiate(mod, memory, getFd) {
  return new WebAssembly.Instance(mod, {
    env: { memory, lg_pread: preadImport(memory, getFd) },
    wasi_snapshot_preview1: wasiStub(mod, memory),
  })
}

/** Views of an instance's memory, re-created when it grew (another thread may grow it). */
class Mem {
  constructor(memory) {
    this.memory = memory
    this.len = -1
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
  /** writes bytes at a fresh scratch of this thread: the pointer */
  put(x, bytes) {
    const ptr = x.lgd_scratch(bytes.length)
    this.refresh()
    this.u8.set(bytes, ptr)
    return ptr
  }
  str(ptr, len) {
    if (len === 0) return ""
    const view = this.u8.subarray(ptr, ptr + len)
    return decoder.decode(decoderTakesShared ? view : view.slice())
  }
  /** a `[u32 len][utf8]` message */
  message(ptr) {
    this.refresh()
    if (!ptr) return ""
    return this.str(ptr + 4, this.dv.getUint32(ptr, true))
  }
}

/**
 * The fields each type's plans read (lgd_init's projection): of every selection, link target,
 * filter and sort. `id` is left out (it comes from the record header).
 * @param {object[]} irs plan IRs
 * @returns {Map<string, Set<string>>}
 */
export function projectionOf(irs) {
  const out = new Map()
  const add = (type, field) => {
    let s = out.get(type)
    if (!s) out.set(type, (s = new Set()))
    if (field !== undefined && field !== "id") s.add(field)
  }
  const sel = (items, type) => {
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
          for (const s of op.sort ?? []) add(op.type, s.path[0])
          if (op.filter) {
            add(op.type, op.filter.link ?? op.filter.path[0])
            if (op.filter.target) add(op.filter.target)
          }
          for (const [, c] of op.sel)
            if (c && typeof c === "object" && c.nodes) sel(c.nodes, op.type)
          break
      }
    }
  }
  for (const ir of irs) if (ir) sel(ir.root, undefined)
  return out
}

/**
 * The main thread's side: creates the shared memory and instantiates the module on it.
 * @param {{ module?: WebAssembly.Module, memory?: WebAssembly.Memory, dataPath?: string, fd?: number }} options
 */
export function createDataHost({ module, memory, dataPath, fd } = {}) {
  const mod = module ?? loadDataModule()
  if (!mod)
    throw new Error(
      "lg-data: dist/lg-data.wasm is missing (pnpm --filter little-gatsby-wasm build:data)",
    )
  memory ??= new WebAssembly.Memory({
    initial: INITIAL_PAGES,
    maximum: MAXIMUM_PAGES,
    shared: true,
  })
  let ownFd = false
  if (fd === undefined && dataPath) {
    fd = fs.openSync(dataPath, "r")
    ownFd = true
  }
  const instance = instantiate(mod, memory, () => fd)
  const x = instance.exports
  const mem = new Mem(memory)
  const tlsSize = x.__tls_size.value
  const tlsAlign = Math.max(16, x.__tls_align.value)
  const check = (status, what) => {
    if (status !== 0) throw new Error(`lg-data: ${what}: ${mem.message(x.lgd_error())}`)
  }
  const host = {
    module: mod,
    memory,
    exports: x,
    get fd() {
      return fd
    },
    dataPath,
    /** @param {{ types: Array<{name: string, index: number, fields: string[] | null}>, coldMinBytes?: number, coldSample?: number, windowBytes?: number }} config */
    init(config) {
      const b = encoder.encode(JSON.stringify(config))
      check(x.lgd_init(mem.put(x, b), b.length), "init")
    },
    /** the store's msgpackr shared structures (arrays of keys) */
    setStructures(structures) {
      const b = encoder.encode(JSON.stringify(structures))
      check(x.lgd_set_structures(mem.put(x, b), b.length), "structures")
    },
    /** a type's record addresses (list order: the order of the store's byType set) */
    ingestType(typeIndex, addresses) {
      const a = addresses instanceof Float64Array ? addresses : Float64Array.from(addresses)
      const bytes = new Uint8Array(a.buffer, a.byteOffset, a.byteLength)
      check(
        x.lgd_ingest_type(typeIndex, mem.put(x, bytes), a.length),
        `ingest of type ${typeIndex}`,
      )
    },
    /** registers a plan's IR; false (and the reason) when it is rejected now */
    registerPlan(id, ir) {
      const b = encoder.encode(typeof ir === "string" ? ir : JSON.stringify(ir))
      const s = x.lgd_register_plan(id, mem.put(x, b), b.length)
      return s === 0 ? { ok: true } : { ok: false, reason: mem.message(x.lgd_error()) }
    },
    /** builds the indexes: the stats (types, plans with their rejection reasons, bytes, ms) */
    finish() {
      const p = x.lgd_finish()
      if (!p) throw new Error(`lg-data: finish: ${mem.message(x.lgd_error())}`)
      return JSON.parse(mem.message(p))
    },
    seal() {
      check(x.lgd_seal(), "seal")
      mem.refresh()
    },
    /**
     * All of it: init (projection of the plans), structures, ingest, plans, finish, seal.
     * @param {{ types: Array<{name: string, index: number, addresses?: Float64Array}>, structures: unknown[], plans: Array<object | undefined>, coldMinBytes?: number }} input
     * @returns {{ stats: any, planIds: number[], ms: number }}
     */
    build({ types, structures, plans, coldMinBytes, coldSample, windowBytes }) {
      const t = performance.now()
      const projection = projectionOf(plans)
      host.init({
        types: types.map((t) => ({
          name: t.name,
          index: t.index,
          fields: projection.has(t.name) ? [...projection.get(t.name)] : null,
        })),
        coldMinBytes,
        coldSample,
        windowBytes,
      })
      host.setStructures(structures)
      for (const t of types) host.ingestType(t.index, t.addresses ?? new Float64Array(0))
      const early = plans.map((ir, i) =>
        ir ? host.registerPlan(i, ir) : { ok: false, reason: "not lowered" },
      )
      const stats = host.finish()
      host.seal()
      const planIds = plans.map((_, i) => (stats.plans[i]?.ok ? i : -1))
      stats.plans.forEach((p, i) => {
        if (!p.ok && !p.reason && early[i]?.reason) p.reason = early[i].reason
      })
      return { stats, planIds, ms: performance.now() - t }
    },
    /** a stack and a TLS block for one worker (in the shared heap) */
    workerData(slot = 0) {
      const stackPtr = x.lgd_alloc(STACK_BYTES)
      const tlsLen = tlsSize + tlsAlign
      const tlsPtr = x.lgd_alloc(tlsLen)
      if (!stackPtr || !tlsPtr) throw new Error("lg-data: out of shared memory for a worker slot")
      return {
        module: mod,
        memory,
        fd,
        dataPath,
        slot,
        stackPtr,
        stackTop: (stackPtr + STACK_BYTES) & ~15,
        tlsPtr,
        tlsLen,
        tlsBase: (tlsPtr + tlsAlign - 1) & ~(tlsAlign - 1),
      }
    },
    /** frees a worker slot's stack and TLS (after the worker exited) */
    releaseWorker(d) {
      x.lgd_free(d.stackPtr, STACK_BYTES)
      x.lgd_free(d.tlsPtr, d.tlsLen)
    },
    /** this (main) thread runs batches too (tests; the build never does) */
    runBatch: undefined,
    /** committed bytes of the shared memory (what the main thread reserves once) */
    committedBytes: () => memory.buffer.byteLength,
    close() {
      if (ownFd && fd !== undefined) fs.closeSync(fd)
      fd = undefined
    },
  }
  host.runBatch = makeRunBatch(x, mem)
  return host
}

/**
 * Attaches a worker thread to the store of `wd` (`host.workerData()` of the main thread):
 * instantiates the module on the shared memory, then switches to this worker's stack and TLS
 * before any other call.
 */
export function attachData(wd) {
  let fd = wd.fd
  let ownFd = false
  const getFd = () => {
    if (fd === undefined) {
      fd = fs.openSync(wd.dataPath, "r")
      ownFd = true
    }
    return fd
  }
  const t = performance.now()
  const instance = instantiate(wd.module, wd.memory, getFd)
  const x = instance.exports
  x.__stack_pointer.value = wd.stackTop
  x.__wasm_init_tls(wd.tlsBase)
  const mem = new Mem(wd.memory)
  return {
    exports: x,
    instantiateMs: performance.now() - t,
    runBatch: makeRunBatch(x, mem),
    /** this thread's private WASM bytes (input and output buffers) */
    threadBytes: () => x.lgd_thread_bytes(),
    detach() {
      x.lgd_thread_release()
      if (ownFd && fd !== undefined) fs.closeSync(fd)
      fd = undefined
    },
  }
}

/**
 * @param {any} x exports
 * @param {Mem} mem
 * @returns {(pages: Array<{ planId: number, vars: string }>) => Array<{ status: 0 | 1, reason: string, data: string, n: string[], c: string[] }>}
 */
function makeRunBatch(x, mem) {
  return function runBatch(pages) {
    // input: u32 count, then per page u32 planId | u32 varsLen | vars JSON
    const parts = pages.map((p) => encoder.encode(p.vars ?? "{}"))
    let len = 4
    for (const b of parts) len += 8 + b.length
    const ptr = x.lgd_scratch(len)
    mem.refresh()
    const dv = mem.dv
    dv.setUint32(ptr, pages.length, true)
    let at = ptr + 4
    for (let i = 0; i < pages.length; i++) {
      dv.setUint32(at, pages[i].planId, true)
      dv.setUint32(at + 4, parts[i].length, true)
      mem.u8.set(parts[i], at + 8)
      at += 8 + parts[i].length
    }
    const out = x.lgd_run_batch(ptr, len)
    mem.refresh()
    const d = mem.dv
    const count = d.getUint32(out, true)
    const results = []
    let p = out + 4
    const list = (s) => (s === "" ? [] : s.split("\n"))
    for (let i = 0; i < count; i++) {
      const status = mem.u8[p]
      const reason = mem.u8[p + 1]
      const dataLen = d.getUint32(p + 4, true)
      const nLen = d.getUint32(p + 8, true)
      const cLen = d.getUint32(p + 12, true)
      p += 16
      if (status === 0) {
        const data = mem.str(p, dataLen)
        const n = list(mem.str(p + dataLen, nLen))
        const c = list(mem.str(p + dataLen + nLen, cLen))
        results[i] = { status, reason: "ok", data, n, c }
      } else
        results[i] = { status, reason: REASONS[reason] ?? String(reason), data: "", n: [], c: [] }
      p += dataLen + nLen + cLen
    }
    return results
  }
}

/**
 * The inputs of `host.build` from a persisted little-gatsby LogFileDataStore (single layout):
 * its type table, shared structures and each type's record addresses in list order.
 * @param {any} ds a LogFileDataStore (main thread, after persist())
 */
export function storeInputs(ds) {
  if (ds.segmented) throw new Error("lg-data: the partitioned (segmented) layout is not supported")
  const types = []
  for (const [name, ids] of ds.byType) {
    const index = ds.typeIndexes.get(name)
    const addresses = new Float64Array(ids.size)
    let i = 0
    for (const id of ids) {
      const a = ds.addresses.get(id)
      if (a === undefined || a < 0) throw new Error(`lg-data: node ${id} is not persisted`)
      addresses[i++] = a
    }
    types.push({ name, index, addresses })
  }
  return { types, structures: [...ds.structures], dataPath: ds.dataFile(ds.dataId) }
}
