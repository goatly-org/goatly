// JS shim of crates/lg-node-index: the compact node index of the logfile datastore (what
// LogFileDataStore keeps in its addresses/byType/parents/digests/owners Maps), node bookkeeping
// (nodeChanges, typeTicks, nodesTouched, stale nodes) and the zero-parse index image + index log.
//
// Boundary rules (see src/abi.mjs): ids and digests cross as utf8 text in batches (Rust detects
// UUIDs / hex digests and stores them binary); results come back as u32 slots in scratch_out or as
// an output buffer the instance owns (read before the next call). Puts are buffered: every other
// method flushes the pending put batch first (they share scratch_in).
import fs from "node:fs"
import { Core } from "./abi.mjs"

const CRATE = "lg-node-index"
const SCRATCH = 1 << 20
const NONE = 0xffffffff
/** nodes per put_batch (the plan's NodeBatch: up to 1,000 per crossing) */
const PUT_BATCH = 1000
const encoder = new TextEncoder()
const utf8 = new TextDecoder()

export const FLAG = {
  LIVE: 1,
  TOUCHED: 2,
  DELETED: 4,
  PLACEHOLDER: 8,
  DIRTY: 16,
  APPENDED: 32,
  DIGEST_HEX: 64,
  DIGEST_STR: 128,
  HAS_LOC: 256,
  ID_STR: 512,
}

export class WasmNodeIndex {
  /** @param {WebAssembly.Module | string} [module] the compiled module (workers get it in workerData) */
  constructor(module = CRATE) {
    this.core = new Core(module)
    this.x = this.core.x
    this.in = this.core.scratchIn
    this.out = this.core.scratchOut
    /** @type {Map<string, number>} */
    this.typeIndexes = new Map()
    /** @type {string[]} */
    this.typeNames = []
    /** @type {Map<string, number>} */
    this.ownerIndexes = new Map()
    /** @type {string[]} */
    this.ownerNames = []
    // the put batch being packed in scratch_in (packEnd: where the packing area ends; a node too
    // large for the scratch is packed into a buffer of its own)
    this.packEnd = this.in + SCRATCH
    this.batchAt = 0
    this.batchCount = 0
    /** ordinals of the puts since `resetOrds()`, by ticket (filled when their batch is sent) */
    this.putOrds = new Uint32Array(4096)
    this.tickets = 0
    this.batchFirstTicket = 0
    /** getNodeIdsByType cache: type index → { tick, ids } */
    this.idCache = new Map()
    // (the first export call allocates the instance's state)
    this.x.ni_live()
    this.views()
  }

  /** (re)reads the memory views: after any export call that may allocate */
  views() {
    this.core.refresh()
    this.u8 = this.core._u8
    this.dv = this.core._dv
    this.u32 = this.core._u32
    if (this.buf?.buffer !== this.core.buf) this.buf = Buffer.from(this.core.buf)
  }
  outU32(i) {
    return this.u32[(this.out >>> 2) + i]
  }

  // ---- names --------------------------------------------------------------------------------

  /** index of a type name (the store's type table) */
  internType(name) {
    let i = this.typeIndexes.get(name)
    if (i === undefined) {
      this.flushPuts()
      const { written } = encoder.encodeInto(name, this.u8.subarray(this.in, this.in + SCRATCH))
      i = this.x.ni_intern_type(written)
      this.views()
      this.typeIndexes.set(name, i)
      this.typeNames[i] = name
    }
    return i
  }
  internOwner(name) {
    let i = this.ownerIndexes.get(name)
    if (i === undefined) {
      this.flushPuts()
      const { written } = encoder.encodeInto(name, this.u8.subarray(this.in, this.in + SCRATCH))
      i = this.x.ni_intern_owner(written)
      this.views()
      this.ownerIndexes.set(name, i)
      this.ownerNames[i] = name
    }
    return i
  }

  // ---- packing ------------------------------------------------------------------------------

  /** writes u16 length + utf8 at `at` (0xFFFF: null); returns the new offset */
  str16(at, s) {
    if (s == null) {
      this.dv.setUint16(at, 0xffff, true)
      return at + 2
    }
    // (Buffer#utf8Write: no subarray per string, unlike encodeInto)
    const written = this.buf.utf8Write(s, at + 2, this.packEnd - at - 2)
    if (written >= 0xffff) throw new RangeError("lg-node-index: an id or digest of 64 KiB or more")
    this.dv.setUint16(at, written, true)
    return at + 2 + written
  }

  /**
   * Buffers a setNode for the index (sent with up to 1,000 others). Returns a ticket: after
   * `flushPuts()`, `putOrds[ticket]` is the node's ordinal.
   * @param {{ id: string, type: number, owner: number, parent?: string | null, digest?: string | null,
   *   counter?: number, children?: string[], fields?: string, loc?: { off: number, len: number, seg?: number } }} n
   *   type/owner: interned indexes (owner 0xFFFF: none); fields: JSON.stringify(node.fields) (undefined: none)
   */
  put(n) {
    const children = n.children?.length ? n.children : undefined
    // (worst case: utf8 is at most 3 bytes per UTF-16 unit)
    let need =
      40 +
      3 * (n.id.length + (n.parent?.length ?? 0) + (n.digest?.length ?? 0)) +
      (n.fields ? 4 + 3 * n.fields.length : 0)
    if (children) for (const c of children) need += 2 + 3 * c.length
    if (this.batchCount >= PUT_BATCH || this.batchAt + need > SCRATCH) this.flushPuts()
    if (need > SCRATCH) return this.putLarge(n, need)
    return this.packPut(n, this.in + this.batchAt)
  }

  /** a node whose ids/fields exceed the scratch (e.g. tens of thousands of children): its own buffer */
  putLarge(n, need) {
    const ptr = this.x.lg_alloc(need) >>> 0
    this.views()
    this.packEnd = ptr + need
    let ticket
    try {
      ticket = this.packPut(n, ptr, ptr)
    } finally {
      this.packEnd = this.in + SCRATCH
      this.batchAt = 0
    }
    this.batchCount = 0
    this.x.ni_put_batch_at(ptr, need, 1)
    this.x.lg_free(ptr, need)
    this.views()
    this.takeOrds(1)
    return ticket
  }

  /** packs one put at `at` (in the batch at `base`) */
  packPut(n, at, base = this.in) {
    const children = n.children?.length ? n.children : undefined
    const dv = this.dv
    dv.setUint16(at, n.type, true)
    dv.setUint16(at + 2, n.owner, true)
    const kids = children ? children.length : 0
    // (flag 4: more than 65,534 children, the count follows as a u32)
    const many = kids >= 0xffff
    dv.setUint16(at + 4, (n.loc ? 1 : 0) | (n.fields !== undefined ? 2 : 0) | (many ? 4 : 0), true)
    dv.setUint16(at + 6, many ? 0xffff : kids, true)
    const counter = n.counter
    dv.setUint32(
      at + 8,
      Number.isInteger(counter) && counter > 0 && counter < 2 ** 32 ? counter : 0,
      true,
    )
    at += 12
    if (many) {
      dv.setUint32(at, kids, true)
      at += 4
    }
    if (n.loc) {
      const { off, len, seg = 0 } = n.loc
      dv.setUint32(at, off % 2 ** 32, true)
      dv.setUint16(at + 4, Math.floor(off / 2 ** 32), true)
      dv.setUint16(at + 6, seg, true)
      dv.setUint32(at + 8, len, true)
      at += 12
    }
    at = this.str16(at, n.id)
    at = this.str16(at, n.parent || null)
    at = this.str16(at, n.digest || null)
    if (children) for (const c of children) at = this.str16(at, c)
    if (n.fields !== undefined) {
      const { written } = encoder.encodeInto(n.fields, this.u8.subarray(at + 4, this.packEnd))
      dv.setUint32(at, written, true)
      at += 4 + written
    }
    this.batchAt = at - base
    this.batchCount++
    return this.tickets++
  }

  /** sends the buffered puts */
  flushPuts() {
    if (!this.batchCount) return
    const count = this.batchCount
    this.batchCount = 0
    this.batchAt = 0
    this.x.ni_put_batch(count)
    this.views()
    this.takeOrds(count)
  }

  /** the ordinals of the last put batch (scratch_out) → putOrds */
  takeOrds(count) {
    const first = this.batchFirstTicket
    if (first + count > this.putOrds.length) {
      const grown = new Uint32Array(Math.max(this.putOrds.length * 2, first + count))
      grown.set(this.putOrds.subarray(0, first))
      this.putOrds = grown
    }
    this.putOrds.set(this.u32.subarray(this.out >>> 2, (this.out >>> 2) + count), first)
    this.batchFirstTicket = first + count
  }

  /** forgets the tickets (call after the ordinals of a batch of puts were used) */
  resetOrds() {
    this.flushPuts()
    this.tickets = 0
    this.batchFirstTicket = 0
  }

  /**
   * record locations after a flush: ordinals, offsets, record sizes (and segments)
   * @param {ArrayLike<number>} ords @param {ArrayLike<number>} offs @param {ArrayLike<number>} lens
   */
  setLocations(ords, offs, lens, segs) {
    this.flushPuts()
    const max = SCRATCH / 16
    for (let start = 0; start < ords.length; start += max) {
      const end = Math.min(ords.length, start + max)
      const dv = this.dv
      let at = this.in
      for (let i = start; i < end; i++, at += 16) {
        const off = offs[i]
        dv.setUint32(at, ords[i], true)
        dv.setUint32(at + 4, lens[i], true)
        dv.setUint32(at + 8, off % 2 ** 32, true)
        dv.setUint16(at + 12, Math.floor(off / 2 ** 32), true)
        dv.setUint16(at + 14, segs ? segs[i] : 0, true)
      }
      this.x.ni_set_locations(end - start)
      // (copy-on-write of image rows may grow the memory)
      this.views()
    }
  }

  /** packs u16+utf8 ids (and digests) into scratch_in from `start`; returns the end index */
  packIds(ids, start, digests) {
    let at = this.in
    const end = this.in + SCRATCH
    let i = start
    for (; i < ids.length; i++) {
      const d = digests ? digests[i] : undefined
      if (at + 4 + 3 * (ids[i].length + (d?.length ?? 0)) > end) break
      at = this.str16(at, ids[i])
      if (digests) at = this.str16(at, d ?? null)
    }
    return i
  }

  // ---- node bookkeeping ---------------------------------------------------------------------

  /**
   * The createNode digest check / touchNode: per id, whether the node exists with that digest
   * (digests omitted or an entry null: exists). Marks the matches touched (unless touch=false).
   * @returns {Uint8Array} 1 per matching id
   */
  touch(ids, digests, touch = true) {
    this.flushPuts()
    const same = new Uint8Array(ids.length)
    for (let start = 0; start < ids.length;) {
      // oxlint-disable-next-line unicorn/no-new-array -- a holey array of that length
      const end = this.packIds(ids, start, digests ?? new Array(ids.length).fill(null))
      this.x.ni_touch_batch(end - start, touch ? 1 : 0)
      this.views()
      for (let i = start; i < end; i++)
        same[i] = (this.u8[this.out + ((i - start) >> 3)] >> ((i - start) & 7)) & 1
      start = end
    }
    return same
  }

  /** a new run: nothing touched */
  clearTouched() {
    this.flushPuts()
    this.x.ni_clear_touched()
    this.views()
  }

  /** deleteNode for these ids; returns how many existed */
  deleteIds(ids) {
    this.flushPuts()
    let n = 0
    for (let start = 0; start < ids.length;) {
      const end = this.packIds(ids, start)
      n += this.x.ni_delete_batch(end - start)
      // (copy-on-write of image columns may grow the memory: views of the old buffer are detached)
      this.views()
      start = end
    }
    this.idCache.clear()
    return n
  }

  // ---- lookups ------------------------------------------------------------------------------

  /** ordinal of an id (undefined: unknown) */
  lookup(id) {
    this.flushPuts()
    const written = this.buf.utf8Write(id, this.in, SCRATCH)
    const o = this.x.ni_lookup(written) >>> 0
    return o === NONE ? undefined : o
  }

  /**
   * The record of a node: 0 not a node, 1 written (`this.loc` = { ord, off, len, seg, type }),
   * 2 pending (not written yet). One crossing; no allocation.
   */
  locate(id) {
    if (this.batchCount) this.flushPuts()
    const written = this.buf.utf8Write(id, this.in, SCRATCH)
    const status = this.x.ni_locate(written)
    if (status) this.readInfo()
    return status
  }
  readInfo() {
    const o = this.out >>> 2
    const u32 = this.u32
    const loc = (this.loc ??= {
      ord: 0,
      flags: 0,
      type: 0,
      owner: 0,
      seg: 0,
      parent: 0,
      len: 0,
      off: 0,
    })
    loc.ord = u32[o]
    loc.flags = u32[o + 1] & 0xffff
    loc.type = u32[o + 1] >>> 16
    loc.owner = u32[o + 2] & 0xffff
    loc.seg = u32[o + 2] >>> 16
    loc.parent = u32[o + 3]
    loc.len = u32[o + 4]
    loc.off = u32[o + 5] + u32[o + 6] * 2 ** 32
    return loc
  }

  /**
   * Batched locate: offsets (Float64Array) and record sizes (Uint32Array, 0: not a node or
   * pending) of the ids
   */
  locateBatch(ids, offs = new Float64Array(ids.length), lens = new Uint32Array(ids.length)) {
    this.flushPuts()
    for (let start = 0; start < ids.length;) {
      const end = Math.min(this.packIds(ids, start), start + SCRATCH / 16)
      this.x.ni_locate_batch(end - start)
      const u32 = this.u32
      let o = this.out >>> 2
      for (let i = start; i < end; i++, o += 4) {
        lens[i] = u32[o + 1]
        offs[i] = u32[o + 2] + (u32[o + 3] & 0xffff) * 2 ** 32
      }
      start = end
    }
    return { offs, lens }
  }

  /** getNodeType */
  getNodeType(id) {
    return this.locate(id) ? this.typeName(this.loc.type) : undefined
  }
  typeName(i) {
    let name = this.typeNames[i]
    if (name === undefined) {
      const len = this.x.ni_name(0, i) >>> 0
      if (len === NONE) return undefined
      name = this.typeNames[i] = utf8.decode(this.u8.subarray(this.out, this.out + len))
      this.typeIndexes.set(name, i)
    }
    return name
  }
  ownerName(i) {
    let name = this.ownerNames[i]
    if (name === undefined) {
      const len = this.x.ni_name(1, i) >>> 0
      if (len === NONE) return undefined
      name = this.ownerNames[i] = utf8.decode(this.u8.subarray(this.out, this.out + len))
      this.ownerIndexes.set(name, i)
    }
    return name
  }
  /** loads the type and owner names of a loaded image */
  syncNames() {
    const types = this.x.ni_type_count()
    for (let i = 0; i < types; i++) this.typeName(i)
    const owners = this.x.ni_owner_count()
    for (let i = 0; i < owners; i++) this.ownerName(i)
  }

  /** getNodeParent: the parent id, null for none, undefined for no node */
  getNodeParent(id) {
    if (!this.locate(id)) return undefined
    return this.loc.parent === NONE ? null : this.idOf(this.loc.parent)
  }
  /** writer only: internal.owner */
  getNodeOwner(id) {
    if (!this.locate(id)) return undefined
    return this.loc.owner === 0xffff ? undefined : this.ownerName(this.loc.owner)
  }
  /** id text of an ordinal */
  idOf(ord) {
    const len = this.x.ni_id_of(ord) >>> 0
    this.views()
    return len === NONE ? undefined : this.buf.utf8Slice(this.out, this.out + len)
  }
  /** getNodeDigest: internal.contentDigest without decoding the node */
  getNodeDigest(id) {
    if (!this.locate(id)) return undefined
    const len = this.x.ni_digest_of(this.loc.ord) >>> 0
    this.views()
    return len === NONE ? undefined : this.buf.utf8Slice(this.out, this.out + len)
  }
  /** the stored digest is `digest` (no string is created; does not touch) */
  digestEquals(id, digest) {
    // exactly `getNodeDigest(id) === digest` of an existing node: undefined/null matches a node
    // without digest (sent as "", which Rust reads as "no digest"; null would mean "any digest"),
    // "" or a non-string never matches (the store keeps no "" or non-string digests)
    if (digest == null) digest = ""
    else if (typeof digest !== "string" || digest === "") return false
    return this.touch([id], [digest], false)[0] === 1
  }

  getTypes() {
    this.flushPuts()
    // (byType key order: first node of a type, rebuilt from the first live nodes after a load)
    const n = this.x.ni_view_count()
    const out = []
    for (let v = 0; v < n; v++) {
      const i = this.x.ni_view_type(v)
      if (this.x.ni_type_live(i) > 0) out.push(this.typeName(i))
    }
    return out
  }
  countNodes(type) {
    this.flushPuts()
    if (!type) return this.x.ni_live()
    const i = this.typeIndexes.get(type)
    return i === undefined ? 0 : this.x.ni_type_live(i)
  }
  getMaxNodeCounter() {
    this.flushPuts()
    return this.x.ni_max_counter()
  }

  /** live ordinals of a type in insertion order (a copy) */
  typeOrdinals(type) {
    this.flushPuts()
    const i = this.typeIndexes.get(type)
    if (i === undefined) return new Uint32Array(0)
    const ptr = this.x.ni_type_ordinals(i) >>> 0
    this.views()
    return this.core.u32s(ptr, this.outU32(0))
  }

  /**
   * getNodeIdsByType: string[] in insertion order, materialized once per type and change tick
   * (the same array is returned until the type changes: callers must not modify it).
   */
  getNodeIdsByType(type) {
    this.flushPuts()
    const i = this.typeIndexes.get(type)
    if (i === undefined) return []
    const tick = this.x.ni_type_tick(i)
    const cached = this.idCache.get(i)
    if (cached && cached.tick === tick) return cached.ids
    const ids = this.decodeIds(this.x.ni_ids_of_type(i) >>> 0)
    this.idCache.set(i, { tick, ids })
    return ids
  }

  /** ids of ordinals (e.g. query results) */
  idsOf(ords) {
    this.flushPuts()
    const out = []
    const max = SCRATCH >>> 2
    for (let start = 0; start < ords.length; start += max) {
      const part = ords.subarray
        ? ords.subarray(start, start + max)
        : ords.slice(start, start + max)
      this.u32.set(part, this.in >>> 2)
      const ids = this.decodeIds(this.x.ni_ids_of(this.in, part.length) >>> 0)
      for (const id of ids) out.push(id)
    }
    return out
  }

  /** the ids output: u32 lens[count] then the text */
  decodeIds(ptr) {
    this.views()
    const count = this.outU32(0)
    const ascii = this.outU32(2) === 1
    const textOff = this.outU32(3)
    // oxlint-disable-next-line unicorn/no-new-array -- a holey array of that length
    const ids = new Array(count)
    const u32 = this.u32
    const buf = this.buf
    let lp = ptr >>> 2
    let at = ptr + textOff
    if (ascii) {
      // one decode, then substrings (V8 sliced strings: a kept id keeps the whole text alive,
      // about what the separate strings would take; the per-type array keeps them all anyway)
      const text = buf.latin1Slice(at, at + this.outU32(1))
      let pos = 0
      for (let i = 0; i < count; i++) {
        const len = u32[lp++]
        ids[i] = text.substring(pos, pos + len)
        pos += len
      }
      return ids
    }
    for (let i = 0; i < count; i++) {
      const len = u32[lp++]
      ids[i] = buf.utf8Slice(at, at + len)
      at += len
    }
    return ids
  }

  /**
   * deleteStaleNodes: ids of the nodes whose root was not touched and that (and whose root)
   * stateful source plugins do not own, by type then insertion order, SitePage skipped
   * @param {Set<string>} statefulOwners
   */
  staleIds(statefulOwners = new Set(), skipType = "SitePage") {
    this.flushPuts()
    const owners = this.x.ni_owner_count()
    for (let i = 0; i < owners; i++)
      this.u8[this.in + i] = statefulOwners.has(this.ownerName(i)) ? 1 : 0
    const skip = this.typeIndexes.get(skipType) ?? 0x10000
    const ptr = this.x.ni_stale(owners, skip) >>> 0
    this.views()
    const ords = this.core.u32s(ptr, this.outU32(0))
    return ords.length ? this.idsOf(ords) : []
  }

  /** a token: changedSince(token) lists the changes after this call */
  mark() {
    this.flushPuts()
    return this.x.ni_mark()
  }
  /**
   * node changes since mark() (nodeChanges): ordinals, their types, whether deleted, and the
   * node digest (u64, as two u32 halves)
   */
  changedSince(token) {
    this.flushPuts()
    const ptr = this.x.ni_changed_since(token) >>> 0
    this.views()
    const n = this.outU32(0)
    const ords = new Uint32Array(n)
    const types = new Uint16Array(n)
    const deleted = new Uint8Array(n)
    const digests = new Uint32Array(2 * n)
    const u32 = this.u32
    for (let i = 0, o = ptr >>> 2; i < n; i++, o += 4) {
      ords[i] = u32[o]
      types[i] = u32[o + 1] & 0xffff
      deleted[i] = (u32[o + 1] >>> 16) & FLAG.LIVE ? 0 : 1
      digests[2 * i] = u32[o + 2]
      digests[2 * i + 1] = u32[o + 3]
    }
    return { ords, types, deleted, digests }
  }

  // ---- images and the index log ---------------------------------------------------------------

  /** the image bytes (a view of the instance's output buffer: valid until the next call) */
  serializeImage(schemaHash = 0) {
    this.flushPuts()
    const ptr =
      this.x.ni_serialize_image(schemaHash >>> 0, Math.floor(schemaHash / 2 ** 32) >>> 0) >>> 0
    this.views()
    return this.u8.subarray(ptr, ptr + this.outU32(0))
  }

  /** writes the image to `file` (a temporary file renamed: complete or missing) */
  persistImage(file, schemaHash = 0) {
    const bytes = this.serializeImage(schemaHash)
    const tmp = `${file}.${process.pid}.tmp`
    const fd = fs.openSync(tmp, "w")
    try {
      for (let done = 0; done < bytes.length;)
        done += fs.writeSync(fd, bytes, done, bytes.length - done)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(tmp, file)
    this.x.ni_free_out()
    // (also the log of the previous generation: frames continue this image)
    this.idCache.clear()
    return bytes.length
  }

  /** loads an image file: one read into instance memory, no per-entry parse. false: not loaded */
  loadImage(file, verify = true) {
    this.flushPuts()
    let fd
    try {
      fd = fs.openSync(file, "r")
    } catch {
      return false
    }
    let ok = false
    try {
      const size = fs.fstatSync(fd).size
      const ptr = this.x.lg_alloc(size) >>> 0
      this.views()
      const view = this.u8.subarray(ptr, ptr + size)
      for (let done = 0; done < size;) {
        const n = fs.readSync(fd, view, done, size - done, done)
        if (n <= 0) break
        done += n
      }
      // (the instance takes the buffer over, also when the image is rejected)
      ok = this.x.ni_load_image(ptr, size, verify ? 1 : 0) === 1
    } finally {
      fs.closeSync(fd)
    }
    this.views()
    this.idCache.clear()
    this.typeIndexes.clear()
    this.typeNames = []
    this.ownerIndexes.clear()
    this.ownerNames = []
    this.syncNames()
    return ok
  }

  /** appends the changes since the last persist as one frame to the log file; returns its bytes */
  appendLogFrame(file) {
    this.flushPuts()
    const ptr = this.x.ni_append_log_frame() >>> 0
    this.views()
    const len = this.outU32(0)
    if (!len) return 0
    const fd = fs.openSync(file, "a")
    try {
      const bytes = this.u8.subarray(ptr, ptr + len)
      for (let done = 0; done < len;) done += fs.writeSync(fd, bytes, done, len - done)
    } finally {
      fs.closeSync(fd)
    }
    this.x.ni_free_out()
    return len
  }

  /**
   * Replays the log's complete frames of this image generation; `truncate`: cuts a torn tail off
   * the file (the writer). Returns { frames, bytes }.
   */
  replayLog(file, truncate = false) {
    this.flushPuts()
    let raw
    try {
      raw = fs.readFileSync(file)
    } catch {
      return { frames: 0, bytes: 0 }
    }
    const ptr = this.core.put(raw)
    const bytes = this.x.ni_replay_frames(ptr, raw.length) >>> 0
    this.views()
    const frames = this.outU32(0)
    this.core.free(ptr, raw.length)
    if (truncate && bytes < raw.length) fs.truncateSync(file, bytes)
    this.idCache.clear()
    this.syncNames()
    return { frames, bytes }
  }

  generation() {
    return this.x.ni_generation()
  }
  bytesInUse() {
    return this.core.bytesInUse()
  }
  bytesCommitted() {
    return this.core.bytesCommitted()
  }
  reset() {
    this.flushPuts()
    this.x.ni_reset()
    this.views()
    this.typeIndexes.clear()
    this.typeNames = []
    this.ownerIndexes.clear()
    this.ownerNames = []
    this.idCache.clear()
    this.resetOrds()
  }
}
