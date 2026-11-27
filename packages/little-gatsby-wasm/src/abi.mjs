// The JS side of the boundary ABI (crates/lg-abi). One instance per thread, private memory by
// default. Rules:
// - exports take and return numbers only; data crosses through scratch regions or lg_alloc
//   buffers;
// - typed-array views detach when the memory grows: call `refresh()` (or use the getters, which
//   refresh) after every export call that may allocate, never keep a view across such a call.
import fs from "node:fs"
import path from "node:path"

const dist = path.join(import.meta.dirname, "../dist")
const modules = new Map()

/** the compiled module of a crate (cached; can be passed to workers in workerData) */
export function compile(crate) {
  let mod = modules.get(crate)
  if (!mod) {
    mod = new WebAssembly.Module(fs.readFileSync(path.join(dist, `${crate}.wasm`)))
    modules.set(crate, mod)
  }
  return mod
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export class Core {
  /**
   * @param {string | WebAssembly.Module} crateOrModule
   * @param {Record<string, Function>} [imports] extra functions of the "env" import module
   */
  constructor(crateOrModule, imports = {}) {
    const mod = typeof crateOrModule === "string" ? compile(crateOrModule) : crateOrModule
    let self
    const env = {
      host_panic: (ptr, len) => {
        throw new Error(`wasm panic: ${decoder.decode(self.u8.subarray(ptr, ptr + len))}`)
      },
      ...imports,
    }
    // (imports the module doesn't declare are ignored; declared ones that are missing throw)
    this.instance = new WebAssembly.Instance(mod, { env })
    self = this
    this.x = this.instance.exports
    this.memory = this.x.memory
    this.buf = undefined
    this.refresh()
    this.scratchIn = this.x.lg_scratch_in()
    this.scratchOut = this.x.lg_scratch_out()
    this.refresh()
  }

  /** recreates the views when the memory grew */
  refresh() {
    if (this.memory.buffer !== this.buf) {
      this.buf = this.memory.buffer
      this._u8 = new Uint8Array(this.buf)
      this._u32 = new Uint32Array(this.buf)
      this._f64 = new Float64Array(this.buf)
      this._dv = new DataView(this.buf)
    }
  }
  get u8() {
    this.refresh()
    return this._u8
  }
  get u32() {
    this.refresh()
    return this._u32
  }
  get f64() {
    this.refresh()
    return this._f64
  }
  get dv() {
    this.refresh()
    return this._dv
  }

  /** copies bytes into a new lg_alloc buffer, returns its pointer (free with `free`) */
  put(bytes) {
    const ptr = this.x.lg_alloc(bytes.length)
    this.u8.set(bytes, ptr)
    return ptr
  }
  free(ptr, len) {
    this.x.lg_free(ptr, len)
  }

  /**
   * packs strings as [u32 count]([u32 len][utf8 bytes])* at `ptr` (default: scratch in); returns
   * the bytes written. Throws when they don't fit in `cap` bytes.
   */
  encodeStrings(strs, ptr = this.scratchIn, cap = 1 << 20) {
    const u8 = this.u8
    const dv = this.dv
    let off = ptr + 4
    const end = ptr + cap
    dv.setUint32(ptr, strs.length, true)
    for (const s of strs) {
      if (off + 4 + s.length * 3 > end) throw new RangeError("encodeStrings: scratch overflow")
      const { written } = encoder.encodeInto(s, u8.subarray(off + 4, end))
      dv.setUint32(off, written, true)
      off += 4 + written
    }
    return off - ptr
  }

  /** utf8 string at ptr..ptr+len */
  str(ptr, len) {
    return decoder.decode(this.u8.subarray(ptr, ptr + len))
  }

  /** a copy of u32s at ptr (count items) */
  u32s(ptr, count) {
    return this.u32.slice(ptr >>> 2, (ptr >>> 2) + count)
  }

  bytesInUse() {
    return this.x.lg_bytes_in_use()
  }
  bytesCommitted() {
    return this.x.lg_bytes_committed()
  }
}
