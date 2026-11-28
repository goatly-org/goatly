// A minimal log-structured node store on top of WasmNodeIndex, for the parity check and the
// microbenchmark (not a DataStore implementation): records are written exactly like
// LogFileDataStore writes them (datastore/logfile/record.ts writeRecord, same msgpackr codec setup,
// same flush order and write-buffer chunking), so a store fed the same nodes has byte-identical
// data files and the same record offsets. The index lives in the wasm instance; the files are:
//   data-<id>        records (record.ts layout)
//   index.lgim       the index image (zero-parse)
//   index.lglog      index log frames continuing the image's generation
//   index.meta.json  data file id + length, msgpackr shared structures, image generation
import fs from "node:fs"
import path from "node:path"
import { randomBytes } from "node:crypto"
import { isMainThread } from "node:worker_threads"
import { WasmNodeIndex } from "./node-index.mjs"

const lgDist = (rel) => new URL(`../../little-gatsby/dist/${rel}`, import.meta.url).href
const { createStoredNodeCodec, encodeReused, PendingBytes, sharedStructures } = await import(
  lgDist("node/datastore/codec.js")
)
const { writeRecord, encodedSize, dataStartAt } = await import(
  lgDist("node/datastore/logfile/record.js")
)

const FLUSH_EVERY = 1000
const parentOf = (node) => (typeof node.parent === "string" && node.parent) || null
const ownerOf = (node) => (typeof node.internal.owner === "string" ? node.internal.owner : "")
const digestOf = (node) =>
  typeof node.internal.contentDigest === "string" && node.internal.contentDigest
    ? node.internal.contentDigest
    : null
const newId = () => `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`

export class WasmLogStore {
  /** @param {{ dir: string, readonly?: boolean, module?: WebAssembly.Module, index?: boolean }} options
   *  index: false skips every index call (the bench's encode + write baseline) */
  constructor({ dir, readonly = !isMainThread, module, index = true }) {
    this.dir = path.resolve(dir)
    this.readonly = readonly
    this.useIndex = index
    this.idx = new WasmNodeIndex(module)
    this.structures = []
    this.codec = this.createCodec()
    this.pending = new Map()
    this.pendingBytes = new PendingBytes()
    this.writeBuffer = Buffer.allocUnsafe(1024 * 1024)
    this.readBuffer = Buffer.allocUnsafe(64 * 1024)
    this.dataId = undefined
    this.fd = undefined
    this.fileEnd = 0
    this.logBytes = 0
    this.imageBytes = 0
  }

  createCodec() {
    return createStoredNodeCodec({
      load: () => [...this.structures],
      save: (s) => {
        this.structures = sharedStructures(s)
        return !this.readonly
      },
    })
  }

  setNode(node) {
    const { id } = node
    const type = node.internal.type
    const data = this.pendingBytes.add(encodeReused(this.codec, node))
    const parent = parentOf(node)
    const digest = digestOf(node)
    let ticket = -1
    if (this.useIndex) {
      ticket = this.idx.put({
        id,
        type: this.idx.internType(type),
        owner: this.idx.internOwner(ownerOf(node)),
        parent,
        digest,
        counter: node.internal.counter,
        children: node.children,
        fields: node.fields === undefined ? undefined : JSON.stringify(node.fields),
      })
    }
    // (an existing key keeps its position, as in the TS store's pending Map)
    this.pending.set(id, { data, type, parent, digest, ticket })
    if (this.pending.size >= FLUSH_EVERY || this.pendingBytes.full) this.flush()
  }

  deleteNode(node) {
    this.pending.delete(node.id)
    if (this.useIndex) this.idx.deleteIds([node.id])
  }

  openForAppend() {
    if (this.fd !== undefined) return
    fs.mkdirSync(this.dir, { recursive: true })
    this.dataId = newId()
    this.fd = fs.openSync(path.join(this.dir, `data-${this.dataId}`), "w+")
    this.fileEnd = 0
  }

  appendWriteBuffer(used) {
    this.openForAppend()
    const start = this.fileEnd
    for (let done = 0; done < used;)
      done += fs.writeSync(this.fd, this.writeBuffer, done, used - done, start + done)
    this.fileEnd += used
    return start
  }

  /** writes the pending records (in pending order, a write buffer at a time), then their locations */
  flush() {
    if (!this.pending.size || this.readonly) return
    if (this.useIndex) this.idx.flushPuts()
    const n = this.pending.size
    const ords = new Uint32Array(n)
    const offs = new Float64Array(n)
    const lens = new Uint32Array(n)
    let k = 0
    let chunkStart = 0
    let used = 0
    const append = () => {
      if (!used) return
      const start = this.appendWriteBuffer(used)
      for (let i = chunkStart; i < k; i++) offs[i] += start
      chunkStart = k
      used = 0
    }
    for (const [id, { data, type, parent, digest, ticket }] of this.pending) {
      const size = encodedSize(id, parent, digest, data)
      if (used + size > this.writeBuffer.length) {
        append()
        if (size > this.writeBuffer.length) this.writeBuffer = Buffer.allocUnsafe(size)
      }
      const typeIndex = this.useIndex ? this.idx.typeIndexes.get(type) : 0
      ords[k] = this.useIndex ? this.idx.putOrds[ticket] : 0
      offs[k] = used
      lens[k] = writeRecord(this.writeBuffer, used, id, typeIndex, parent, digest, data)
      used += lens[k]
      k++
    }
    append()
    if (this.useIndex) {
      this.idx.setLocations(ords, offs, lens)
      this.idx.resetOrds()
    }
    this.pending.clear()
    this.pendingBytes.clear()
  }

  async ready() {
    this.flush()
  }

  /** the image when there is none yet or the log grew past a quarter of it, else a log frame */
  persist() {
    if (this.readonly) return
    this.flush()
    this.openForAppend()
    const image = path.join(this.dir, "index.lgim")
    const log = path.join(this.dir, "index.lglog")
    if (!this.imageBytes || this.logBytes > this.imageBytes / 4) {
      this.imageBytes = this.idx.persistImage(image)
      fs.rmSync(log, { force: true })
      this.logBytes = 0
    } else this.logBytes += this.idx.appendLogFrame(log)
    const meta = {
      dataId: this.dataId,
      length: this.fileEnd,
      structures: this.structures,
      generation: this.idx.generation(),
    }
    const tmp = path.join(this.dir, `index.meta.json.${process.pid}.tmp`)
    fs.writeFileSync(tmp, JSON.stringify(meta))
    fs.renameSync(tmp, path.join(this.dir, "index.meta.json"))
  }

  /** restores the last persist: image + log frames (the writer truncates a torn log tail) */
  load({ verify = true } = {}) {
    let meta
    try {
      meta = JSON.parse(fs.readFileSync(path.join(this.dir, "index.meta.json"), "utf8"))
    } catch {
      return false
    }
    if (!this.idx.loadImage(path.join(this.dir, "index.lgim"), verify)) return false
    if (this.idx.generation() !== meta.generation) return false
    this.imageBytes = fs.statSync(path.join(this.dir, "index.lgim")).size
    const { bytes } = this.idx.replayLog(path.join(this.dir, "index.lglog"), !this.readonly)
    this.logBytes = bytes
    this.structures = meta.structures
    this.codec = this.createCodec()
    this.dataId = meta.dataId
    this.fd = fs.openSync(path.join(this.dir, `data-${meta.dataId}`), this.readonly ? "r" : "r+")
    this.fileEnd = meta.length
    return true
  }

  /** the raw record bytes of a node (null: not a node or pending) */
  readRecord(id) {
    if (this.idx.locate(id) !== 1) return null
    const { off, len } = this.idx.loc
    if (len > this.readBuffer.length) this.readBuffer = Buffer.allocUnsafe(len)
    for (let done = 0; done < len;)
      done += fs.readSync(this.fd, this.readBuffer, done, len - done, off + done)
    return this.readBuffer.subarray(0, len)
  }

  getNode(id) {
    const rec = this.readRecord(id)
    if (!rec) return undefined
    const start = dataStartAt(rec, 0)
    return this.codec.unpack(rec, { start, end: start + rec.readUInt32LE(0) })
  }

  getNodeIdsByType(type) {
    return this.idx.getNodeIdsByType(type)
  }
  getNodeType(id) {
    return this.idx.getNodeType(id)
  }
  getNodeParent(id) {
    return this.idx.getNodeParent(id)
  }
  getNodeDigest(id) {
    return this.idx.getNodeDigest(id)
  }
  close() {
    if (!this.readonly) this.flush()
    if (this.fd !== undefined) fs.closeSync(this.fd)
    this.fd = undefined
  }
}
