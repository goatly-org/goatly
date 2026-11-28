// JS shim of crates/lg-hash: bit-identical createNodeId / uuidv5 / partitionHash / murmurhash /
// hashString, and XXH3-64/128 digests, computed in WebAssembly.
//
// Same signatures and outputs as packages/little-gatsby/src/node/utils/create-node-id.ts,
// partition-hash.ts, murmurhash.ts and build/incremental.ts hashString (checked by
// bench/hash-parity.mjs). One `Hasher` per thread (private memory).
//
// Boundary: strings go into the fixed scratch_in region (TextEncoder.encodeInto for utf8, a
// Uint16Array/Uint8Array view for the UTF-16/latin1 hashes); results come back from scratch_out
// as latin1 bytes. Inputs larger than scratch_in go through an lg_alloc buffer. The views are
// recreated only when the memory grew (namespace registration and lg_alloc can grow it).
import { Core } from "./abi.mjs"

const encoder = new TextEncoder()
const SCRATCH = 1 << 20
const BATCH = 1000

export class Hasher {
  /**
   * @param {{ core?: Core, memo?: boolean }} [options] memo: remember createNodeId results per
   *   namespace (unbounded Map; worthwhile when names repeat, e.g. author/category references)
   */
  constructor({ core = new Core("lg-hash"), memo = false } = {}) {
    this.core = core
    this.x = core.x
    this.in = core.scratchIn
    this.out = core.scratchOut
    /** @type {Map<string, number>} namespace string -> slot */
    this.namespaces = new Map()
    /** @type {Map<string, Map<string, string>> | undefined} */
    this.memo = memo ? new Map() : undefined
    this._buf = undefined
    this._views()
  }

  _views() {
    const buf = this.core.memory.buffer
    if (buf === this._buf) return
    this._buf = buf
    this.b = Buffer.from(buf)
    this.u8 = new Uint8Array(buf)
    this.u16 = new Uint16Array(buf)
    this.inU8 = this.u8.subarray(this.in, this.in + SCRATCH)
    this.dv = new DataView(buf)
  }

  /** the slot of a createNodeId namespace string (registered on first use) */
  slot(namespace) {
    let slot = this.namespaces.get(namespace)
    if (slot === undefined) {
      const { written } = encoder.encodeInto(namespace, this._utf8Target(namespace))
      slot = this._withInput(written, (ptr) => this.x.hash_ns_name(ptr, written))
      this.namespaces.set(namespace, slot)
    }
    return slot
  }

  // (utf8 needs at most 3 bytes per UTF-16 unit; longer strings go through lg_alloc)
  _utf8Target(s) {
    this._views()
    if (s.length * 3 <= SCRATCH) return this.inU8
    this._big = this.x.lg_alloc(s.length * 3)
    this._bigLen = s.length * 3
    this._views()
    return this.u8.subarray(this._big, this._big + this._bigLen)
  }
  _withInput(_len, fn) {
    if (this._big === undefined) return fn(this.in)
    const ptr = this._big
    try {
      return fn(ptr)
    } finally {
      this.x.lg_free(ptr, this._bigLen)
      this._big = undefined
      this._views()
    }
  }

  /** `createNodeId(id, namespace)` of utils/create-node-id.ts */
  createNodeId(id, namespace = "") {
    let input = id
    if (typeof input === "number") input = input.toString()
    else if (typeof input !== "string") {
      throw new Error(`createNodeId() expects a string or number, received ${typeof input}`)
    }
    let memo
    if (this.memo !== undefined) {
      memo = this.memo.get(namespace)
      if (memo === undefined) this.memo.set(namespace, (memo = new Map()))
      const hit = memo.get(input)
      if (hit !== undefined) return hit
    }
    const slot = this.slot(namespace)
    const { written } = encoder.encodeInto(input, this._utf8Target(input))
    this._withInput(written, (ptr) => this.x.hash_create_node_id(slot, ptr, written))
    const out = this.b.latin1Slice(this.out, this.out + 36)
    if (memo !== undefined) memo.set(input, out)
    return out
  }

  /**
   * createNodeId of many ids in one namespace, up to BATCH per crossing (a number, a non-string
   * or a name that does not fit the rest of scratch_in falls back to the single call)
   * @param {(string | number)[]} ids
   */
  createNodeIds(ids, namespace = "") {
    const slot = this.slot(namespace)
    // oxlint-disable-next-line unicorn/no-new-array -- a holey array of that length
    const res = new Array(ids.length)
    for (let start = 0; start < ids.length;) {
      this._views()
      const u8 = this.u8
      const dv = this.dv
      let off = this.in + 4
      const end = this.in + SCRATCH
      let n = 0
      for (; n < BATCH && start + n < ids.length; n++) {
        const s = ids[start + n]
        // (numbers, non-strings and names that do not fit go through the single call, which
        // converts / throws exactly like the TS createNodeId)
        if (typeof s !== "string" || off + 4 + s.length * 3 > end) break
        const { written } = encoder.encodeInto(s, u8.subarray(off + 4, end))
        dv.setUint32(off, written, true)
        off += 4 + written
      }
      if (n === 0) {
        res[start] = this.createNodeId(ids[start], namespace)
        start++
        continue
      }
      dv.setUint32(this.in, n, true)
      this.x.hash_create_node_id_batch(slot)
      const b = this.b
      for (let i = 0, o = this.out; i < n; i++, o += 36) res[start + i] = b.latin1Slice(o, o + 36)
      start += n
    }
    return res
  }

  /** `uuidv5(name, namespaceUuid)` of utils/create-node-id.ts */
  uuidv5(name, namespace) {
    const key = `\0uuid:${namespace}`
    let slot = this.namespaces.get(key)
    if (slot === undefined) {
      const bytes = Buffer.from(namespace.replace(/-/g, ""), "hex")
      if (bytes.length !== 16) throw new TypeError("Invalid UUID")
      this._views()
      this.u8.set(bytes, this.in)
      slot = this.x.hash_ns_uuid(this.in)
      this.namespaces.set(key, slot)
    }
    const { written } = encoder.encodeInto(name, this._utf8Target(name))
    this._withInput(written, (ptr) => this.x.hash_uuidv5(slot, ptr, written))
    return this.b.latin1Slice(this.out, this.out + 36)
  }

  /** `partitionHash(...parts)` of utils/partition-hash.ts (UTF-16 units, parts joined by 0) */
  partitionHash(...parts) {
    let units = Math.max(0, parts.length - 1)
    for (const p of parts) units += p.length
    this._views()
    let ptr = this.in
    let big
    if (units * 2 > SCRATCH) {
      big = this.x.lg_alloc(units * 2)
      this._views()
      ptr = big
    }
    const u16 = this.u16
    let j = ptr >>> 1
    for (let p = 0; p < parts.length; p++) {
      if (p > 0) u16[j++] = 0
      const s = parts[p]
      for (let i = 0; i < s.length; i++) u16[j++] = s.charCodeAt(i)
    }
    const h = this.x.hash_partition_utf16(ptr, units) >>> 0
    if (big !== undefined) {
      this.x.lg_free(big, units * 2)
      this._views()
    }
    return h
  }

  /** partitionHash of many single-part keys (one crossing per ~BATCH keys) -> Uint32Array */
  partitionHashes(keys) {
    const res = new Uint32Array(keys.length)
    const end = this.in + SCRATCH
    for (let start = 0; start < keys.length;) {
      this._views()
      const u16 = this.u16
      const dv = this.dv
      let off = this.in + 4
      let n = 0
      for (; n < BATCH && start + n < keys.length; n++) {
        const s = keys[start + n]
        if (off + 4 + s.length * 2 + 3 > end) break
        dv.setUint32(off, s.length, true)
        let j = (off + 4) >>> 1
        for (let i = 0; i < s.length; i++) u16[j++] = s.charCodeAt(i)
        off += 4 + ((s.length * 2 + 3) & ~3)
      }
      if (n === 0) {
        res[start] = this.partitionHash(keys[start])
        start++
        continue
      }
      dv.setUint32(this.in, n, true)
      this.x.hash_partition_batch()
      res.set(new Uint32Array(this._buf, this.out, n), start)
      start += n
    }
    return res
  }

  /** `murmurhash(str, seed)` of utils/murmurhash.ts (charCodeAt & 0xff) */
  murmurhash(str, seed) {
    this._views()
    let ptr = this.in
    let big
    if (str.length > SCRATCH) {
      big = this.x.lg_alloc(str.length)
      this._views()
      ptr = big
    }
    const u8 = this.u8
    for (let i = 0; i < str.length; i++) u8[ptr + i] = str.charCodeAt(i)
    const h = this.x.hash_murmur2(ptr, str.length, seed) >>> 0
    if (big !== undefined) {
      this.x.lg_free(big, str.length)
      this._views()
    }
    return h
  }

  _utf8Call(s, fn) {
    const { written } = encoder.encodeInto(s, this._utf8Target(s))
    this._withInput(written, (ptr) => fn(ptr, written))
  }

  /** `hashString(s)` of build/incremental.ts: first 16 hex chars of SHA-1 (comparison only) */
  hashString(s) {
    this._utf8Call(s, (p, n) => this.x.hash_sha1_16hex(p, n))
    return this.b.latin1Slice(this.out, this.out + 16)
  }

  /** XXH3-64 of the utf8 of `s` as 16 hex chars (canonical, big-endian) */
  xxh3_64Hex(s) {
    this._utf8Call(s, (p, n) => this.x.hash_xxh3_64(p, n))
    return this.b.latin1Slice(this.out + 8, this.out + 24)
  }

  /** XXH3-64 of bytes as a BigInt */
  xxh3_64Bytes(bytes) {
    this._bytesCall(bytes, (p, n) => this.x.hash_xxh3_64(p, n))
    return this.dv.getBigUint64(this.out, true)
  }

  /** XXH3-128 of the utf8 of `s` as 32 hex chars (canonical: high64 then low64) */
  xxh3_128Hex(s) {
    this._utf8Call(s, (p, n) => this.x.hash_xxh3_128(p, n))
    return this.b.latin1Slice(this.out + 16, this.out + 48)
  }

  /** XXH3-128 of bytes as 32 hex chars */
  xxh3_128BytesHex(bytes) {
    this._bytesCall(bytes, (p, n) => this.x.hash_xxh3_128(p, n))
    return this.b.latin1Slice(this.out + 16, this.out + 48)
  }

  _bytesCall(bytes, fn) {
    this._views()
    if (bytes.length <= SCRATCH) {
      this.u8.set(bytes, this.in)
      return fn(this.in, bytes.length)
    }
    const ptr = this.core.put(bytes)
    this._views()
    try {
      return fn(ptr, bytes.length)
    } finally {
      this.x.lg_free(ptr, bytes.length)
      this._views()
    }
  }

  bytesInUse() {
    return this.core.bytesInUse()
  }
  bytesCommitted() {
    return this.core.bytesCommitted()
  }
}

let shared
const hasher = () => (shared ??= new Hasher())

/** drop-in for createNodeId of utils/create-node-id.ts */
export const createNodeIdWasm = (id, namespace = "") => hasher().createNodeId(id, namespace)
/** drop-in for partitionHash of utils/partition-hash.ts */
export const partitionHashWasm = (...parts) => hasher().partitionHash(...parts)
/** drop-in for murmurhash of utils/murmurhash.ts */
export const murmurhashWasm = (str, seed) => hasher().murmurhash(str, seed)
