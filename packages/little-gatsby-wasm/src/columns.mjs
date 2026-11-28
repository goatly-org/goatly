// JS side of crates/lg-columns: slim rows (a plain-msgpack segment file) → typed columns in WASM,
// and the query kernels of the query engine's lazy path for raw (resolver-free) plans.
//
//   const writer = new SlimRowWriter(file)          // during sourcing: one row per node
//   writer.add(ordinal, node); writer.close()
//   const cols = new WasmColumns({ slimFile: file }) // per thread (private memory)
//   cols.setType("Post", ordinals, ids)              // insertion order (getNodeIdsByType)
//   const h = cols.planFor("Post", filter, sorts, { isLeaf, isRaw }) // -1: the JS engine must answer
//   cols.queryIds(h, skip, limit)                    // { totalCount, ids } | undefined (fallback)
//
// Results cross the boundary as u32 positions in the type's insertion order (a view of the
// result kept in WASM); ids are taken from the type's id array (built once per generation).
import fs from "node:fs"
import { Packr } from "msgpackr"
import { Core, compile } from "./abi.mjs"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

// ---------------------------------------------------------------------------------------------
// slim rows
// ---------------------------------------------------------------------------------------------

// (verbatim from packages/little-gatsby/src/node/schema/query-engine.ts:1258,1270 and 1310-1336:
// the rule of which top-level fields a slim node leaves out)
const SLIM_OMIT_BYTES = 16 + 2 * 1024
const SLIM_KEEP = new Set(["id", "parent", "children", "internal"])
function sizeUpTo(value, limit) {
  if (typeof value === "string") return 16 + value.length * 2
  if (value === null || typeof value !== "object") return 8
  let size = 0
  const stack = [value]
  while (stack.length && size < limit) {
    const v = stack.pop()
    if (typeof v === "string") size += 16 + v.length * 2
    else if (v === null || typeof v !== "object") size += 8
    else if (Array.isArray(v)) {
      size += 32
      for (const item of v) {
        if ((size += 8) >= limit) break
        stack.push(item)
      }
    } else {
      size += 32
      for (const k in v) {
        if ((size += 24) >= limit) break
        stack.push(v[k])
      }
    }
  }
  return size
}

/**
 * Whether msgpack (plain mode) writes the value as the same JSON-like value the engine sees:
 * no Map/Set/class instances/typed arrays/functions/symbols/BigInts. (Dates, undefined and
 * Buffers are also recognised by the WASM reader as msgpack ext/bin values.)
 */
function plain(value, depth = 0) {
  if (value === null) return true
  const t = typeof value
  if (t === "string" || t === "number" || t === "boolean") return true
  if (t !== "object" || depth > 64) return false
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) if (!plain(value[i], depth + 1)) return false
    return true
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return false
  for (const k in value) if (!plain(value[k], depth + 1)) return false
  return true
}

const META = "\0lg"
const WINDOW = 1 << 20

/**
 * Appends slim rows to a segment file: `[u32 ordinal][u32 len][msgpack map]` per row, the map of
 * the node's top-level fields of less than SLIM_OMIT_BYTES (approximate in-memory size, like
 * slimSetOf), packed by msgpackr without records/structured clone. Fields left out (too large) or
 * not plain are named in the row's "\0lg" entry ({ o: [...], q: [...] }): their columns are
 * unsupported (the JS engine reads whole nodes for them). A later row of an ordinal replaces the
 * earlier one.
 */
export class SlimRowWriter {
  /** @param {string} file */
  constructor(file, { append = false } = {}) {
    this.file = file
    this.fd = fs.openSync(file, append ? "a" : "w")
    this.packr = new Packr({ useRecords: false, structuredClone: false, moreTypes: false })
    this.buf = Buffer.allocUnsafe(WINDOW)
    this.used = 0
    this.rows = 0
    this.bytes = append ? fs.fstatSync(this.fd).size : 0
  }

  /** @param {number} ordinal @param {Record<string, any>} node */
  add(ordinal, node) {
    const row = {}
    let omitted, opaque
    for (const key in node) {
      const value = node[key]
      if (value === undefined) continue
      if (!SLIM_KEEP.has(key) && sizeUpTo(value, SLIM_OMIT_BYTES) >= SLIM_OMIT_BYTES) {
        ;(omitted ??= []).push(key)
        continue
      }
      if (!plain(value)) {
        ;(opaque ??= []).push(key)
        continue
      }
      row[key] = value
    }
    if (omitted || opaque)
      row[META] = opaque ? (omitted ? { o: omitted, q: opaque } : { q: opaque }) : { o: omitted }
    const packed = this.packr.pack(row)
    const len = packed.length
    if (this.used + 8 + len > this.buf.length) this.flush()
    if (8 + len > this.buf.length) {
      // (a row larger than the buffer: written on its own)
      const head = Buffer.allocUnsafe(8)
      head.writeUInt32LE(ordinal, 0)
      head.writeUInt32LE(len, 4)
      fs.writeSync(this.fd, head)
      fs.writeSync(this.fd, packed)
    } else {
      const b = this.buf
      b.writeUInt32LE(ordinal, this.used)
      b.writeUInt32LE(len, this.used + 4)
      packed.copy(b, this.used + 8)
      this.used += 8 + len
    }
    this.rows++
    this.bytes += 8 + len
  }

  flush() {
    if (this.used) fs.writeSync(this.fd, this.buf, 0, this.used)
    this.used = 0
  }

  close() {
    this.flush()
    fs.closeSync(this.fd)
    this.fd = -1
  }
}

// ---------------------------------------------------------------------------------------------
// plans
// ---------------------------------------------------------------------------------------------

const OPS = { eq: 0, ne: 1, in: 2, nin: 3, gt: 4, gte: 5, lt: 6, lte: 7 }
const OPERATORS = new Set(["eq", "ne", "in", "nin", "regex", "glob", "gt", "gte", "lt", "lte"])
const K = { null: 0, false: 1, true: 2, num: 3, str: 4 }
export const FALLBACK = -1

/** (query-engine.ts:276 isOperatorObject) */
function isOperatorObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const keys = Object.keys(value)
  return keys.length > 0 && keys.every((k) => OPERATORS.has(k))
}

class Unsupported extends Error {}

/** an operand (JSON scalars only) */
function operand(v) {
  if (v === null) return { kind: K.null, num: 0 }
  if (v === true || v === false) return { kind: v ? K.true : K.false, num: +v }
  if (typeof v === "number") {
    if (Number.isNaN(v)) throw new Unsupported()
    return { kind: K.num, num: v }
  }
  if (typeof v === "string") return { kind: K.str, num: Number(v), str: v }
  throw new Unsupported()
}

/**
 * compileFilter (query-engine.ts:282) as leaves on absolute paths. `isLeaf(path)`: whether the
 * schema field at the path is a leaf (undefined: not in the schema → isOperatorObject decides).
 */
function flattenFilter(filter, prefix, leaves, isLeaf) {
  if (!filter || typeof filter !== "object") return
  for (const [field, value] of Object.entries(filter)) {
    if (value === undefined || value === null) continue
    const path = [...prefix, field]
    const schemaLeaf = isLeaf?.(path)
    const leaf = schemaLeaf !== undefined ? schemaLeaf : isOperatorObject(value)
    if (leaf) {
      if (!value || typeof value !== "object") continue
      const ops = []
      for (const [op, fv] of Object.entries(value)) {
        if (fv === undefined) continue
        if (op === "regex" || op === "glob") throw new Unsupported()
        const code = OPS[op]
        if (code === undefined) continue
        if (op === "in" || op === "nin") ops.push({ code, operands: [].concat(fv).map(operand) })
        else ops.push({ code, operands: [operand(fv)] })
      }
      leaves.push({ path, ops })
    } else if (value && typeof value === "object" && "elemMatch" in value) throw new Unsupported()
    else if (value && typeof value === "object") {
      if (Array.isArray(value)) throw new Unsupported()
      flattenFilter(value, path, leaves, isLeaf)
    }
  }
}

class Writer {
  constructor(u8, dv, at, cap) {
    Object.assign(this, { u8, dv, at, p: at, end: at + cap })
  }
  room(n) {
    if (this.p + n > this.end) throw new Unsupported()
  }
  u8v(v) {
    this.room(1)
    this.dv.setUint8(this.p++, v)
  }
  u16(v) {
    this.room(2)
    this.dv.setUint16(this.p, v, true)
    this.p += 2
  }
  u32(v) {
    this.room(4)
    this.dv.setUint32(this.p, v, true)
    this.p += 4
  }
  f64(v) {
    this.room(8)
    this.dv.setFloat64(this.p, v, true)
    this.p += 8
  }
  /** utf8 with a u16 (or u32) length prefix */
  str(s, wide = false) {
    this.room((wide ? 4 : 2) + s.length * 3)
    const { written } = encoder.encodeInto(s, this.u8.subarray(this.p + (wide ? 4 : 2), this.end))
    if (wide) this.dv.setUint32(this.p, written, true)
    else this.dv.setUint16(this.p, written, true)
    this.p += (wide ? 4 : 2) + written
  }
  path(segs) {
    if (!segs.length || segs.length > 255) throw new Unsupported()
    this.u8v(segs.length)
    for (const s of segs) this.str(String(s))
  }
}

// ---------------------------------------------------------------------------------------------
// the column store of a thread
// ---------------------------------------------------------------------------------------------

const ST_OK = 0
const ST_NEED = 1
const ST_UNSUPPORTED = 2

export class WasmColumns {
  /**
   * @param {{ module?: WebAssembly.Module, slimFile?: string }} [options]
   */
  constructor({ module = compile("lg-columns"), slimFile } = {}) {
    this.core = new Core(module)
    this.x = this.core.x
    this.slimFile = slimFile
    /** type name → { idx, ids } */
    this.types = new Map()
    /** result key → plan handle (FALLBACK for plans the kernels can't run) */
    this.plans = new Map()
    this.planType = []
    this.passes = 0
  }

  typeIdx(name) {
    let t = this.types.get(name)
    if (!t) this.types.set(name, (t = { idx: this.types.size, ids: [] }))
    return t.idx
  }

  /**
   * The nodes of a type: their row ordinals and ids, in insertion order. A new generation of the
   * type: its columns, orders and results are dropped (plans are kept).
   * @param {string} name @param {Uint32Array} ordinals @param {string[]} ids
   */
  setType(name, ordinals, ids) {
    const idx = this.typeIdx(name)
    this.types.get(name).ids = ids
    const bytes = new Uint8Array(ordinals.buffer, ordinals.byteOffset, ordinals.byteLength)
    const ptr = this.core.put(bytes)
    this.x.col_set_type(idx, ptr, ordinals.length)
    this.core.free(ptr, bytes.length)
    return idx
  }

  /**
   * The plan of a query (cached by the same key as query-engine.ts resultKey). `sorts`:
   * normalizeSort's SortSpec[]. `isLeaf(path)`: schema leaves (see flattenFilter). `isRaw(path)`
   * (required): false when a field on the path has a custom resolver (@link, @proxy,
   * createResolvers, ...) – the query engine materializes those (treeNeedsResolve), the kernels
   * only see the stored values, so such plans fall back.
   * @returns {number} a handle, or FALLBACK
   */
  planFor(type, filter, sorts = [], { isLeaf, isRaw } = {}) {
    const key = `${type}::${JSON.stringify(filter ?? null)}::${JSON.stringify(sorts)}`
    let h = this.plans.get(key)
    if (h !== undefined) return h
    if (typeof isRaw !== "function")
      throw new TypeError("WasmColumns.planFor: options.isRaw(path) is required")
    h = this.compilePlan(type, filter, sorts, isLeaf, isRaw)
    this.plans.set(key, h)
    return h
  }

  compilePlan(type, filter, sorts, isLeaf, isRaw) {
    const t = this.types.get(type)
    if (!t) return FALLBACK
    try {
      const leaves = []
      flattenFilter(filter, [], leaves, isLeaf)
      if (leaves.length > 255 || sorts.length > 255) return FALLBACK
      for (const leaf of leaves) if (!isRaw(leaf.path)) return FALLBACK
      for (const s of sorts) if (!isRaw(s.path)) return FALLBACK
      const core = this.core
      const w = new Writer(core.u8, core.dv, core.scratchIn, 1 << 20)
      w.u32(t.idx)
      w.u8v(0)
      w.u8v(sorts.length)
      for (const s of sorts) {
        w.path(s.path)
        w.u8v(s.order === "DESC" ? 1 : 0)
      }
      w.u8v(leaves.length)
      for (const leaf of leaves) {
        w.path(leaf.path)
        if (leaf.ops.length > 255) return FALLBACK
        w.u8v(leaf.ops.length)
        for (const op of leaf.ops) {
          w.u8v(op.code)
          if (op.code === OPS.in || op.code === OPS.nin) {
            if (op.operands.length > 65535) return FALLBACK
            w.u16(op.operands.length)
          }
          for (const o of op.operands) {
            w.u8v(o.kind)
            w.f64(o.num)
            if (o.kind === K.str) w.str(o.str, true)
          }
        }
      }
      const h = this.x.col_plan(w.p - core.scratchIn)
      if (h >= 0) this.planType[h] = t
      return h < 0 ? FALLBACK : h
    } catch (e) {
      if (e instanceof Unsupported) return FALLBACK
      throw e
    }
  }

  /** builds the pending columns of a type with one pass over the slim row file */
  pass(typeIdx) {
    if (!this.x.col_pass_begin(typeIdx)) return
    this.passes++
    const fd = fs.openSync(this.slimFile, "r")
    try {
      let off = 0
      for (;;) {
        // (views: refreshed for every window, the pass allocates)
        const u8 = this.core.u8
        const n = fs.readSync(fd, u8, this.core.scratchIn, WINDOW, off)
        if (n === 0) break
        const used = this.x.col_pass_feed(n)
        if (used === 0) throw new Error("lg-columns: a slim row is larger than the 1 MiB window")
        off += used
      }
    } finally {
      fs.closeSync(fd)
      this.x.col_pass_end()
    }
  }

  /** columns of these paths of a type, built now with one pass (e.g. all fields of known queries) */
  prepare(type, paths) {
    const idx = this.typeIdx(type)
    const core = this.core
    const w = new Writer(core.u8, core.dv, core.scratchIn, 1 << 20)
    w.u32(paths.length)
    for (const p of paths) w.path(p)
    if (this.x.col_require(idx, w.p - core.scratchIn) > 0) this.pass(idx)
  }

  /** col_run with the passes it asks for: the status */
  run(h, skip, limit) {
    for (;;) {
      const st = this.x.col_run(h, skip, limit ?? -1)
      if (st !== ST_NEED) return st
      this.pass(this.planType[h].idx)
    }
  }

  /**
   * The page of a plan's result: positions in the type's insertion order (a copy).
   * @returns {{ totalCount: number, positions: Uint32Array } | undefined} undefined: fallback
   */
  query(h, skip = 0, limit) {
    if (h === FALLBACK) return undefined
    if (this.run(h, skip, limit) !== ST_OK) return undefined
    const u32 = this.core.u32
    const o = this.core.scratchOut >>> 2
    const ptr = u32[o + 1] >>> 2
    return {
      totalCount: this.core.f64[(this.core.scratchOut >>> 3) + 2],
      positions: u32.slice(ptr, ptr + u32[o + 2]),
    }
  }

  /**
   * The page as node ids (the type's id array; no copy of the positions).
   * @returns {{ totalCount: number, ids: string[] } | undefined} undefined: fallback
   */
  queryIds(h, skip = 0, limit) {
    if (h === FALLBACK) return undefined
    if (this.run(h, skip, limit) !== ST_OK) return undefined
    const u32 = this.core.u32
    const o = this.core.scratchOut >>> 2
    const ptr = u32[o + 1] >>> 2
    const len = u32[o + 2]
    const all = this.planType[h].ids
    // oxlint-disable-next-line unicorn/no-new-array -- a holey array of that length
    const ids = new Array(len)
    for (let i = 0; i < len; i++) ids[i] = all[u32[ptr + i]]
    return { totalCount: this.core.f64[(this.core.scratchOut >>> 3) + 2], ids }
  }

  writePath(path) {
    const core = this.core
    const w = new Writer(core.u8, core.dv, core.scratchIn, 1 << 20)
    w.path(typeof path === "string" ? path.split(".") : path)
    return w.p - core.scratchIn
  }

  /**
   * resolvers.ts distinct over the plan's page (skip/limit like the connection's).
   * @returns {string[] | undefined} undefined: fallback
   */
  distinct(h, path, skip = 0, limit, { isRaw } = {}) {
    if (h === FALLBACK) return undefined
    if (typeof isRaw !== "function")
      throw new TypeError("WasmColumns.distinct: options.isRaw(path) is required")
    if (!isRaw(typeof path === "string" ? path.split(".") : path)) return undefined
    let st
    for (;;) {
      st = this.x.col_distinct(h, this.writePath(path), skip, limit ?? -1)
      if (st !== ST_NEED) break
      this.pass(this.planType[h].idx)
    }
    if (st !== ST_OK) return undefined
    const u32 = this.core.u32
    const o = this.core.scratchOut >>> 2
    const ptr = u32[o + 1]
    const dv = this.core.dv
    const u8 = this.core.u8
    const n = dv.getUint32(ptr, true)
    // oxlint-disable-next-line unicorn/no-new-array -- a holey array of that length
    const out = new Array(n)
    let p = ptr + 4
    for (let i = 0; i < n; i++) {
      const len = dv.getUint32(p, true)
      out[i] = decoder.decode(u8.subarray(p + 4, p + 4 + len))
      p += 4 + len
    }
    return out
  }

  /**
   * resolvers.ts min/max/sum over the plan's page: a number, null, or undefined (fallback)
   * @param {"min" | "max" | "sum"} kind
   */
  aggregate(h, path, kind, skip = 0, limit, { isRaw } = {}) {
    if (h === FALLBACK) return undefined
    if (typeof isRaw !== "function")
      throw new TypeError("WasmColumns.aggregate: options.isRaw(path) is required")
    if (!isRaw(typeof path === "string" ? path.split(".") : path)) return undefined
    const k = { min: 0, max: 1, sum: 2 }[kind]
    let st
    for (;;) {
      st = this.x.col_aggregate(h, this.writePath(path), k, skip, limit ?? -1)
      if (st !== ST_NEED) break
      this.pass(this.planType[h].idx)
    }
    if (st !== ST_OK) return undefined
    const has = this.core.u32[(this.core.scratchOut >>> 2) + 1]
    return has ? this.core.f64[(this.core.scratchOut >>> 3) + 2] : null
  }

  /** the image of a type's columns and orders (a copy) */
  image(type, generation = 0) {
    this.x.col_image(this.typeIdx(type), generation)
    const u32 = this.core.u32
    const o = this.core.scratchOut >>> 2
    return this.core.u8.slice(u32[o + 1], u32[o + 1] + u32[o + 2])
  }

  /** loads an image (e.g. made by the main thread) as the type's state; `ids` as for setType */
  loadImage(type, bytes, ids) {
    const idx = this.typeIdx(type)
    this.types.get(type).ids = ids
    const ptr = this.core.put(bytes)
    const st = this.x.col_image_load(idx, ptr, bytes.length)
    this.core.free(ptr, bytes.length)
    if (st !== 0) throw new Error("lg-columns: not a columns image")
  }

  bytesInUse() {
    return this.core.bytesInUse()
  }
  bytesCommitted() {
    return this.core.bytesCommitted()
  }
}
