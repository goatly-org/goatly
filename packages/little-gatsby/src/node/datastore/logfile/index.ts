import { randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { isMainThread } from "node:worker_threads"
import { Packr } from "msgpackr"
import type { Node } from "../../types"
import { createStoredNodeCodec, encodeReused, PendingBytes, sharedStructures } from "../codec"
import type { DataStore } from "../types"
import { NodeCache } from "./cache"
import {
  dataStart,
  digestStart,
  encodedSize,
  HEADER_BYTES,
  readHeader,
  recordSize,
  writeRecord,
  type Header,
} from "./record"

/**
 * The default node datastore: log-structured.
 *
 * Nodes are msgpack-encoded (msgpackr with shared record structures) and appended to a data file.
 * Reads are positional reads (`pread`) of single records, so the node data lives in the OS page
 * cache: shared by all threads and processes, not part of any process's memory, and dropped by the
 * kernel when memory is needed. Every thread keeps a compact index (id → position and type) and
 * the recently used nodes decoded. Query workers read the same file.
 */

export interface LogFileDataStoreOptions {
  /** directory of the data and index files (default: `<cacheDir>/data/logfile`) */
  dir?: string
  /** decoded nodes kept in memory per thread (default: 10,000; 2,000 in query workers) */
  cacheSize?: number
}

/** a msgpackr record structure (the keys of an object shape) */
type Structure = {}

/** format version of the files (another version is not restored) */
const FORMAT_VERSION = 3
const MAGIC = "LGLOG"
const LOG_MAGIC = "LGLOGD"
/** persist() rewrites the index snapshot when the index log holds this many entries … */
const LOG_MIN_ENTRIES = 10_000
/** … and this share of the nodes (otherwise it appends the changes to the log) */
const LOG_SHARE = 0.25
const FLUSH_EVERY = 1000
/** an address packs the record's file offset and the node's type index */
const TYPE_SLOTS = 65536
/** address of a node that has not been written yet */
const PENDING = -1
/** compact when superseded records take this many bytes and a quarter of the file */
const COMPACT_MIN_BYTES = 64 * 1024 * 1024
const COMPACT_SHARE = 0.25
/** first read of a record (most nodes fit: one read) */
const READ_AHEAD = 8192
/** scans read the file in windows of this size (records of a scan are mostly in file order) */
const SCAN_WINDOW = 256 * 1024

/** the index file: what every thread needs */
interface IndexMain {
  version: number
  /** index log frames belong to the snapshot with this id */
  snapshotId: string
  dataId: string
  /** bytes of the data file that belong to this index */
  length: number
  /** bytes of live records (the rest is garbage) */
  liveBytes: number
  types: string[]
  structures: Structure[]
  maxCounter: number
  /** node ids, their addresses and parent ids, in insertion order */
  ids: string[]
  addresses: Float64Array
  parents: Array<string | null>
}
/** the index file: what only the writing thread needs (aligned with `ids`) */
interface IndexWriter {
  digests: Array<string | null>
  /** the nodes' owners as positions in `ownerNames` (-1: not known; missing in older indexes) */
  owners?: Int32Array
  ownerNames?: string[]
}
/** an index log entry: delete, update in place, or (re)append at the end of the insertion order */
const enum Op {
  Delete = 0,
  Update = 1,
  Append = 2,
}
type LogEntry = [
  op: Op,
  id: string,
  address: number,
  parent: string | null,
  digest: string | null,
  /** (not known: null; missing in entries of older logs) */
  owner?: string | null,
]
/** a frame of the index log: the changes of one persist() (and the state after it) */
interface LogFrame {
  length: number
  liveBytes: number
  maxCounter: number
  types: string[]
  structures: Structure[]
  entries: LogEntry[]
}

const parentOf = (node: Node) => (typeof node.parent === "string" && node.parent) || null
const ownerOf = (node: Node) => (typeof node.internal.owner === "string" ? node.internal.owner : "")
const digestOf = (node: Node) =>
  typeof node.internal.contentDigest === "string" && node.internal.contentDigest
    ? node.internal.contentDigest
    : null
const indexCodec = () => new Packr({ useRecords: false, moreTypes: true })
// (decoded index sections and log frames are checked: a corrupt one restores nothing)
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null
const isSize = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0
const hasState = (v: Record<string, unknown>) =>
  isSize(v.length) &&
  typeof v.liveBytes === "number" &&
  typeof v.maxCounter === "number" &&
  Array.isArray(v.types) &&
  Array.isArray(v.structures)
const isIndexMain = (v: unknown): v is IndexMain =>
  isObject(v) &&
  hasState(v) &&
  typeof v.snapshotId === "string" &&
  typeof v.dataId === "string" &&
  Array.isArray(v.ids) &&
  v.addresses instanceof Float64Array &&
  v.addresses.length === v.ids.length &&
  Array.isArray(v.parents)
const isLogFrame = (v: unknown): v is LogFrame =>
  isObject(v) &&
  hasState(v) &&
  Array.isArray(v.entries) &&
  v.entries.every((e) => Array.isArray(e) && typeof e[1] === "string" && typeof e[2] === "number")
/**
 * A write that is not in the data file yet: the node as it was encoded when it was set (changing
 * the object passed to `setNode()` afterwards does not change it, as in every datastore).
 */
interface PendingWrite {
  /**
   * the encoded node (a view of the store's `PendingBytes`, valid until the batch is written);
   * undefined: `work` changed since it was encoded (encoded on the next read or flush)
   */
  data: Buffer | undefined
  type: string
  parent: string | null
  digest: string | null
  /** decoded on the first read: later reads get the same object, like reads from the cache */
  node?: Node
  /** the store's working copy (`getNodeForUpdate()`), changed in place by actions */
  work?: Node
}
/** see `LogFileDataStore.inspect()` */
export interface LogFileRecordInfo {
  /** offset of the node's latest record in the data file; null: not written yet (pending) */
  offset: number | null
  /** index into `types` of the record (or of the pending write) */
  typeIndex: number | null
  /** record size in bytes, header included; null: not written */
  size: number | null
  header: Header | null
  /** a newer version of the node waits in memory (not in the data file yet) */
  pending: boolean
}
/** see `LogFileDataStore.inspect()` */
export interface LogFileInspection {
  dir: string
  readonly: boolean
  /** the on-disk format version this store reads (an index of another version is not restored) */
  formatVersion: number
  /**
   * changes whenever the store's data or files change (writes, flushes, persist, load, compaction,
   * new record structures); not when reads fill or use the node cache
   */
  version: number
  /** the data file (`data-<dataId>`) and the persisted index snapshot */
  dataId: string | null
  snapshotId: string | null
  /**
   * bytes written to the data file (including records the persisted index does not cover yet);
   * read-only: the persisted length (the data file can be longer)
   */
  fileEnd: number
  /** bytes of superseded and deleted records in the data file */
  garbage: number
  /** writes buffered in memory, not in the data file yet */
  pendingWrites: number
  /** ids set or deleted since the last persist() */
  changed: number
  /** changed since the last persist() or load() */
  dirty: boolean
  /** entries in the index log after the last snapshot */
  logEntries: number
  /** msgpackr shared record structures */
  structures: number
  /** the type table: `typeIndex` of records and addresses indexes it */
  types: string[]
  /** the node cache when inspect() was called (reads change `size` without changing `version`) */
  cache: { size: number; max: number }
  /** all node ids in insertion order (a live iterator: consume it before the store changes) */
  ids(): IterableIterator<string>
  record(id: string): LogFileRecordInfo | undefined
  /**
   * The node's latest value, read without changing the store: no encode, no cache fill, nothing
   * kept. Can be the store's own objects: a cached or pending node, or the working copy of
   * `getNodeForUpdate()` (what the next flush encodes): read only, do not modify.
   */
  value(id: string): Node | undefined
}
/** the file starts with these bytes */
function logHeaderIs(file: string, header: Buffer) {
  let fd: number
  try {
    fd = fs.openSync(file, "r")
  } catch {
    return false
  }
  try {
    const head = Buffer.alloc(header.length)
    return fs.readSync(fd, head, 0, head.length, 0) === head.length && head.equals(header)
  } finally {
    fs.closeSync(fd)
  }
}
const u32 = (n: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(n)
  return b
}
const offsetOf = (address: number) => Math.floor(address / TYPE_SLOTS)

export class LogFileDataStore implements DataStore {
  readonly name = "logfile"
  /** query workers read the data file instead of loading a copy of all nodes */
  readonly sharedAcrossThreads = true
  /** nodes are decoded on demand: object identity is not stable, mutated nodes have to be set again */
  readonly lazy = true

  private readonly dir: string
  private readonly readonly: boolean
  /** the writer and main-thread readers keep the index digests; query workers read the record's */
  private readonly withDigests: boolean
  private readonly cache: NodeCache<Node>
  /** id → address (record offset × TYPE_SLOTS + type index; PENDING: not written), insertion order */
  private readonly addresses = new Map<string, number>()
  /** type → ids in insertion order */
  private readonly byType = new Map<string, Set<string>>()
  private types: string[] = []
  private readonly typeIndexes = new Map<string, number>()
  /** parent ids (schema building asks for every node's parent, stale nodes are found by them) */
  private readonly parents = new Map<string, string>()
  /** writer only (warm builds compare digests) */
  private readonly digests = new Map<string, string>()
  /** writer only: `internal.owner` by id, "" for none (stale node checks) */
  private readonly owners = new Map<string, string>()
  /** one string per owner (a few plugins own all nodes; strings of decoded nodes may be slices) */
  private readonly ownerNames = new Map<string, string>()
  /**
   * The index was written without owners (by an earlier version): owners are learned from decoded
   * nodes, and the next persist() writes a snapshot with them
   */
  private ownersIncomplete = false
  /** node writes not encoded yet (the file has the previous version, if any) */
  private readonly pending = new Map<string, PendingWrite>()
  /** the encoded nodes of the pending writes (cleared with them) */
  private readonly pendingBytes = new PendingBytes()
  private structures: Structure[] = []
  private codec: Packr
  private maxCounter = 0
  /** bytes of superseded and deleted records */
  private garbage = 0
  /** the data file: id, descriptor, bytes written, bytes the persisted index covers */
  private dataId: string | undefined
  private fd: number | undefined
  private fileEnd = 0
  /** changed since the last persist() / load() */
  private dirty = true
  /** the index snapshot the index log continues, and the entries the log holds */
  private snapshotId: string | undefined
  private logEntries = 0
  /** writer: ids set or deleted since the last persist(); ids (re)appended, in insertion order */
  private changed = new Set<string>()
  private appended = new Set<string>()
  /** counts changes of the store's state (see inspect()) */
  private version = 0
  private readBuffer = Buffer.allocUnsafe(64 * 1024)
  /** bytes of the data file around the last record a scan read: [windowStart, windowEnd) */
  private window = Buffer.allocUnsafe(SCAN_WINDOW)
  private windowStart = 0
  private windowEnd = 0
  private writeBuffer = Buffer.allocUnsafe(1024 * 1024)

  constructor(options: LogFileDataStoreOptions & { cacheDir?: string; readonly?: boolean } = {}) {
    this.dir = path.resolve(
      options.dir ?? path.join(options.cacheDir ?? ".cache", "data", "logfile"),
    )
    // (query workers are always read-only; the main thread when asked: inspection tools)
    this.readonly = options.readonly === true || !isMainThread
    this.withDigests = isMainThread
    // (query workers read most nodes once per page: a small cache is enough there)
    this.cache = new NodeCache(Math.max(1, options.cacheSize ?? (isMainThread ? 10_000 : 2_000)))
    this.codec = this.createCodec([])
  }

  private createCodec(structures: Structure[]) {
    // (only shared structures are kept: lists saved with a node's own record definitions after them
    // are cut at the shared ones)
    this.structures = sharedStructures(structures)
    return createStoredNodeCodec({
      // (a copy: msgpackr marks the array it merges)
      load: () => [...this.structures],
      save: (s) => {
        this.structures = sharedStructures(s)
        // (also when a read encodes a working copy)
        this.version++
        return !this.readonly
      },
    })
  }

  private dataFile(id: string) {
    return path.join(this.dir, `data-${id}`)
  }

  // ---- records -----------------------------------------------------------------------------------

  /** throws unless `length` bytes at `position` are persisted bytes (a corrupt index or record) */
  private inBounds(position: number, length: number) {
    if (!(position >= 0 && length > 0 && position + length <= this.fileEnd))
      throw new Error(
        `The logfile datastore could not read ${this.dataFile(this.dataId!)}: a record at ${position} is past the persisted length`,
      )
  }

  /** reads `length` bytes at `position` into the read buffer (from its start) */
  private readAt(position: number, length: number): Buffer {
    this.inBounds(position, length)
    if (length > this.readBuffer.length)
      this.readBuffer = Buffer.allocUnsafe(Math.max(length, this.readBuffer.length * 2))
    const buffer = this.readBuffer
    for (let done = 0; done < length;) {
      const n = fs.readSync(this.fd!, buffer, done, length - done, position + done)
      if (n <= 0)
        throw new Error(`The logfile datastore could not read ${this.dataFile(this.dataId!)}`)
      done += n
    }
    return buffer
  }

  /** reads a whole record into the read buffer */
  private readRecord(address: number): Header {
    const offset = offsetOf(address)
    const first = Math.min(READ_AHEAD, this.fileEnd - offset)
    const header = readHeader(this.readAt(offset, Math.max(first, HEADER_BYTES)))
    const size = recordSize(header)
    if (size > first) this.readAt(offset, size)
    return header
  }

  /** reads a record's header and strings (not its data) */
  private readHead(address: number): Header {
    const offset = offsetOf(address)
    const header = readHeader(this.readAt(offset, HEADER_BYTES))
    this.readAt(offset, dataStart(header))
    return header
  }

  private decode(address: number): Node {
    // (header fields read in place: no header object per read)
    const offset = offsetOf(address)
    const first = Math.max(Math.min(READ_AHEAD, this.fileEnd - offset), HEADER_BYTES)
    let buffer = this.readAt(offset, first)
    const start =
      HEADER_BYTES + buffer.readUInt32LE(8) + buffer.readUInt32LE(12) + buffer.readUInt32LE(16)
    const end = start + buffer.readUInt32LE(0)
    if (end > first) buffer = this.readAt(offset, end)
    return this.codec.unpack(buffer, { start, end }) as Node
  }

  /** decodes a record for a scan: from the scan window, which is read ahead in large chunks */
  private decodeInWindow(address: number): Node {
    const offset = offsetOf(address)
    if (offset < this.windowStart || offset + HEADER_BYTES > this.windowEnd) this.fillWindow(offset)
    let at = offset - this.windowStart
    const window = this.window
    const head =
      HEADER_BYTES +
      window.readUInt32LE(at + 8) +
      window.readUInt32LE(at + 12) +
      window.readUInt32LE(at + 16)
    const size = head + window.readUInt32LE(at)
    if (offset + size > this.windowEnd) {
      this.fillWindow(offset, size)
      at = 0
    }
    return this.codec.unpack(this.window, { start: at + head, end: at + size }) as Node
  }

  private fillWindow(offset: number, size = 0) {
    this.inBounds(offset, Math.max(size, HEADER_BYTES))
    const length = Math.min(Math.max(SCAN_WINDOW, size), this.fileEnd - offset)
    if (length > this.window.length) this.window = Buffer.allocUnsafe(length)
    for (let done = 0; done < length;) {
      const n = fs.readSync(this.fd!, this.window, done, length - done, offset + done)
      if (n <= 0)
        throw new Error(`The logfile datastore could not read ${this.dataFile(this.dataId!)}`)
      done += n
    }
    this.windowStart = offset
    this.windowEnd = offset + length
  }

  /** the file changed under the window (another file, or bytes replaced) */
  private dropWindow() {
    this.windowStart = 0
    this.windowEnd = 0
  }

  private sizeAt(address: number): number {
    return recordSize(readHeader(this.readAt(offsetOf(address), HEADER_BYTES)))
  }

  private typeIndex(type: string): number {
    let index = this.typeIndexes.get(type)
    if (index === undefined) {
      index = this.types.length
      if (index >= TYPE_SLOTS)
        throw new Error(`The logfile datastore holds at most ${TYPE_SLOTS} node types`)
      this.types.push(type)
      this.typeIndexes.set(type, index)
    }
    return index
  }

  private idsOf(type: string): Set<string> {
    let ids = this.byType.get(type)
    if (!ids) {
      ids = new Set()
      this.byType.set(type, ids)
    }
    return ids
  }

  /** creates a new data file when there is none to append to */
  private openForAppend() {
    if (this.fd !== undefined) return
    fs.mkdirSync(this.dir, { recursive: true })
    this.dataId = `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`
    this.fd = fs.openSync(this.dataFile(this.dataId), "w+")
    this.fileEnd = 0
  }

  /** encodes buffered writes and appends them to the data file (one write) */
  private flush() {
    if (!this.pending.size || this.readonly) return
    this.version++
    this.openForAppend()
    const written: Array<[id: string, at: number, typeIndex: number]> = []
    let used = 0
    for (const [id, { data: encoded, work, type, parent, digest }] of this.pending) {
      // (a working copy changed since it was encoded: into msgpackr's buffer, copied right below)
      const data = encoded ?? this.encodeWork(id, work!, false)
      const size = encodedSize(id, parent, digest, data)
      if (used + size > this.writeBuffer.length) {
        const grown = Buffer.allocUnsafe(Math.max(used + size, this.writeBuffer.length * 2))
        this.writeBuffer.copy(grown, 0, 0, used)
        this.writeBuffer = grown
      }
      const typeIndex = this.typeIndex(type)
      written.push([id, used, typeIndex])
      used += writeRecord(this.writeBuffer, used, id, typeIndex, parent, digest, data)
    }
    for (let done = 0; done < used;)
      done += fs.writeSync(this.fd!, this.writeBuffer, done, used - done, this.fileEnd + done)
    for (const [id, at, typeIndex] of written) {
      const previous = this.addresses.get(id)
      if (previous !== undefined && previous !== PENDING) this.garbage += this.sizeAt(previous)
      // (an existing key keeps its position: insertion order is not changed by updates)
      this.addresses.set(id, (this.fileEnd + at) * TYPE_SLOTS + typeIndex)
      // later reads get what was written, like a query worker would (mutating a node without
      // setting it again does not change the stored node)
      this.cache.delete(id)
    }
    this.fileEnd += used
    this.pending.clear()
    this.pendingBytes.clear()
    if (this.writeBuffer.length > 16 * 1024 * 1024)
      this.writeBuffer = Buffer.allocUnsafe(1024 * 1024)
  }

  /** copies the live records into a new data file, in insertion order */
  private compact() {
    this.version++
    const oldFd = this.fd!
    const oldEnd = this.fileEnd
    this.fd = undefined
    this.openForAppend()
    const out = this.fd!
    let used = 0
    let written = 0
    const chunk = () => {
      for (let done = 0; done < used;)
        done += fs.writeSync(out, this.writeBuffer, done, used - done, written + done)
      written += used
      used = 0
    }
    // (reads come from the old file)
    this.fd = oldFd
    this.fileEnd = oldEnd
    for (const [id, address] of this.addresses) {
      if (address === PENDING) continue
      const header = this.readRecord(address)
      const size = recordSize(header)
      if (used + size > this.writeBuffer.length) {
        chunk()
        if (size > this.writeBuffer.length) this.writeBuffer = Buffer.allocUnsafe(size)
      }
      this.readBuffer.copy(this.writeBuffer, used, 0, size)
      this.addresses.set(id, (written + used) * TYPE_SLOTS + (address % TYPE_SLOTS))
      used += size
    }
    chunk()
    fs.closeSync(oldFd)
    this.fd = out
    this.dropWindow()
    this.fileEnd = written
    this.garbage = 0
  }

  private pendingNode(pending: PendingWrite): Node {
    if (pending.node) return pending.node
    // (a changed working copy: encoded now, the flush writes these bytes unless it changes again)
    pending.data ??= this.encodeWork("", pending.work!, true)
    return (pending.node = this.codec.unpack(pending.data) as Node)
  }

  /** encodes a working copy (`keep`: into the pending bytes, else into msgpackr's reused buffer) */
  private encodeWork(id: string, work: Node, keep: boolean): Buffer {
    try {
      const bytes = encodeReused(this.codec, work)
      return keep ? this.pendingBytes.add(bytes) : bytes
    } catch (e) {
      throw new Error(
        `The logfile datastore could not serialize node "${id || work.id}" (${work.internal.type}): ${(e as Error).message}`,
        { cause: e },
      )
    }
  }

  getNodeForUpdate(id: string): Node | undefined {
    if (this.readonly || id == null) return undefined
    let pending = this.pending.get(id)
    if (!pending?.work) {
      let work: Node
      if (pending) work = this.codec.unpack(pending.data!) as Node
      else {
        const address = this.addresses.get(id)
        if (address === undefined || address === PENDING) return undefined
        // (decoded again: the cached object is the readers')
        work = this.decode(address)
        pending = {
          data: undefined,
          type: this.types[address % TYPE_SLOTS]!,
          parent: this.parents.get(id) ?? null,
          digest: this.digests.get(id) ?? null,
        }
        this.pending.set(id, pending)
      }
      pending.work = work
    }
    // (changed in place from now on: the encoded bytes and the decoded copy are stale)
    pending.data = undefined
    pending.node = undefined
    this.changed.add(id)
    this.dirty = true
    this.version++
    return pending.work
  }

  peekNode(id: string): Node | undefined {
    const pending = this.pending.get(id)
    return pending ? pending.node : this.cache.peek(id)
  }

  // ---- DataStore ---------------------------------------------------------------------------------

  getNode(id: string): Node | undefined {
    if (id == null) return undefined
    const pending = this.pending.get(id)
    if (pending) return this.pendingNode(pending)
    const cached = this.cache.get(id)
    if (cached) return cached
    const address = this.addresses.get(id)
    if (address === undefined || address === PENDING) return undefined
    const node = this.decode(address)
    this.cache.set(id, node)
    if (this.ownersIncomplete && !this.owners.has(id)) this.setOwner(id, ownerOf(node))
    return node
  }

  /** batched lookup (keeps the order of `ids`, undefined for missing nodes) */
  getNodesByIds(
    ids: readonly string[],
    options: { cache?: boolean } = {},
  ): Array<Node | undefined> {
    if (options.cache !== false) return ids.map((id) => this.getNode(id))
    // without filling the cache (e.g. a lazy node list a plugin keeps)
    return ids.map((id) => {
      const pending = this.pending.get(id)
      if (pending) return this.pendingNode(pending)
      const cached = this.cache.peek(id)
      if (cached) return cached
      const address = this.addresses.get(id)
      return address === undefined || address === PENDING ? undefined : this.decode(address)
    })
  }

  getTypes(): string[] {
    return [...this.byType].filter(([, ids]) => ids.size > 0).map(([type]) => type)
  }

  countNodes(typeName?: string): number {
    if (!typeName) return this.addresses.size
    return this.byType.get(typeName)?.size ?? 0
  }

  /** type of a node without reading it */
  getNodeType(id: string): string | undefined {
    const pending = this.pending.get(id)
    if (pending) return pending.type
    const address = this.addresses.get(id)
    if (address === undefined || address === PENDING) return undefined
    return this.types[address % TYPE_SLOTS]
  }

  /** parent id of a node without decoding it */
  getNodeParent(id: string): string | null | undefined {
    const pending = this.pending.get(id)
    if (pending) return pending.parent
    const address = this.addresses.get(id)
    if (address === undefined || address === PENDING) return undefined
    return this.parents.get(id) ?? null
  }

  /** `internal.contentDigest` of a node without decoding it */
  getNodeDigest(id: string): string | undefined {
    const pending = this.pending.get(id)
    if (pending) return pending.digest ?? undefined
    const address = this.addresses.get(id)
    if (address === undefined || address === PENDING) return undefined
    if (this.withDigests) return this.digests.get(id)
    const header = this.readHead(address)
    if (!header.digestLength) return undefined
    const start = digestStart(header)
    return this.readBuffer.toString("utf8", start, start + header.digestLength)
  }

  /** highest `internal.counter` of all nodes, without reading nodes */
  getMaxNodeCounter(): number {
    return this.maxCounter
  }

  /** node ids of a type in insertion order, without reading nodes */
  getNodeIdsByType(typeName: string): string[] {
    return [...(this.byType.get(typeName) ?? [])]
  }

  /**
   * Nodes (all or of one type) in insertion order. Cached nodes are returned as they are; scanned
   * nodes are not put into the cache, so one scan over 200k nodes does not evict the recently used
   * ones.
   */
  private *scan(typeName?: string): Generator<Node> {
    this.flush()
    const ids = typeName === undefined ? this.addresses.keys() : this.byType.get(typeName)
    if (!ids) return
    for (const id of ids) {
      // (resolved at every step: nodes may change while a scan waits, e.g. for async resolvers)
      const pending = this.pending.get(id)
      if (pending) {
        yield this.pendingNode(pending)
        continue
      }
      const address = this.addresses.get(id)
      if (address === undefined || address === PENDING) continue
      yield this.cache.peek(id) ?? this.decodeInWindow(address)
    }
  }

  getNodes(): Node[] {
    return [...this.scan()]
  }
  getNodesByType(typeName: string): Node[] {
    return [...this.scan(typeName)]
  }
  iterateNodes(): Iterable<Node> {
    return this.scan()
  }
  iterateNodesByType(typeName: string): Iterable<Node> {
    return this.scan(typeName)
  }

  setNode(node: Node, oldNode?: Node): void {
    if (this.readonly)
      throw new Error(
        "The logfile datastore is read-only (a query worker, or opened with readonly: true)",
      )
    const { id } = node
    const type = node.internal.type
    const current = this.pending.get(id)
    if (current?.work === node && current.type === type && (!oldNode || oldNode.id === id)) {
      // the store's working copy, changed in place: encoded when the writes are stored
      current.data = undefined
      current.node = undefined
      current.parent = parentOf(node)
      current.digest = digestOf(node)
      if (!current.parent) this.parents.delete(id)
      else if (this.parents.get(id) !== current.parent) this.parents.set(id, current.parent)
      if (!current.digest) this.digests.delete(id)
      else if (this.digests.get(id) !== current.digest) this.digests.set(id, current.digest)
      this.setOwner(id, ownerOf(node))
      const counter = node.internal.counter
      if (typeof counter === "number" && counter > this.maxCounter) this.maxCounter = counter
      this.changed.add(id)
      this.dirty = true
      this.version++
      return
    }
    // (encoded first: a node the codec can't encode changes nothing; copied right away: the
    // output buffer is msgpackr's, shared by all its codecs)
    let data: Buffer
    try {
      data = this.pendingBytes.add(encodeReused(this.codec, node))
    } catch (e) {
      throw new Error(
        `The logfile datastore could not serialize node "${id}" (${type}): ${(e as Error).message}`,
        { cause: e },
      )
    }
    if (oldNode && oldNode.id !== node.id) this.deleteNode(oldNode)
    const previousType = this.getNodeType(id)
    // a new type: written as a new node (the end of the insertion order, like after a delete)
    if (previousType !== undefined && previousType !== type) this.deleteNode(node)
    if (!this.addresses.has(id)) {
      this.addresses.set(id, PENDING)
      // (mirrors the order in which ids are appended to `addresses`)
      this.appended.add(id)
    }
    this.changed.add(id)
    this.idsOf(type).add(id)
    // (a string only when it changed: strings of a decoded node can be slices that keep a larger
    // string alive)
    const parent = parentOf(node)
    if (!parent) this.parents.delete(id)
    else if (this.parents.get(id) !== parent) this.parents.set(id, parent)
    const digest = digestOf(node)
    if (!digest) this.digests.delete(id)
    else if (this.digests.get(id) !== digest) this.digests.set(id, digest)
    this.setOwner(id, ownerOf(node))
    const counter = node.internal.counter
    if (typeof counter === "number" && counter > this.maxCounter) this.maxCounter = counter
    this.pending.set(id, { data, type, parent, digest })
    this.dirty = true
    this.version++
    if (this.pending.size >= FLUSH_EVERY || this.pendingBytes.full) this.flush()
  }

  deleteNode(node: Node): void {
    if (this.readonly)
      throw new Error(
        "The logfile datastore is read-only (a query worker, or opened with readonly: true)",
      )
    const { id } = node
    const address = this.addresses.get(id)
    if (address === undefined) return
    const type = this.getNodeType(id)
    if (type !== undefined) this.byType.get(type)?.delete(id)
    if (address !== PENDING) this.garbage += this.sizeAt(address)
    this.addresses.delete(id)
    this.appended.delete(id)
    this.changed.add(id)
    this.pending.delete(id)
    this.parents.delete(id)
    this.digests.delete(id)
    this.owners.delete(id)
    this.cache.delete(id)
    this.dirty = true
    this.version++
  }

  private setOwner(id: string, owner: string | null | undefined) {
    if (owner == null) {
      this.owners.delete(id)
      return
    }
    let name = this.ownerNames.get(owner)
    if (name === undefined) {
      // (a copy: not a slice of a larger string)
      name = (" " + owner).slice(1)
      this.ownerNames.set(name, name)
    }
    if (this.owners.get(id) !== name) this.owners.set(id, name)
  }

  /** `internal.owner` without decoding the node (writer only: undefined in query workers) */
  getNodeOwner(id: string): string | undefined {
    if (this.readonly || !this.addresses.has(id)) return undefined
    return this.owners.get(id)
  }

  async ready(): Promise<void> {
    this.flush()
  }

  /** drops decoded nodes kept for reuse (memory pressure in query workers) */
  trimCache(): void {
    this.cache.clear()
  }

  clear(): void {
    this.pending.clear()
    this.pendingBytes.clear()
    this.cache.clear()
    this.addresses.clear()
    this.byType.clear()
    this.digests.clear()
    this.owners.clear()
    this.ownerNames.clear()
    this.ownersIncomplete = false
    this.parents.clear()
    this.types = []
    this.typeIndexes.clear()
    this.codec = this.createCodec([])
    this.garbage = 0
    this.maxCounter = 0
    this.closeFile()
    this.dataId = undefined
    this.snapshotId = undefined
    this.logEntries = 0
    this.changed.clear()
    this.appended.clear()
    this.dirty = true
    this.version++
  }

  private closeFile() {
    if (this.fd !== undefined) fs.closeSync(this.fd)
    this.fd = undefined
    this.fileEnd = 0
    this.dropWindow()
  }

  /** restores the nodes of the last persist(). Returns true when nodes were restored. */
  async load(): Promise<boolean> {
    this.clear()
    const index = this.readIndex()
    if (!index) return false
    const { main, writer } = index
    const { frames, end } = this.readLog(main.snapshotId)
    // (bytes of a frame that was not completely written: later frames are appended after the last
    // complete one)
    if (!this.readonly && end !== undefined) {
      const logFile = path.join(this.dir, "index-log")
      if (fs.statSync(logFile).size > end) fs.truncateSync(logFile, end)
    }
    const last = frames.at(-1)
    const length = last ? last.length : main.length
    let fd: number
    try {
      fd = fs.openSync(this.dataFile(main.dataId), this.readonly ? "r" : "r+")
    } catch {
      return false
    }
    if (fs.fstatSync(fd).size < length) {
      fs.closeSync(fd)
      return false
    }
    // (bytes of a run that wrote and did not persist)
    if (!this.readonly) fs.ftruncateSync(fd, length)
    this.fd = fd
    this.dataId = main.dataId
    this.snapshotId = main.snapshotId
    this.fileEnd = length
    const meta = last ?? main
    this.types = meta.types.slice()
    this.types.forEach((type, i) => this.typeIndexes.set(type, i))
    this.codec = this.createCodec(meta.structures.slice())
    this.maxCounter = meta.maxCounter
    this.garbage = length - meta.liveBytes
    const { ids, addresses, parents } = main
    this.ownersIncomplete = !this.readonly && !!writer && !writer.owners
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!
      const address = addresses[i]!
      this.addresses.set(id, address)
      this.idsOf(this.types[address % TYPE_SLOTS]!).add(id)
      const parent = parents[i]
      if (parent) this.parents.set(id, parent)
      const digest = writer?.digests[i]
      if (digest) this.digests.set(id, digest)
      const owner = writer?.owners?.[i]
      if (owner !== undefined && owner >= 0) this.setOwner(id, writer!.ownerNames?.[owner])
    }
    for (const frame of frames) for (const entry of frame.entries) this.replay(entry)
    this.logEntries = frames.reduce((n, f) => n + f.entries.length, 0)
    // (an index without owners is written again once, with them)
    this.dirty = this.readonly || this.ownersIncomplete
    this.version++
    return this.addresses.size > 0
  }

  /** applies an index log entry (load) */
  private replay([op, id, address, parent, digest, owner]: LogEntry) {
    const current = this.addresses.get(id)
    const typeIndex = address % TYPE_SLOTS
    const moved =
      op === Op.Append ||
      (op === Op.Update && (current === undefined || current % TYPE_SLOTS !== typeIndex))
    if (op === Op.Delete || moved) {
      if (current !== undefined) {
        this.byType.get(this.types[current % TYPE_SLOTS]!)?.delete(id)
        this.addresses.delete(id)
      }
      this.parents.delete(id)
      this.digests.delete(id)
      this.owners.delete(id)
      if (op === Op.Delete) return
    }
    this.addresses.set(id, address)
    this.idsOf(this.types[typeIndex]!).add(id)
    if (parent) this.parents.set(id, parent)
    else this.parents.delete(id)
    if (!this.withDigests) return
    if (digest) this.digests.set(id, digest)
    else this.digests.delete(id)
    this.setOwner(id, owner)
  }

  /** the index file: MAGIC, version, the main section, the writer section (each length-prefixed) */
  private readIndex(): { main: IndexMain; writer?: IndexWriter } | undefined {
    let raw: Buffer
    try {
      raw = fs.readFileSync(path.join(this.dir, "index"))
    } catch {
      return undefined
    }
    try {
      if (raw.toString("latin1", 0, MAGIC.length) !== MAGIC) return undefined
      let at = MAGIC.length
      if (raw.readUInt32LE(at) !== FORMAT_VERSION) return undefined
      at += 4
      const codec = indexCodec()
      const mainLength = raw.readUInt32LE(at)
      const main: unknown = codec.unpack(raw.subarray(at + 4, at + 4 + mainLength))
      if (!isIndexMain(main)) return undefined
      at += 4 + mainLength
      if (!this.withDigests) return { main }
      const writerLength = raw.readUInt32LE(at)
      const writer: unknown = codec.unpack(raw.subarray(at + 4, at + 4 + writerLength))
      if (!isObject(writer) || !Array.isArray(writer.digests)) return undefined
      // (owners: missing in older indexes, then filled in from the nodes)
      const { owners, ownerNames } = writer
      if (!(owners instanceof Int32Array) || !Array.isArray(ownerNames))
        return { main, writer: { digests: writer.digests } }
      return { main, writer: { digests: writer.digests, owners, ownerNames } }
    } catch {
      return undefined
    }
  }

  /**
   * The index log: LOG_MAGIC, version, the snapshot id, then length-prefixed frames. Frames of
   * another snapshot are ignored, and so is a frame that was not completely written (or does not
   * decode to a frame: the log ends before it).
   */
  private readLog(snapshotId: string): { frames: LogFrame[]; end?: number } {
    let raw: Buffer
    try {
      raw = fs.readFileSync(path.join(this.dir, "index-log"))
    } catch {
      return { frames: [] }
    }
    const frames: LogFrame[] = []
    if (raw.length < LOG_MAGIC.length + 8) return { frames }
    if (raw.toString("latin1", 0, LOG_MAGIC.length) !== LOG_MAGIC) return { frames }
    let at = LOG_MAGIC.length
    if (raw.readUInt32LE(at) !== FORMAT_VERSION) return { frames }
    const idLength = raw.readUInt32LE(at + 4)
    at += 8
    if (raw.toString("utf8", at, at + idLength) !== snapshotId) return { frames }
    at += idLength
    // `end`: after the last complete frame
    const codec = indexCodec()
    while (at + 4 <= raw.length) {
      const length = raw.readUInt32LE(at)
      if (at + 4 + length > raw.length) break
      let frame: unknown
      try {
        frame = codec.unpack(raw.subarray(at + 4, at + 4 + length))
      } catch {
        break
      }
      if (!isLogFrame(frame)) break
      frames.push(frame)
      at += 4 + length
    }
    return { frames, end: at }
  }

  /**
   * Makes the written nodes the persisted state, so query workers started from now on and the next
   * build see them: appends the changes since the last persist() to the index log (the records are
   * on disk already), or writes a new index snapshot when the log got long. Compacts the data file
   * first when superseded records take too much of it.
   */
  async persist(): Promise<void> {
    if (this.readonly) return
    this.flush()
    if (!this.dirty && this.dataId) return
    this.openForAppend()
    let snapshot = this.snapshotId === undefined
    if (this.garbage > COMPACT_MIN_BYTES && this.garbage > this.fileEnd * COMPACT_SHARE) {
      // (every record moved)
      this.compact()
      snapshot = true
    }
    if (
      this.logEntries + this.changed.size >
        Math.max(LOG_MIN_ENTRIES, this.addresses.size * LOG_SHARE) ||
      this.ownersIncomplete
    )
      snapshot = true
    // (the snapshot or log frame is taken before the writers' first await: writes made while it is
    // written are marked for the next persist())
    const writing = snapshot ? this.writeSnapshot() : this.appendLog()
    if (snapshot) this.ownersIncomplete = false
    this.changed = new Set()
    this.appended = new Set()
    this.dirty = false
    try {
      await writing
    } catch (e) {
      // (not written: the next persist() writes a snapshot, which does not need the marks)
      this.snapshotId = undefined
      this.dirty = true
      this.version++
      throw e
    }
    this.version++
    // data files of earlier runs or compactions, temporary files of runs that did not finish
    for (const name of await fs.promises.readdir(this.dir))
      if (
        (name.startsWith("data-") && name !== `data-${this.dataId}`) ||
        (name.startsWith("index.") && name.endsWith(".tmp"))
      )
        await fs.promises.rm(path.join(this.dir, name), { force: true }).catch(() => {})
  }

  private async writeSnapshot() {
    const ids = [...this.addresses.keys()]
    const snapshotId = `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`
    const main: IndexMain = {
      version: FORMAT_VERSION,
      snapshotId,
      dataId: this.dataId!,
      length: this.fileEnd,
      liveBytes: this.fileEnd - this.garbage,
      types: this.types.slice(),
      structures: this.structures.map((s) => (Array.isArray(s) ? [...s] : s)),
      maxCounter: this.maxCounter,
      ids,
      addresses: Float64Array.from(this.addresses.values()),
      parents: ids.map((id) => this.parents.get(id) ?? null),
    }
    const ownerNames = [...this.ownerNames.keys()]
    const positions = new Map(ownerNames.map((name, i) => [name, i]))
    const writer: IndexWriter = {
      digests: ids.map((id) => this.digests.get(id) ?? null),
      owners: Int32Array.from(ids, (id) => {
        const owner = this.owners.get(id)
        return owner === undefined ? -1 : positions.get(owner)!
      }),
      ownerNames,
    }
    const codec = indexCodec()
    const mainBytes = Buffer.from(codec.pack(main))
    const writerBytes = Buffer.from(codec.pack(writer))
    const head = Buffer.alloc(MAGIC.length + 4)
    head.write(MAGIC, 0, "latin1")
    head.writeUInt32LE(FORMAT_VERSION, MAGIC.length)
    const indexFile = path.join(this.dir, "index")
    const tmp = `${indexFile}.${process.pid}.tmp`
    await fs.promises.writeFile(
      tmp,
      Buffer.concat([head, u32(mainBytes.length), mainBytes, u32(writerBytes.length), writerBytes]),
    )
    await fs.promises.rename(tmp, indexFile)
    // (a log of an earlier snapshot is ignored anyway: removed to keep the directory small)
    await fs.promises.rm(path.join(this.dir, "index-log"), { force: true })
    this.snapshotId = snapshotId
    this.logEntries = 0
  }

  private async appendLog() {
    const entries: LogEntry[] = []
    const entry = (op: Op, id: string): LogEntry => [
      op,
      id,
      this.addresses.get(id)!,
      this.parents.get(id) ?? null,
      this.digests.get(id) ?? null,
      this.owners.get(id) ?? null,
    ]
    // deletes, updates in place, then (re)appends in insertion order: replaying them gives the same
    // order of ids as now
    for (const id of this.changed) {
      if (!this.addresses.has(id)) entries.push([Op.Delete, id, 0, null, null])
      else if (!this.appended.has(id)) entries.push(entry(Op.Update, id))
    }
    for (const id of this.appended) entries.push(entry(Op.Append, id))
    const frame: LogFrame = {
      length: this.fileEnd,
      liveBytes: this.fileEnd - this.garbage,
      maxCounter: this.maxCounter,
      types: this.types.slice(),
      structures: this.structures.map((s) => (Array.isArray(s) ? [...s] : s)),
      entries,
    }
    const bytes = Buffer.from(indexCodec().pack(frame))
    const logFile = path.join(this.dir, "index-log")
    const id = Buffer.from(this.snapshotId!, "utf8")
    const head = Buffer.alloc(LOG_MAGIC.length + 8)
    head.write(LOG_MAGIC, 0, "latin1")
    head.writeUInt32LE(FORMAT_VERSION, LOG_MAGIC.length)
    head.writeUInt32LE(id.length, LOG_MAGIC.length + 4)
    const header = Buffer.concat([head, id])
    // append only to the log of this snapshot (a log that could not be removed belongs to another
    // one: its frames would be ignored)
    if (logHeaderIs(logFile, header))
      await fs.promises.appendFile(logFile, Buffer.concat([u32(bytes.length), bytes]))
    else await fs.promises.writeFile(logFile, Buffer.concat([header, u32(bytes.length), bytes]))
    this.logEntries += entries.length
  }

  /**
   * A read-only view of the store's internal state, for inspection tools (e.g. a devtools panel).
   * Experimental: not covered by semver. Reading it changes nothing: it does not flush, encode or
   * use the node cache (`value()` reads a node without keeping it).
   */
  inspect(): LogFileInspection {
    return {
      dir: this.dir,
      readonly: this.readonly,
      formatVersion: FORMAT_VERSION,
      version: this.version,
      dataId: this.dataId ?? null,
      snapshotId: this.snapshotId ?? null,
      fileEnd: this.fileEnd,
      garbage: this.garbage,
      pendingWrites: this.pending.size,
      changed: this.changed.size,
      dirty: this.dirty,
      logEntries: this.logEntries,
      structures: this.structures.length,
      types: this.types.slice(),
      cache: { size: this.cache.size, max: this.cache.max },
      ids: () => this.addresses.keys(),
      record: (id) => this.recordInfo(id),
      value: (id) => this.inspectValue(id),
    }
  }

  private inspectValue(id: string): Node | undefined {
    const pending = this.pending.get(id)
    if (pending) {
      if (pending.node) return pending.node
      // (a changed working copy: itself, not encoded; else decoded, not kept)
      if (pending.work) return pending.work
      return this.codec.unpack(pending.data!) as Node
    }
    const address = this.addresses.get(id)
    if (address === undefined || address === PENDING) return undefined
    return this.cache.peek(id) ?? this.decode(address)
  }

  private recordInfo(id: string): LogFileRecordInfo | undefined {
    const address = this.addresses.get(id)
    if (address === undefined) return undefined
    const pending = this.pending.get(id)
    if (address === PENDING)
      return {
        offset: null,
        typeIndex: this.typeIndexes.get(pending!.type) ?? null,
        size: null,
        header: null,
        pending: true,
      }
    const offset = offsetOf(address)
    let header: Header | null = null
    if (this.fd !== undefined && offset + HEADER_BYTES <= this.fileEnd)
      header = { ...readHeader(this.readAt(offset, HEADER_BYTES)) }
    return {
      offset,
      typeIndex: address % TYPE_SLOTS,
      size: header ? recordSize(header) : null,
      header,
      pending: pending !== undefined,
    }
  }

  /** flushes buffered writes and closes the data file */
  close(): void {
    if (!this.readonly) this.flush()
    this.closeFile()
  }
}

/**
 * The datastore factory for gatsby-config (the default; use it to pass options):
 *
 * ```ts
 * import { logFileDataStore } from "gatsby/node"
 * export default { datastore: logFileDataStore({ cacheSize: 20_000 }) }
 * ```
 */
export function logFileDataStore(options: LogFileDataStoreOptions = {}) {
  return ({ cacheDir }: { cacheDir: string }) => new LogFileDataStore({ ...options, cacheDir })
}
