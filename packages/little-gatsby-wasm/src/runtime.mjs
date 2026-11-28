// The loader of the spike crates: one instance per thread.
//
// - private mode (default, the shipping design): each thread instantiates the compiled module of a
//   crate into its own linear memory (dist/<crate>.wasm, wasm32-unknown-unknown). The main thread
//   compiles once and passes the WebAssembly.Module in workerData, so a worker only instantiates.
// - shared mode (behind the lg-runtime gate): dist/<crate>-shared.wasm (wasm32-wasip1-threads)
//   imports ONE shared WebAssembly.Memory. The main thread creates it, instantiates first (that
//   instance runs the data-segment init and owns the static stack/TLS), and carves a stack and a
//   TLS block per worker slot out of the shared heap. A worker instantiates the same module on the
//   same memory, then points __stack_pointer at its stack and calls __wasm_init_tls(its block)
//   BEFORE any other export call.
//
// Every core is a `Core` (src/abi.mjs) – same views/refresh/encodeStrings API in both modes. In
// shared mode the views are SharedArrayBuffer-backed: they never detach, but they don't grow with
// the memory either, so `refresh()` after a call that may allocate is still required (another
// thread may have grown the memory: check `ptr + len <= core.buf.byteLength`).
import { compile, Core } from "./abi.mjs"

const decoder = new TextDecoder()
const encoder = new TextEncoder()

/** default per-worker stack of the shared mode (the main instance uses the linker's static one) */
export const STACK_BYTES = 1 << 20
/** initial / maximum pages of the shared memory (64 KiB pages: 16 MiB / 4 GiB) */
export const SHARED_INITIAL_PAGES = 256
export const SHARED_MAXIMUM_PAGES = 65536

/**
 * A minimal wasi_snapshot_preview1 for the shared build (no node:wasi): fd_write to stderr/stdout,
 * clocks, random, proc_exit (throws), empty environ/args; every other import the module declares
 * returns ENOSYS. `mem()` gives the current memory (resolved lazily: the instance doesn't exist yet
 * when the imports are built).
 * @param {WebAssembly.Module} mod
 * @param {() => WebAssembly.Memory} mem
 */
export function wasiStub(mod, mem) {
  const ENOSYS = 52
  const dv = () => new DataView(mem().buffer)
  const u8 = () => new Uint8Array(mem().buffer)
  /** @type {Record<string, Function>} */
  const impl = {
    fd_write(fd, iovs, iovsLen, nwrittenPtr) {
      const d = dv()
      let n = 0
      const parts = []
      for (let i = 0; i < iovsLen; i++) {
        const ptr = d.getUint32(iovs + i * 8, true)
        const len = d.getUint32(iovs + i * 8 + 4, true)
        parts.push(u8().slice(ptr, ptr + len)) // (copy: TextDecoder may reject shared views)
        n += len
      }
      const text = parts.map((p) => decoder.decode(p)).join("")
      if (fd === 1) process.stdout.write(text)
      else process.stderr.write(text)
      d.setUint32(nwrittenPtr, n, true)
      return 0
    },
    clock_time_get(id, _precision, outPtr) {
      const ns =
        id === 0 ? BigInt(Date.now()) * 1000000n : process.hrtime.bigint()
      dv().setBigUint64(outPtr, ns, true)
      return 0
    },
    clock_res_get(_id, outPtr) {
      dv().setBigUint64(outPtr, 1000n, true)
      return 0
    },
    random_get(ptr, len) {
      const tmp = new Uint8Array(len)
      crypto.getRandomValues(tmp)
      u8().set(tmp, ptr)
      return 0
    },
    proc_exit(code) {
      throw new Error(`wasm proc_exit(${code})`)
    },
    sched_yield: () => 0,
    environ_sizes_get(countPtr, sizePtr) {
      const d = dv()
      d.setUint32(countPtr, 0, true)
      d.setUint32(sizePtr, 0, true)
      return 0
    },
    environ_get: () => 0,
    args_sizes_get(countPtr, sizePtr) {
      const d = dv()
      d.setUint32(countPtr, 0, true)
      d.setUint32(sizePtr, 0, true)
      return 0
    },
    args_get: () => 0,
  }
  /** @type {Record<string, Function>} */
  const wasi = {}
  for (const imp of WebAssembly.Module.imports(mod))
    if (imp.module === "wasi_snapshot_preview1" && imp.kind === "function")
      wasi[imp.name] = impl[imp.name] ?? (() => ENOSYS)
  return wasi
}

/**
 * Builds a Core (abi.mjs) around an instance whose memory is imported (Core's constructor
 * instantiates with an own memory, so the fields are set here; the methods are Core's).
 * @returns {Core}
 */
function coreOf(instance, memory) {
  const core = Object.create(Core.prototype)
  core.instance = instance
  core.x = instance.exports
  core.memory = memory
  core.buf = undefined
  core.refresh()
  return core
}

function finishCore(core, mode, extra) {
  core.mode = mode
  Object.assign(core, extra)
  core.x.lg_runtime_init?.()
  core.scratchIn = core.x.lg_scratch_in()
  core.scratchOut = core.x.lg_scratch_out()
  core.refresh()
  return core
}

function instantiateShared(mod, memory) {
  let core
  const panic = (ptr, len) => {
    throw new Error(`wasm panic: ${decoder.decode(core.u8.slice(ptr, ptr + len))}`)
  }
  const instance = new WebAssembly.Instance(mod, {
    env: { memory, host_panic: panic },
    wasi_snapshot_preview1: wasiStub(mod, () => memory),
  })
  core = coreOf(instance, memory)
  return core
}

/**
 * Loads a crate in the main thread.
 * @param {{ crate?: string, shared?: boolean, module?: WebAssembly.Module }} [options]
 * @returns {Core & { mode: "private" | "shared", module: WebAssembly.Module, workerData: (slot?: number) => object, releaseWorker: (data: object) => void }}
 */
export function loadCore({ crate = "lg-runtime", shared = false, module } = {}) {
  if (!shared) {
    const mod = module ?? compile(crate)
    const core = finishCore(new Core(mod), "private", { module: mod })
    core.workerData = () => ({ mode: "private", module: mod })
    core.detach = () => {}
    core.releaseWorker = () => {}
    return core
  }
  const mod = module ?? compile(`${crate}-shared`)
  const memory = new WebAssembly.Memory({
    initial: SHARED_INITIAL_PAGES,
    maximum: SHARED_MAXIMUM_PAGES,
    shared: true,
  })
  const core = finishCore(instantiateShared(mod, memory), "shared", { module: mod })
  const tlsSize = core.x.__tls_size.value
  const tlsAlign = Math.max(16, core.x.__tls_align.value)
  /** a stack and a TLS block for one worker, allocated in the shared heap by the main instance */
  core.workerData = (slot = 0) => {
    const stackPtr = core.x.lg_alloc(STACK_BYTES)
    const tlsPtr = core.x.lg_alloc(tlsSize + tlsAlign)
    if (!stackPtr || !tlsPtr) throw new Error("lg-runtime: out of shared memory for a worker slot")
    core.refresh()
    return {
      mode: "shared",
      module: mod,
      memory,
      slot,
      stackPtr,
      // (the stack grows down: its top, 16-aligned)
      stackTop: (stackPtr + STACK_BYTES) & ~15,
      tlsPtr,
      tlsBase: (tlsPtr + tlsAlign - 1) & ~(tlsAlign - 1),
      tlsLen: tlsSize + tlsAlign,
    }
  }
  /** frees a worker slot's stack and TLS (after the worker exited) */
  core.releaseWorker = (d) => {
    core.x.lg_free(d.stackPtr, STACK_BYTES)
    core.x.lg_free(d.tlsPtr, d.tlsLen)
  }
  return core
}

/**
 * Attaches a worker thread to the crate described by `data` (from `core.workerData()` of the main
 * thread): private – instantiates the passed Module; shared – instantiates it on the shared memory
 * and switches to this worker's stack and TLS.
 */
export function attachCore(data) {
  if (data.mode !== "shared")
    return finishCore(new Core(data.module), "private", { module: data.module, detach: () => {} })
  const t = performance.now()
  const core = instantiateShared(data.module, data.memory)
  core.instantiateMs = performance.now() - t
  // (before ANY other call: until now the instance points at the main thread's static stack and TLS)
  core.x.__stack_pointer.value = data.stackTop
  core.x.__wasm_init_tls(data.tlsBase)
  finishCore(core, "shared", { module: data.module, slot: data.slot })
  /** releases this thread's scratch regions and pin (call before the worker exits) */
  core.detach = () => core.x.lg_thread_release()
  return core
}

// ---- probe helpers (the patterns the other shims follow) -------------------------------------------

/** UTF-8 byte length of a string (as TextEncoder encodes it: lone surrogates become U+FFFD; a
 * lone surrogate is 3 bytes in WTF-8 too, so this is also the WTF-8 length) */
export function utf8Length(str) {
  let n = 0
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i)
    if (c < 0x80) n += 1
    else if (c < 0x800) n += 2
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      const d = str.charCodeAt(i + 1)
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4
        i++
      } else n += 3
    } else n += 3
  }
  return n
}

/**
 * Packs strings as `[u32 count][u32 len]*count [utf8 bytes...]` at `ptr` (default: scratch in)
 * with ONE `encodeInto` of the joined batch – instead of one `subarray` + `encodeInto` per string
 * (Core.encodeStrings' interleaved format; see bench/runtime.mjs for both costs). The lengths are
 * the UTF-16 lengths when the batch is ASCII (bytes written === chars). A non-ASCII batch is
 * re-encoded string by string: the joined encoding is NOT the concatenation of the per-string
 * encodings when a string ends in a high surrogate and the next starts with a low one (the join
 * forms one 4-byte pair, the strings alone two U+FFFD) – the lengths would desync (review fix).
 *
 * Ill-formed strings (lone surrogates): TextEncoder maps them to U+FFFD, so "x\ud800" and
 * "x\ufffd" would become the same key where a JS Map has two (review fix). They are encoded as
 * WTF-8 instead (a lone surrogate as its 3-byte ED A0..BF xx form, which valid UTF-8 never
 * contains): lossless, and identical to UTF-8 for every well-formed string. Only this rare path
 * pays for it (`isWellFormed` runs for non-ASCII batches only).
 * Returns the bytes written; throws when they don't fit in `cap`.
 */
export function encodeStringsColumnar(core, strs, ptr = core.scratchIn, cap = 1 << 20) {
  if (ptr & 3) throw new RangeError("encodeStringsColumnar: ptr must be 4-aligned")
  core.refresh()
  const n = strs.length
  const u32 = core._u32
  const u8 = core._u8
  const data = ptr + 4 + 4 * n
  const end = ptr + cap
  if (data > end) throw new RangeError("encodeStringsColumnar: scratch overflow")
  const base = (ptr >>> 2) + 1
  u32[base - 1] = n
  const joined = strs.join("")
  const { read, written } = encoder.encodeInto(joined, u8.subarray(data, end))
  if (read === joined.length && written === joined.length) {
    // ASCII: bytes === UTF-16 units, per string too
    for (let i = 0; i < n; i++) u32[base + i] = strs[i].length
    return data + written - ptr
  }
  if (read !== joined.length && written === read) {
    // (an ASCII prefix filled the buffer: a real overflow, not a non-ASCII batch)
    throw new RangeError("encodeStringsColumnar: scratch overflow")
  }
  let off = data
  for (let i = 0; i < n; i++) {
    const s = strs[i]
    if (!s.isWellFormed()) {
      const w = wtf8Into(s, u8, off, end)
      if (w < 0) throw new RangeError("encodeStringsColumnar: scratch overflow")
      u32[base + i] = w
      off += w
      continue
    }
    const r = encoder.encodeInto(s, u8.subarray(off, end))
    if (r.read !== s.length) throw new RangeError("encodeStringsColumnar: scratch overflow")
    u32[base + i] = r.written
    off += r.written
  }
  return off - ptr
}

/**
 * WTF-8 of `s` into u8[off..end): UTF-8, except that a lone surrogate becomes its own 3-byte
 * sequence (ED A0..BF xx) instead of U+FFFD. Returns the bytes written, or -1 when they don't fit.
 */
export function wtf8Into(s, u8, off, end) {
  const start = off
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1)
      if (d >= 0xdc00 && d <= 0xdfff) {
        c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00)
        i++
      }
    }
    if (c < 0x80) {
      if (off + 1 > end) return -1
      u8[off++] = c
    } else if (c < 0x800) {
      if (off + 2 > end) return -1
      u8[off++] = 0xc0 | (c >> 6)
      u8[off++] = 0x80 | (c & 63)
    } else if (c < 0x10000) {
      if (off + 3 > end) return -1
      u8[off++] = 0xe0 | (c >> 12)
      u8[off++] = 0x80 | ((c >> 6) & 63)
      u8[off++] = 0x80 | (c & 63)
    } else {
      if (off + 4 > end) return -1
      u8[off++] = 0xf0 | (c >> 18)
      u8[off++] = 0x80 | ((c >> 12) & 63)
      u8[off++] = 0x80 | ((c >> 6) & 63)
      u8[off++] = 0x80 | (c & 63)
    }
  }
  return off - start
}

/** inserts ids into the probe table in scratch-sized batches (columnar); returns the table size */
export function probeInsert(core, ids, capacity = ids.length) {
  core.x.probe_reset(capacity)
  let size = 0
  for (let i = 0; i < ids.length; ) {
    // (8192 ids of 36 chars: 0.3 MB packed; non-ASCII ids that don't fit throw RangeError)
    const batch = ids.slice(i, i + 8192)
    encodeStringsColumnar(core, batch)
    size = core.x.probe_hash_insert_cols(batch.length)
    i += batch.length
  }
  return size
}

/**
 * A single-id lookup: encodeInto into scratch_in + probe_lookup. Returns the ordinal or -1.
 * (probe_lookup doesn't allocate, so the cached view stays valid between calls: one
 * `refresh()` per batch of calls is enough – see bench/runtime.mjs for the per-call cost of both.)
 */
export function makeLookup(core, { refreshEachCall = true } = {}) {
  const x = core.x
  const ptr = core.scratchIn
  const lookup = x.probe_lookup
  const CAP = 1 << 20 // (all of scratch_in: no inserted id is longer, inserts go through it)
  core.refresh()
  let u8 = core._u8.subarray(ptr, ptr + CAP)
  // review fix: an id that didn't fit used to be looked up by its truncated prefix (a false hit),
  // and a lone surrogate matched the U+FFFD spelling (now WTF-8, as encodeStringsColumnar). Both
  // checks run only off the ASCII fast path, so that path is unchanged.
  const slow = (id, r) => {
    if (r.read !== id.length) return -1 // (longer than any insertable id)
    if (id.isWellFormed()) return lookup(ptr, r.written)
    const w = wtf8Into(id, u8, 0, u8.length)
    return w < 0 ? -1 : lookup(ptr, w)
  }
  if (refreshEachCall)
    return (id) => {
      if (core.memory.buffer !== core.buf) {
        core.refresh()
        u8 = core._u8.subarray(ptr, ptr + CAP)
      }
      const r = encoder.encodeInto(id, u8)
      return r.written === id.length && r.read === id.length ? lookup(ptr, r.written) : slow(id, r)
    }
  return (id) => {
    const r = encoder.encodeInto(id, u8)
    return r.written === id.length && r.read === id.length ? lookup(ptr, r.written) : slow(id, r)
  }
}

/**
 * looks up ids (at most 131072) in one crossing; returns a Float64Array VIEW of scratch_out
 * (valid until the next call). Columnar packing; `{ interleaved: true }` uses Core.encodeStrings
 * + lookup_batch instead (kept to measure the skeleton's packing; NOTE it is lossy for lone
 * surrogates – "x\ud800" matches an inserted "x\ufffd" – the columnar path is not).
 */
export function lookupBatch(core, ids, { interleaved = false } = {}) {
  if (interleaved) {
    core.encodeStrings(ids)
    core.x.lookup_batch(ids.length)
  } else {
    encodeStringsColumnar(core, ids)
    core.x.lookup_batch_cols(ids.length)
  }
  return new Float64Array(core.buf, core.scratchOut, ids.length)
}

/** the ordinal list of slice_ordinals(n): a view (valid until the next call) or a copy */
export function sliceOrdinals(core, n, copy = false) {
  const ptr = core.x.slice_ordinals(n)
  core.refresh() // (it may have grown the memory)
  const len = core._u32[(core.scratchOut >>> 2) + 1]
  const view = new Uint32Array(core.buf, ptr, len)
  return copy ? view.slice() : view
}

/** whether TextDecoder accepts a SharedArrayBuffer-backed view (else copy before decoding) */
export const decoderAcceptsShared = (() => {
  try {
    decoder.decode(new Uint8Array(new SharedArrayBuffer(8)))
    return true
  } catch {
    return false
  }
})()

/** utf8 at ptr..ptr+len of a core, with the copy fallback for shared views */
export function str(core, ptr, len) {
  const view = core.u8.subarray(ptr, ptr + len)
  return decoder.decode(core.mode === "shared" && !decoderAcceptsShared ? view.slice() : view)
}
