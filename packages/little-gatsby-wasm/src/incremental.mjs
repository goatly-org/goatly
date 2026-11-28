// JS shim of crates/lg-incremental: the incremental build state (node digests, compact page rows,
// classify, worker record merge, unchanged-HTML decision, deleted paths, binary state image).
// Replaces the JSON query/html state of build/incremental.ts + build/state.ts +
// build/partitioned-state.ts and the per-page existsSync checks (see crates/lg-incremental/README.md).
//
// Pages are addressed by ordinal: the index in the `pages` array given to setPages. Results come
// back as Uint32Array copies of ordinals; no per-page strings are created.
import fs from "node:fs"
import path from "node:path"
import { Core } from "./abi.mjs"

const encoder = new TextEncoder()
const SCRATCH = 1 << 20

/** build/incremental.ts contextJson (not exported there; copied verbatim from incremental.ts:189-197) */
export function contextJson(context) {
  return JSON.stringify(context ?? {}, (_key, value) => {
    if (value instanceof Set) return { __set: [...value] }
    if (value instanceof Map) return { __map: [...value.entries()] }
    if (typeof value === "bigint") return `${value}n`
    return value
  })
}

/** writes batches into the fixed scratch-in region; `flush(len)` is called when it is full */
class ScratchBatch {
  constructor(core, flush) {
    this.core = core
    this.flush = flush
    this.base = core.scratchIn
    this.reset()
  }
  reset() {
    this.u8 = this.core.u8
    this.dv = this.core.dv
    this.off = this.base + 4
    this.count = 0
  }
  /** ensures `n` more bytes fit (flushes otherwise) */
  room(n) {
    if (this.off + n > this.base + SCRATCH) this.end()
    if (this.off + n > this.base + SCRATCH) throw new RangeError("batch item larger than scratch")
  }
  u8v(v) {
    this.u8[this.off++] = v
  }
  u16(v) {
    this.dv.setUint16(this.off, v, true)
    this.off += 2
  }
  u32(v) {
    this.dv.setUint32(this.off, v, true)
    this.off += 4
  }
  /** a 16-hex-char digest as u64 (hi = first 8 chars, like digest_u64 in Rust) */
  hex64(hex) {
    this.dv.setUint32(this.off, parseInt(hex.slice(8, 16), 16) >>> 0, true)
    this.dv.setUint32(this.off + 4, parseInt(hex.slice(0, 8), 16) >>> 0, true)
    this.off += 8
  }
  str32(s) {
    const { written } = encoder.encodeInto(s, this.u8.subarray(this.off + 4, this.base + SCRATCH))
    this.dv.setUint32(this.off, written, true)
    this.off += 4 + written
  }
  /** raw ascii/utf8 bytes with a u8 length */
  str8(s) {
    const { written } = encoder.encodeInto(s, this.u8.subarray(this.off + 1, this.base + SCRATCH))
    this.u8[this.off] = written
    this.off += 1 + written
  }
  item() {
    this.count++
  }
  /** flushes what is buffered (if anything) */
  end() {
    if (!this.count) return
    this.dv.setUint32(this.base, this.count, true)
    this.flush(this.off - this.base)
    this.reset()
  }
}

/**
 * Worker side: packs query records (pageOrd, result hash, node ids, connections) into a
 * transferable Uint8Array (RecordBatch) for WasmBuildState.addRecords. No WASM needed.
 */
export class RecordEncoder {
  constructor(capacity = 64 * 1024) {
    this.buf = new Uint8Array(capacity)
    this.dv = new DataView(this.buf.buffer)
    this.off = 4
    this.count = 0
  }
  grow(n) {
    if (this.off + n <= this.buf.length) return
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.off + n))
    next.set(this.buf.subarray(0, this.off))
    this.buf = next
    this.dv = new DataView(next.buffer)
  }
  str(s) {
    this.grow(4 + s.length * 3)
    const { written } = encoder.encodeInto(s, this.buf.subarray(this.off + 4))
    this.dv.setUint32(this.off, written, true)
    this.off += 4 + written
  }
  /** `resultHash`: today's 16-hex hashString of the result JSON */
  add(ord, resultHash, nodes, connections) {
    this.grow(20)
    this.dv.setUint32(this.off, ord, true)
    this.dv.setUint32(this.off + 4, parseInt(resultHash.slice(8, 16), 16) >>> 0, true)
    this.dv.setUint32(this.off + 8, parseInt(resultHash.slice(0, 8), 16) >>> 0, true)
    const nAt = this.off + 12
    this.off += 16
    let n = 0
    for (const id of nodes) {
      this.str(id)
      n++
    }
    this.dv.setUint32(nAt, n, true)
    this.grow(4)
    const cAt = this.off
    this.off += 4
    let c = 0
    for (const t of connections) {
      this.str(t)
      c++
    }
    this.dv.setUint32(cAt, c, true)
    this.count++
  }
  /** the batch (a copy sized to its content: transfer its buffer) */
  take() {
    this.dv.setUint32(0, this.count, true)
    const out = this.buf.slice(0, this.off)
    this.off = 4
    this.count = 0
    return out
  }
}

/** the output files of publicDir (index.html files and page-data.json), relative, for the manifest */
export function listOutputs(publicDir) {
  let entries
  try {
    entries = fs.readdirSync(publicDir, { recursive: true })
  } catch {
    return []
  }
  const out = []
  for (const e of entries) if (e.endsWith(".html") || e.endsWith("page-data.json")) out.push(e)
  return out
}

/** utils/paths.ts generateHtmlPath relative to publicDir (copied from paths.ts:47-53, dir "") */
function htmlFile(pagePath) {
  let outputFileName = pagePath.replace(/^(\/|\\)/, "")
  if (path.extname(outputFileName) !== ".html")
    outputFileName = path.join(outputFileName, "index.html")
  return path.join("", outputFileName)
}
/** utils/paths.ts generatePageDataPath relative to publicDir (copied from paths.ts:60-66, dir "") */
function pageDataFile(pagePath) {
  return path.join(
    "page-data",
    (pagePath === "/" ? "index" : pagePath).replace(/^\/|\/$/g, ""),
    "page-data.json",
  )
}

export const SENTINEL = ".lg-output-generation"
const ALL_REASONS = [undefined, "no cached query results", "the GraphQL schema changed"]

export class WasmBuildState {
  /** @param {{ module?: WebAssembly.Module }} [options] */
  constructor(options = {}) {
    this.core = new Core(options.module ?? "lg-incremental")
    this.x = this.core.x
    /** type name -> ordinal */
    this.types = new Map()
    this.loaded = false
  }

  bytes() {
    return { inUse: this.core.bytesInUse(), committed: this.core.bytesCommitted() }
  }

  // ---- previous state ---------------------------------------------------------------------------

  /** reads a file straight into an lg_alloc buffer (no JS Buffer): { ptr, len } or null */
  readInto(file) {
    let fd
    try {
      fd = fs.openSync(file, "r")
    } catch {
      return null
    }
    try {
      const len = fs.fstatSync(fd).size
      const ptr = this.x.lg_alloc(len)
      const u8 = this.core.u8
      let off = 0
      while (off < len) {
        const n = fs.readSync(fd, u8, ptr + off, len - off, off)
        if (n === 0) break
        off += n
      }
      return { ptr, len: off }
    } finally {
      fs.closeSync(fd)
    }
  }

  /** loads the single image file; false: none / damaged */
  loadFile(file) {
    const buf = this.readInto(file)
    if (!buf) return (this.loaded = false)
    const ok = this.x.inc_load(buf.ptr, buf.len) === 1
    this.core.free(buf.ptr, buf.len)
    return (this.loaded = ok)
  }

  /** loads `bytes` as the single image; false: none / damaged */
  loadImage(bytes) {
    const ptr = this.core.put(bytes)
    const ok = this.x.inc_load(ptr, bytes.length) === 1
    this.core.free(ptr, bytes.length)
    return (this.loaded = ok)
  }

  loadPartitioned(dir) {
    let head
    try {
      head = fs.readFileSync(path.join(dir, "head.bin"))
    } catch {
      return (this.loaded = false)
    }
    let ptr = this.core.put(head)
    const ok = this.x.inc_load_head(ptr, head.length)
    this.core.free(ptr, head.length)
    if (!ok) return (this.loaded = false)
    const so = this.core.scratchOut
    const u32 = this.core.u32
    const nn = u32[so >>> 2]
    const np = u32[(so >>> 2) + 1]
    const names = []
    for (let i = 0; i < nn + np; i++) names.push(this.core.str(so + 8 + i * 32, 32))
    for (let i = 0; i < names.length; i++) {
      const data = this.readInto(path.join(dir, `${i < nn ? "nodes" : "pages"}-${names[i]}.bin`))
      if (!data) return (this.loaded = false)
      const chunkOk = this.x.inc_load_chunk(i, data.ptr, data.len)
      this.core.free(data.ptr, data.len)
      if (!chunkOk) return (this.loaded = false)
    }
    return (this.loaded = this.x.inc_load_finish() === 1)
  }

  /** loads the state of `cacheDir` in `layout` ("single" | "partitioned") */
  load(cacheDir, layout = "single") {
    const dir = path.join(cacheDir, "lg-incremental")
    if (layout === "partitioned") return this.loadPartitioned(path.join(dir, "state"))
    return this.loadFile(path.join(dir, "state.bin"))
  }

  /** {schema, ssr, generation, outputGeneration} of the previous state, or null */
  previousMeta() {
    const len = this.x.inc_prev_meta()
    if (!len) return null
    const so = this.core.scratchOut
    const dv = this.core.dv
    const strs = []
    let off = so + 4
    for (let i = 0; i < dv.getUint32(so, true); i++) {
      const l = dv.getUint32(off, true)
      strs.push(this.core.str(off + 4, l))
      off += 4 + l
    }
    const [schema, ssr, generation, outputGeneration] = strs
    return { schema, ssr, generation, outputGeneration }
  }

  // ---- this build -------------------------------------------------------------------------------

  /** starts a build with the schema hash */
  begin(schemaHash) {
    const len = this.core.encodeStrings([schemaHash])
    this.x.inc_begin(len)
  }

  /** the ordinals of type names (interned in the state, kept in this.types) */
  typeOrdinal(name) {
    let t = this.types.get(name)
    if (t === undefined) {
      const len = this.core.encodeStrings([name])
      this.x.inc_intern_types(len)
      t = this.core.u32[this.core.scratchOut >>> 2]
      this.types.set(name, t)
    }
    return t
  }

  /**
   * applyNodeChanges: the node changes of this run (id -> [digest, type] | null). With `full`,
   * `changes` lists every node (computeNodeStates) and the ones not listed were deleted.
   * Returns { count, changed }.
   */
  applyNodeChanges(changes, { full = false } = {}) {
    this.x.inc_nodes_begin(full ? 1 : 0)
    const batch = new ScratchBatch(this.core, (len) =>
      this.x.inc_add_node_changes(this.core.scratchIn, len),
    )
    for (const [id, state] of changes) {
      if (state) {
        let type = this.types.get(state[1])
        if (type === undefined) {
          // (interning uses scratch-in and may grow the memory: the batch so far goes first)
          batch.end()
          type = this.typeOrdinal(state[1])
          batch.reset()
        }
        batch.room(4 + id.length * 3 + 12 + state[0].length * 3 + 4)
        batch.u8v(1)
        batch.str32(id)
        batch.u16(type)
        batch.str8(state[0])
      } else {
        batch.room(5 + id.length * 3)
        batch.u8v(0)
        batch.str32(id)
      }
      batch.item()
    }
    batch.end()
    const count = this.x.inc_nodes_end()
    return { count, changed: this.core.u32[(this.core.scratchOut >>> 2) + 1] }
  }

  /**
   * The pages of this build (state.pages values) with the component queries: ordinals are their
   * indexes. Hashes (query, html base) are computed in Rust from the context JSON.
   */
  setPages(pages, componentQueries) {
    const comps = new Map()
    const compStrings = []
    for (const page of pages)
      if (!comps.has(page.componentPath)) {
        comps.set(page.componentPath, comps.size)
        compStrings.push(
          page.componentPath,
          page.componentChunkName,
          componentQueries[page.componentPath] ?? "",
        )
      }
    const len = this.core.encodeStrings(compStrings)
    this.x.inc_set_components(len)
    let pathChars = 0
    for (const page of pages) pathChars += page.path.length
    this.x.inc_reserve_pages(pages.length, pathChars)
    const batch = new ScratchBatch(this.core, (n) => this.x.inc_set_pages(this.core.scratchIn, n))
    for (const page of pages) {
      const ctx = contextJson(page.context)
      const matchPath = page.matchPath ?? ""
      const need = 14 + (page.path.length + matchPath.length + ctx.length) * 3
      if (need > SCRATCH - 8) {
        // a page larger than the scratch region (e.g. data in its context): its own lg_alloc batch
        batch.end()
        const p = encoder.encode(page.path)
        const m = encoder.encode(matchPath)
        const c = encoder.encode(ctx)
        const bytes = new Uint8Array(4 + 2 + 12 + p.length + m.length + c.length)
        const dv = new DataView(bytes.buffer)
        let o = 0
        dv.setUint32(o, 1, true)
        dv.setUint16((o += 4), comps.get(page.componentPath), true)
        o += 2
        for (const part of [p, m, c]) {
          dv.setUint32(o, part.length, true)
          bytes.set(part, o + 4)
          o += 4 + part.length
        }
        const ptr = this.core.put(bytes)
        this.x.inc_set_pages(ptr, bytes.length)
        this.core.free(ptr, bytes.length)
        batch.reset()
        continue
      }
      batch.room(need)
      batch.u16(comps.get(page.componentPath))
      batch.str32(page.path)
      batch.str32(matchPath)
      batch.str32(ctx)
      batch.item()
    }
    batch.end()
    this.pages = pages
  }

  /**
   * classifyPages: which page queries run. `manifest` – how the outputs are checked:
   * - "dirs": readdir of the few parent directories of the page outputs (posts/, page-data/posts/,
   *   …): verifies that each page's output directory exists (one readdir per parent, not per page)
   * - "stat": existsSync of both output files per page (today's checks, results passed to Rust)
   * - "listing": one recursive readdir of publicDir (every output file; one readdir per page dir)
   * - "trust": the output flags of the previous state, no file system access
   * - "auto" (default): "dirs" when publicDir/.lg-output-generation matches the previous state's
   *   output generation (the output is what that build wrote), else "stat"
   * Returns { dirty: Uint32Array (ordinals), reason?, reasons, clean, manifest }.
   */
  classify(publicDir, { manifest = "auto", outputs } = {}) {
    let mode = manifest
    if (mode === "auto") {
      let token = ""
      try {
        token = fs.readFileSync(path.join(publicDir, SENTINEL), "utf8")
      } catch {}
      const prev = this.loaded ? this.previousMeta() : null
      mode = prev?.outputGeneration && prev.outputGeneration === token ? "dirs" : "stat"
    }
    let abiMode = 0
    if (mode !== "trust") {
      this.x.inc_manifest_clear()
      const batch = new ScratchBatch(this.core, (n) => this.x.inc_manifest_add(n))
      const add = (entry) => {
        batch.room(4 + entry.length * 3)
        batch.str32(entry)
        batch.item()
      }
      if (mode === "dirs") {
        // (the directory list is copied out first: the batch reuses the scratch region)
        this.x.inc_output_dirs()
        const so = this.core.scratchOut >>> 2
        const dirs = this.decodeStrings(this.core.u32[so])
        batch.reset()
        for (const d of dirs) {
          let entries
          try {
            entries = fs.readdirSync(d ? path.join(publicDir, d) : publicDir)
          } catch {
            continue
          }
          if (d) for (const e of entries) add(`${d}/${e}`)
          else for (const e of entries) add(e)
        }
        abiMode = 3
      } else if (mode === "stat") {
        for (const page of this.pages ?? []) {
          const html = htmlFile(page.path)
          const pageData = pageDataFile(page.path)
          if (fs.existsSync(path.join(publicDir, html))) add(html)
          if (fs.existsSync(path.join(publicDir, pageData))) add(pageData)
        }
        abiMode = 2
      } else {
        for (const entry of outputs ?? listOutputs(publicDir)) add(entry)
        abiMode = 2
      }
      batch.end()
    }
    const n = this.x.inc_classify(0, 0, abiMode)
    const so = this.core.scratchOut >>> 2
    const u32 = this.core.u32
    const out = Array.from(u32.subarray(so, so + 10))
    return {
      dirty: this.core.u32s(out[0], n),
      reason: ALL_REASONS[out[2]],
      reasons: {
        new: out[3],
        query: out[4],
        node: out[5],
        type: out[6],
        missing: out[7],
        weird: out[8],
      },
      clean: out[9],
      manifest: mode,
    }
  }

  /** packed strings ([u32 count]([u32 len][utf8])*) at ptr */
  decodeStrings(ptr) {
    const dv = this.core.dv
    const out = []
    let off = ptr + 4
    for (let i = dv.getUint32(ptr, true); i > 0; i--) {
      const l = dv.getUint32(off, true)
      out.push(this.core.str(off + 4, l))
      off += 4 + l
    }
    return out
  }

  /** merges a RecordBatch (RecordEncoder.take() of a worker) */
  addRecords(bytes) {
    if (bytes.length <= SCRATCH) {
      this.core.u8.set(bytes, this.core.scratchIn)
      return this.x.inc_add_records(this.core.scratchIn, bytes.length)
    }
    const ptr = this.core.put(bytes)
    const n = this.x.inc_add_records(ptr, bytes.length)
    this.core.free(ptr, bytes.length)
    return n
  }

  /** the pages to render (ordinals): not those with the same ssrHash, html digest and outputs */
  toRender(ssrHash) {
    const { written } = encoder.encodeInto(ssrHash, this.core.u8.subarray(this.core.scratchIn))
    const n = this.x.inc_unchanged_html(written)
    const so = this.core.scratchOut >>> 2
    const u32 = this.core.u32
    return { render: this.core.u32s(u32[so], n), skipped: u32[so + 2] }
  }

  /**
   * Paths of the previous state that are no page now: [{ path, html, pageData, weird }] (html /
   * pageData: the file is no current page's output and can be removed)
   */
  deletedPaths() {
    const n = this.x.inc_deleted_paths()
    if (!n) return []
    const so = this.core.scratchOut >>> 2
    let off = this.core.u32[so] + 4
    const dv = this.core.dv
    const u8 = this.core.u8
    const out = []
    let current
    for (let i = 0; i < n; i++) {
      const f = u8[off]
      const len = dv.getUint32(off + 1, true)
      const entry = {
        path: this.core.str(off + 5, len),
        html: !!(f & 1),
        pageData: !!(f & 2),
        weird: !!(f & 4),
      }
      if (entry.weird) {
        // Rust could not decide (Node path normalization): build/index.ts:784-802 with the real
        // path functions over the current pages (only for sites with weird paths)
        if (!current) {
          current = new Set()
          for (const page of this.pages ?? []) {
            current.add(htmlFile(page.path))
            current.add(pageDataFile(page.path))
          }
        }
        entry.html = !current.has(htmlFile(entry.path))
        entry.pageData = !current.has(pageDataFile(entry.path))
      }
      out.push(entry)
      off += 5 + len
    }
    return out
  }

  /**
   * Writes the state of this build to cacheDir/lg-incremental (single: state.bin; partitioned:
   * state/ with content-addressed chunks + head.bin written last). `pending`: the state written
   * before pages are rendered (dirty pages without results, no html digests, gone paths kept).
   * Returns { files, written, bytes }.
   */
  save(
    cacheDir,
    { layout = "single", pending = false, generation = "", outputGeneration = "" } = {},
  ) {
    const len = this.core.encodeStrings([generation, outputGeneration])
    const count = this.x.inc_serialize(layout === "partitioned" ? 1 : 0, pending ? 1 : 0, len)
    const so = this.core.scratchOut
    const u32 = this.core.u32
    const parts = []
    for (let i = 0; i < count; i++) {
      const at = (so + i * 48) >>> 2
      parts.push({
        kind: u32[at],
        ptr: u32[at + 1],
        len: u32[at + 2],
        reused: u32[at + 3] === 1,
        name: this.core.str(so + i * 48 + 16, 32),
      })
    }
    const dir = path.join(cacheDir, "lg-incremental")
    let written = 0
    let bytes = 0
    const u8 = this.core.u8
    const writeAtomic = (file, p) => {
      const tmp = `${file}.tmp-${process.pid}`
      fs.writeFileSync(tmp, u8.subarray(p.ptr, p.ptr + p.len))
      fs.renameSync(tmp, file)
      written++
      bytes += p.len
    }
    if (layout !== "partitioned") {
      fs.mkdirSync(dir, { recursive: true })
      writeAtomic(path.join(dir, "state.bin"), parts[0])
    } else {
      const stateDir = path.join(dir, "state")
      fs.mkdirSync(stateDir, { recursive: true })
      const existing = new Set(fs.readdirSync(stateDir))
      const listed = new Set(["head.bin"])
      for (const p of parts) {
        if (p.kind === 3) continue
        const name = `${p.kind === 1 ? "nodes" : "pages"}-${p.name}.bin`
        listed.add(name)
        if (!existing.has(name)) writeAtomic(path.join(stateDir, name), p)
      }
      writeAtomic(path.join(stateDir, "head.bin"), parts[parts.length - 1])
      if (!pending)
        for (const e of existing)
          if (!listed.has(e)) fs.rmSync(path.join(stateDir, e), { force: true })
    }
    this.x.inc_release_output()
    return { files: parts.length, written, bytes }
  }

  /** after the output was written: the sentinel that lets the next build trust the manifest */
  static writeSentinel(publicDir, outputGeneration) {
    fs.writeFileSync(path.join(publicDir, SENTINEL), outputGeneration)
  }

  /** the current rows (56 bytes each: q r html hm mask u64, depOff depLen u32, comp flags u16) */
  rows() {
    const n = this.x.inc_rows()
    const so = this.core.scratchOut >>> 2
    return {
      ptr: this.core.u32[so],
      count: n,
      view: new DataView(this.core.u8.buffer, this.core.u32[so], n * 56),
    }
  }

  /** byte breakdown {nodes, previous, current, buffers} */
  heap() {
    this.x.inc_heap()
    const so = this.core.scratchOut >>> 3
    const f = this.core.f64
    return { nodes: f[so], previous: f[so + 1], current: f[so + 2], buffers: f[so + 3] }
  }
}
