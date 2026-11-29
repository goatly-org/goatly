import { randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { isMainThread } from "node:worker_threads"
import { Packr } from "msgpackr"
import type { Node } from "../../types"
import { createStoredNodeCodec, encodeReused, PendingBytes, sharedStructures } from "../codec"
import type { DataStore } from "../types"
import type { CacheLayout } from "../../cache-layout"
import { NodeCache } from "./cache"
import { isTransientFsError, rename, retryAsync, retrySync } from "../../utils/fs-retry"
import {
  dataStart,
  dataStartAt,
  digestStart,
  encodedSize,
  HEADER_BYTES,
  readHeader,
  recordSize,
  recordSizeAt,
  writeRecord,
  type Header,
} from "./record"

/**
 * The default node datastore: log-structured.
 *
 * Nodes are msgpack-encoded (msgpackr with shared record structures) and appended to a data file.
 * Reads are positional reads (`pread`) of single records (or of small windows of them, for runs of
 * records read one after another), so the node data lives in the OS page cache: shared by all
 * threads and processes, not part of any process's memory, and dropped by the kernel when memory
 * is needed. Every thread keeps a compact index (id → position and type) and the recently used
 * nodes decoded. Query workers read the same file.
 *
 * Segmented (`segmented: true`, the `"partitioned"` cache layout): the data lives in segment files
 * instead of one data file. A run appends only to segments it creates (a new one every 64 MiB);
 * segments of earlier runs are opened read-only and never written again, and are deleted (not
 * rewritten) when compacted.
 * Addresses keep pointing into one virtual address space: each segment covers [base, base + length)
 * of it, and its records are at `offset - base` of its file. The index lists the segments, and
 * each persist() writes its index changes to a new index log file instead of appending to one.
 */

export interface LogFileDataStoreOptions {
  /** directory of the data and index files (default: `<cacheDir>/data/logfile`) */
  dir?: string
  /** decoded nodes kept in memory per thread (default: 10,000; 2,000 in query workers) */
  cacheSize?: number
  /**
   * about the most bytes of nodes kept decoded per thread, counted as their encoded size (default:
   * 256 MB; 64 MB in query workers): with large nodes (e.g. rich text) `cacheSize` nodes could take
   * gigabytes per thread
   */
  cacheBytes?: number
  /**
   * Writes each persist's records to a new immutable segment file and index changes to new files
   * instead of appending to one data file (default: on with `cacheLayout: "partitioned"`). Files of
   * earlier builds are never modified, so a layer diff of `.cache` holds only what changed.
   */
  segmented?: boolean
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
/** segmented: the index snapshot and the index log files (another mode's files are not restored) */
const SEG_FORMAT_VERSION = 1
const SEG_MAGIC = "LGSEG"
const SEG_LOG_MAGIC = "LGSEGD"
/** segmented: compact a segment when superseded records (or an unpersisted tail) take this share … */
const SEGMENT_GARBAGE_SHARE = 0.5
/**
 * … and merge the smallest segments when more than this many are below the size cap (one per
 * incremental run; full segments are not counted: merging them would not reduce their number)
 */
const MAX_SEGMENTS = 64
/**
 * segmented: a segment is closed for writes once it holds this many bytes, and a persist() copies
 * at most twice this many live bytes when it compacts: the files a build creates are bounded by
 * what it writes, not by the size of the store
 */
const SEGMENT_MAX = 64 * 1024 * 1024
/**
 * segmented: virtual offsets only grow (a new segment starts after the others); past this the
 * bases are packed again, which changes no file (offset × TYPE_SLOTS has to stay below 2^53)
 */
const REBASE_AT = 2 ** 36
const SEGMENT_LOG = /^index-log-(\d+)-(.+)$/
/** first read of a record (most nodes fit: one read) */
const READ_AHEAD = 8192
/** scans read the file in windows of this size (records of a scan are mostly in file order) */
const SCAN_WINDOW = 256 * 1024
/**
 * A read of a record (a cache miss) that starts at most READ_GAP bytes after the end of a recent
 * one continues a run: it is read ahead in a window of this size, and the run's next records come
 * from the window. Query workers run pages in createPage order, so their nodes are often runs of
 * records written one after another, and so are linked nodes (one read per window instead of one
 * per record: the syscall costs about as much as copying 8 KB).
 */
const READ_WINDOW = 32 * 1024
/** … at most this many windows (runs that interleave, e.g. the pages' posts and their related posts) */
const READ_WINDOWS = 4
const READ_GAP = 8192
/** the ends of this many recent reads outside of windows are kept (where a run may start) */
const READ_RUNS = 8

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
/** segmented: a segment as the index lists it */
interface SegmentRef {
  id: string
  /** the segment's first virtual offset */
  base: number
  /** bytes of the file the index covers (a run that did not persist may have written more) */
  length: number
  /** bytes of live records */
  live: number
}
/** an open segment (`size`: of the file, a tail the index does not cover included) */
interface Segment extends SegmentRef {
  fd: number
  size: number
}
/** segmented: the index file (the data file fields are replaced by the segments) */
interface SegmentedIndexMain extends Omit<IndexMain, "dataId" | "length" | "liveBytes"> {
  segments: SegmentRef[]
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
/** segmented: an index log file (one per persist()) */
interface SegmentLogFrame extends Omit<LogFrame, "length" | "liveBytes"> {
  segments: SegmentRef[]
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
const hasMeta = (v: Record<string, unknown>) =>
  typeof v.maxCounter === "number" && Array.isArray(v.types) && Array.isArray(v.structures)
/** single mode: the data file's length and live bytes */
const hasFile = (v: Record<string, unknown>) => isSize(v.length) && typeof v.liveBytes === "number"
const hasSegments = (v: Record<string, unknown>) =>
  Array.isArray(v.segments) &&
  v.segments.every(
    (s) =>
      isObject(s) &&
      typeof s.id === "string" &&
      isSize(s.base) &&
      isSize(s.length) &&
      typeof s.live === "number",
  )
const hasNodes = (v: Record<string, unknown>) =>
  typeof v.snapshotId === "string" &&
  Array.isArray(v.ids) &&
  v.addresses instanceof Float64Array &&
  v.addresses.length === v.ids.length &&
  Array.isArray(v.parents)
const hasEntries = (v: Record<string, unknown>) =>
  Array.isArray(v.entries) &&
  v.entries.every((e) => Array.isArray(e) && typeof e[1] === "string" && typeof e[2] === "number")
const isIndexMain = (v: unknown): v is IndexMain =>
  isObject(v) && hasMeta(v) && hasFile(v) && hasNodes(v) && typeof v.dataId === "string"
const isSegmentedIndexMain = (v: unknown): v is SegmentedIndexMain =>
  isObject(v) && hasMeta(v) && hasSegments(v) && hasNodes(v)
const isLogFrame = (v: unknown): v is LogFrame =>
  isObject(v) && hasMeta(v) && hasFile(v) && hasEntries(v)
const isSegmentLogFrame = (v: unknown): v is SegmentLogFrame =>
  isObject(v) && hasMeta(v) && hasSegments(v) && hasEntries(v)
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
/** a read-ahead window of record reads: bytes [start, end) of one file (see READ_WINDOW) */
interface ReadWindow {
  buffer: Buffer
  start: number
  end: number
  /** the end of the last record read from it (where its run continues) */
  next: number
  /** when it was last used (the least recently used one is filled for a new run) */
  used: number
}
/** see `LogFileDataStore.inspect()` */
export interface LogFileRecordInfo {
  /**
   * offset of the node's latest record (segmented: in the virtual address space of the segments);
   * null: not written yet (pending)
   */
  offset: number | null
  /** index into `types` of the record (or of the pending write) */
  typeIndex: number | null
  /**
   * the file that holds the record (`data-<id>`, or `segment-<id>` when segmented) and where in it;
   * null: not written, or outside the files the index lists
   */
  file: string | null
  fileOffset: number | null
  /** record size in bytes, header included; null: not written, or not readable */
  size: number | null
  header: Header | null
  /** a newer version of the node waits in memory (not in the data file yet) */
  pending: boolean
}
/** see `LogFileDataStore.inspect()`: a segment file of a segmented store */
export interface LogFileSegmentInfo {
  /** the file is `segment-<id>` */
  id: string
  /** its first offset in the virtual address space */
  base: number
  /** bytes of it the persisted index covers (the segment this run appends to: bytes written) */
  length: number
  /** bytes of the file (a run that did not persist may have written more than `length`) */
  size: number
  /** bytes of live records */
  live: number
  /** this run appends to it */
  current: boolean
}
/** see `LogFileDataStore.inspect()` */
export interface LogFileInspection {
  dir: string
  readonly: boolean
  /** records in segment files (the `"partitioned"` cache layout) instead of one data file */
  segmented: boolean
  /** the on-disk format version this store reads (an index of another version is not restored) */
  formatVersion: number
  /**
   * changes whenever the store's data or files change (writes, flushes, persist, load, compaction,
   * new record structures); not when reads fill or use the node cache
   */
  version: number
  /** the data file (`data-<dataId>`; null when segmented) and the persisted index snapshot */
  dataId: string | null
  snapshotId: string | null
  /**
   * bytes written to the data file (including records the persisted index does not cover yet);
   * read-only: the persisted length (the data file can be longer). Segmented: the bytes of the
   * segment files
   */
  fileEnd: number
  /**
   * bytes of superseded and deleted records in the data file (segmented: in the segments, and the
   * bytes of segments past what the index covers)
   */
  garbage: number
  /** segmented: the segments by base (empty otherwise) */
  segments: LogFileSegmentInfo[]
  /** writes buffered in memory, not in the data file yet */
  pendingWrites: number
  /** ids set or deleted since the last persist() */
  changed: number
  /** changed since the last persist() or load() */
  dirty: boolean
  /** entries in the index log (segmented: in its files) after the last snapshot */
  logEntries: number
  /**
   * segmented: the index log files of the snapshot that were replayed or written
   * (`index-log-000001-<snapshotId>` up to this number; later ones are not read); 0 otherwise
   */
  logFiles: number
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
/** a file header: the magic, the format version, then u32 fields */
function fileHead(magic: string, version: number, ...fields: number[]) {
  const head = Buffer.alloc(magic.length + 4 * (1 + fields.length))
  head.write(magic, 0, "latin1")
  for (const [i, n] of [version, ...fields].entries()) head.writeUInt32LE(n, magic.length + 4 * i)
  return head
}
/** where the fields after the magic and the version start (-1: another magic or version) */
const headEnd = (raw: Buffer, magic: string, version: number) =>
  raw.length >= magic.length + 4 &&
  raw.toString("latin1", 0, magic.length) === magic &&
  raw.readUInt32LE(magic.length) === version
    ? magic.length + 4
    : -1
/**
 * written to a temporary file and renamed: the file is complete or missing (the rename is retried
 * on Windows while a reader holds the old file open)
 */
async function writeAtomic(file: string, data: Buffer) {
  const tmp = `${file}.${process.pid}.tmp`
  await fs.promises.writeFile(tmp, data)
  await rename(tmp, file)
}
function writeAt(fd: number, buffer: Buffer, length: number, position: number) {
  for (let done = 0; done < length;)
    done += fs.writeSync(fd, buffer, done, length - done, position + done)
}
const offsetOf = (address: number) => Math.floor(address / TYPE_SLOTS)
const newId = () => `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`
const segmentRef = ({ id, base, length, live }: Segment): SegmentRef => ({ id, base, length, live })

/**
 * A file of a store image: it holds the virtual offsets [base, base + length) of the records'
 * addresses, at `offset - base` in the file (the data file: one at base 0)
 */
export interface StoreImageSegment {
  base: number
  length: number
  path: string
}

/** the nodes of a store as records in its files (see `persistedImage`) */
export interface StoreImage {
  types: Array<{ name: string; index: number; addresses: Float64Array }>
  structures: unknown[]
  /**
   * the files the addresses point into, by base (they do not overlap; a record never crosses
   * one): the data file, or the segments (segmented) as they are when the image is taken –
   * their bases and lengths go with these addresses (a later rebase() or compaction changes the
   * store's, not the image's)
   */
  segments: StoreImageSegment[]
}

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
  /** the encoded size of the record decode() read last (the cache's size of its node) */
  private decodedBytes = 0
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
  private dataFd: number | undefined
  private fileEnd = 0
  private readonly segmented: boolean
  /** segmented: the segments by base, the one this run appends to, the last one a read used */
  private segments: Segment[] = []
  private current: Segment | undefined
  private lastSegment: Segment | undefined
  /** segmented: index log files written for the snapshot */
  private logSeq = 0
  /** (fields: tests lower them) */
  private rebaseAt = REBASE_AT
  private segmentMax = SEGMENT_MAX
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
  /** read-ahead windows of record reads (created for the first runs: random reads need none) */
  private readWindows: ReadWindow[] = []
  /** the ends of recent record reads outside of the windows (a ring), and the reads so far */
  private readonly readEnds = new Float64Array(READ_RUNS).fill(-Infinity)
  private readEndAt = 0
  private reads = 0
  private writeBuffer = Buffer.allocUnsafe(1024 * 1024)

  constructor(options: LogFileDataStoreOptions & { cacheDir?: string; readonly?: boolean } = {}) {
    this.dir = path.resolve(
      options.dir ?? path.join(options.cacheDir ?? ".cache", "data", "logfile"),
    )
    // (query workers are always read-only; the main thread when asked: inspection tools)
    this.readonly = options.readonly === true || !isMainThread
    this.withDigests = isMainThread
    this.segmented = options.segmented ?? false
    // (query workers read most nodes once per page: a small cache is enough there)
    this.cache = new NodeCache(
      Math.max(1, options.cacheSize ?? (isMainThread ? 10_000 : 2_000)),
      options.cacheBytes ?? (isMainThread ? 256 : 64) * 1024 * 1024,
    )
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

  /** the file appended to (segmented: the current segment's) */
  private get fd() {
    return this.segmented ? this.current?.fd : this.dataFd
  }
  /** where `fd` starts in the virtual address space (0: the data file) */
  private get fileBase() {
    return this.current?.base ?? 0
  }

  private dataFile(id: string) {
    return path.join(this.dir, `data-${id}`)
  }

  // ---- records -----------------------------------------------------------------------------------

  private segmentFile(id: string) {
    return path.join(this.dir, `segment-${id}`)
  }

  /** segmented: the segment that holds the virtual offset */
  private segmentAt(offset: number): Segment {
    const last = this.lastSegment
    if (last && offset >= last.base && offset < last.base + last.length) return last
    const segments = this.segments
    let lo = 0
    let hi = segments.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (segments[mid]!.base <= offset) lo = mid
      else hi = mid - 1
    }
    const segment = segments[lo]
    if (!segment || offset < segment.base || offset >= segment.base + segment.length)
      throw new Error(`The logfile datastore has no segment for offset ${offset} in ${this.dir}`)
    return (this.lastSegment = segment)
  }

  /** end of the bytes readable at `offset` (records never cross a segment) */
  private endAt(offset: number): number {
    if (!this.segmented) return this.fileEnd
    const segment = this.segmentAt(offset)
    return segment.base + segment.length
  }

  /**
   * reads into `buffer` (from `into` on) from the file that holds `position` (a virtual offset when
   * segmented)
   */
  private readInto(buffer: Buffer, position: number, length: number, into = 0) {
    let fd = this.dataFd!
    let at = position
    let segment: Segment | undefined
    if (this.segmented) {
      segment = this.segmentAt(position)
      fd = segment.fd
      at -= segment.base
    }
    for (let done = 0; done < length;) {
      const n = fs.readSync(fd, buffer, into + done, length - done, at + done)
      if (n <= 0)
        throw new Error(
          `The logfile datastore could not read ${segment ? this.segmentFile(segment.id) : this.dataFile(this.dataId!)}`,
        )
      done += n
    }
  }

  /** the file that holds `position` */
  private fileAt(position: number) {
    return this.segmented
      ? this.segmentFile(this.segmentAt(position).id)
      : this.dataFile(this.dataId!)
  }

  /**
   * throws unless `length` bytes at `position` are persisted bytes of one file (a corrupt index or
   * record)
   */
  private inBounds(position: number, length: number) {
    if (!(position >= 0 && length > 0 && position + length <= this.endAt(position)))
      throw new Error(
        `The logfile datastore could not read ${this.fileAt(position)}: a record at ${position} is past the persisted length`,
      )
  }

  /** reads `length` bytes at `position` into the read buffer (from its start) */
  private readAt(position: number, length: number): Buffer {
    this.inBounds(position, length)
    if (length > this.readBuffer.length)
      this.readBuffer = Buffer.allocUnsafe(Math.max(length, this.readBuffer.length * 2))
    this.readInto(this.readBuffer, position, length)
    return this.readBuffer
  }

  /** reads a whole record into the read buffer */
  private readRecord(address: number): Header {
    const offset = offsetOf(address)
    const first = Math.min(READ_AHEAD, this.endAt(offset) - offset)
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
    const offset = offsetOf(address)
    const window = this.readWindowFor(offset)
    if (window) return this.decodeAt(window.buffer, offset - window.start, window.end - offset)
    // (header fields read in place: no header object per read)
    const first = Math.max(Math.min(READ_AHEAD, this.endAt(offset) - offset), HEADER_BYTES)
    const buffer = this.readAt(offset, first)
    const size = recordSizeAt(buffer, 0)
    // (the rest of a larger record: the first bytes are not read again)
    if (size > first) this.readRest(offset, first, size)
    // (a run of records that do not fit twice in a window would not save reads)
    if (size <= READ_WINDOW / 2) this.readEnds[this.readEndAt++ % READ_RUNS] = offset + size
    return this.decodeRead()
  }

  /** decodes the record at the start of the read buffer */
  private decodeRead(): Node {
    const buffer = this.readBuffer
    const start = dataStartAt(buffer, 0)
    this.decodedBytes = buffer.readUInt32LE(0)
    return this.codec.unpack(buffer, { start, end: start + this.decodedBytes }) as Node
  }

  /** reads the rest of a record whose first `first` bytes are in the read buffer */
  private readRest(offset: number, first: number, size: number) {
    this.inBounds(offset, size)
    if (size > this.readBuffer.length) {
      const grown = Buffer.allocUnsafe(Math.max(size, this.readBuffer.length * 2))
      this.readBuffer.copy(grown, 0, 0, first)
      this.readBuffer = grown
    }
    this.readInto(this.readBuffer, offset + first, size - first, first)
  }

  /**
   * The read-ahead window that holds the whole record at `offset`: one that has it, or one filled
   * from `offset` when the read continues a run. Undefined: a read of its own (not in a run, or
   * a record larger than a window, or one past the persisted length: the read throws).
   */
  private readWindowFor(offset: number): ReadWindow | undefined {
    const used = ++this.reads
    let run: ReadWindow | undefined
    for (const w of this.readWindows) {
      if (offset >= w.start && offset + HEADER_BYTES <= w.end) {
        const end = offset + recordSizeAt(w.buffer, offset - w.start)
        if (end <= w.end) {
          w.next = end
          w.used = used
          return w
        }
        // (the record continues past the window: filled from it)
        run = w
      } else if (!run && offset >= w.next && offset - w.next <= READ_GAP) run = w
    }
    if (!run) {
      let starts = false
      for (const end of this.readEnds) starts ||= offset >= end && offset - end <= READ_GAP
      if (!starts) return undefined
      // a new run: a window of its own until READ_WINDOWS, then the least recently used one's
      if (this.readWindows.length < READ_WINDOWS) {
        run = { buffer: Buffer.allocUnsafe(READ_WINDOW), start: 0, end: 0, next: 0, used }
        this.readWindows.push(run)
      } else run = this.readWindows.reduce((a, b) => (b.used < a.used ? b : a))
    }
    // (a window never crosses a segment and holds persisted bytes only, which never change: the
    // windows are dropped when records move, see dropWindow)
    const length = Math.min(READ_WINDOW, this.endAt(offset) - offset)
    run.start = run.end = 0
    run.next = -Infinity
    if (length < HEADER_BYTES) return undefined
    this.readInto(run.buffer, offset, length)
    const end = offset + recordSizeAt(run.buffer, 0)
    if (end > offset + length) return undefined
    run.start = offset
    run.end = offset + length
    run.next = end
    run.used = used
    return run
  }

  /**
   * Reads the record at `offset` into the scan window, which is read ahead in large chunks (records
   * of a scan or a copy are mostly in file order); returns where the record starts in the window.
   */
  private inWindow(offset: number): number {
    if (offset < this.windowStart || offset + HEADER_BYTES > this.windowEnd) this.fillWindow(offset)
    const at = offset - this.windowStart
    const size = recordSizeAt(this.window, at)
    if (offset + size <= this.windowEnd) return at
    this.fillWindow(offset, size)
    return 0
  }

  /** decodes a record for a scan, from the scan window */
  private decodeInWindow(address: number): Node {
    // (the record first: a larger one gets a larger window)
    const at = this.inWindow(offsetOf(address))
    return this.decodeAt(this.window, at, this.windowEnd - this.windowStart - at)
  }

  /**
   * Decodes the record at `at` of a window. A record that fits in the read buffer is copied to its
   * start and decoded there, like a single read: on Bun, msgpackr decoded nodes in place, at their
   * offset in a window, up to twice as slowly (scans and read-ahead reads of 2–4 KB nodes).
   */
  private decodeAt(window: Buffer, at: number, available: number): Node {
    const size = recordSizeAt(window, at)
    if (size <= this.readBuffer.length) {
      // (with the bytes after it that a single read has too: a damaged record fails alike)
      const length = Math.min(
        this.readBuffer.length,
        Math.max(size, Math.min(READ_AHEAD, available)),
      )
      window.copy(this.readBuffer, 0, at, at + length)
      return this.decodeRead()
    }
    const start = at + dataStartAt(window, at)
    this.decodedBytes = window.readUInt32LE(at)
    return this.codec.unpack(window, { start, end: start + this.decodedBytes }) as Node
  }

  private fillWindow(offset: number, size = 0) {
    this.inBounds(offset, Math.max(size, HEADER_BYTES))
    // (a window never crosses a segment: its records are read from one file)
    const length = Math.min(Math.max(SCAN_WINDOW, size), this.endAt(offset) - offset)
    if (length > this.window.length) this.window = Buffer.allocUnsafe(length)
    this.readInto(this.window, offset, length)
    this.windowStart = offset
    this.windowEnd = offset + length
  }

  /**
   * the file changed under the windows (another file, records moved or offsets changed); appends
   * do not: a window ends at or before the end of the bytes written when it was filled
   */
  private dropWindow() {
    this.windowStart = 0
    this.windowEnd = 0
    this.readWindows = []
    this.readEnds.fill(-Infinity)
  }

  private sizeAt(address: number): number {
    return recordSize(readHeader(this.readAt(offsetOf(address), HEADER_BYTES)))
  }

  /** a record is superseded or deleted: garbage of the data file / of its segment */
  private supersede(address: number) {
    const size = this.sizeAt(address)
    if (this.segmented) this.segmentAt(offsetOf(address)).live -= size
    else this.garbage += size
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
    if (this.segmented) {
      // this run's segment: a new file after the others in the virtual address space (the files of
      // earlier runs are not written again)
      const id = newId()
      const base = this.segmentsEnd()
      const fd = fs.openSync(this.segmentFile(id), "wx+")
      this.current = { id, base, length: 0, live: 0, fd, size: 0 }
      this.segments.push(this.current)
      this.fileEnd = base
      return
    }
    this.dataId = newId()
    this.dataFd = fs.openSync(this.dataFile(this.dataId), "w+")
    this.fileEnd = 0
  }

  /** segmented: the end of the virtual address space */
  private segmentsEnd() {
    return this.segments.reduce((end, s) => Math.max(end, s.base + s.length), 0)
  }

  /** appends the first `used` bytes of the write buffer to `fd`; returns their (virtual) offset */
  private appendWriteBuffer(used: number): number {
    this.openForAppend()
    const start = this.fileEnd
    writeAt(this.fd!, this.writeBuffer, used, start - this.fileBase)
    this.fileEnd += used
    if (this.segmented) {
      this.growCurrent(used)
      // (full: the next append starts a new segment; this one stays open for reads)
      if (this.current!.length >= this.segmentMax) this.current = undefined
    }
    return start
  }

  /** (a write buffer grown for a large batch is not kept) */
  private trimWriteBuffer() {
    if (this.writeBuffer.length > 16 * 1024 * 1024)
      this.writeBuffer = Buffer.allocUnsafe(1024 * 1024)
  }

  /** segmented: bytes appended to the current segment */
  private growCurrent(used: number) {
    const segment = this.current!
    segment.length += used
    segment.size = segment.length
    segment.live += used
  }

  /** encodes buffered writes and appends them to the data file (a write buffer at a time) */
  private flush() {
    if (!this.pending.size || this.readonly) return
    this.version++
    const written: Array<[id: string, at: number, typeIndex: number]> = []
    // (the records in the write buffer: a full buffer is written out, not grown and copied, as a
    // batch of large nodes can take tens of MB)
    let chunk: Array<[id: string, at: number, typeIndex: number]> = []
    let used = 0
    const append = () => {
      if (!used) return
      const start = this.appendWriteBuffer(used)
      for (const [id, at, typeIndex] of chunk) written.push([id, start + at, typeIndex])
      chunk = []
      used = 0
    }
    try {
      for (const [id, { data: encoded, work, type, parent, digest }] of this.pending) {
        // (a working copy changed since it was encoded: into msgpackr's buffer, copied right below)
        const data = encoded ?? this.encodeWork(id, work!, false)
        const size = encodedSize(id, parent, digest, data)
        if (used + size > this.writeBuffer.length) {
          append()
          if (size > this.writeBuffer.length) this.writeBuffer = Buffer.allocUnsafe(size)
        }
        const typeIndex = this.typeIndex(type)
        chunk.push([id, used, typeIndex])
        used += writeRecord(this.writeBuffer, used, id, typeIndex, parent, digest, data)
      }
      append()
    } catch (e) {
      // (e.g. a working copy that can't be encoded: the batch stays pending, and the pieces
      // appended before are referenced by nothing, so they are garbage for the compaction)
      for (const [, at, typeIndex] of written) this.supersede(at * TYPE_SLOTS + typeIndex)
      throw e
    }
    for (const [id, at, typeIndex] of written) {
      const previous = this.addresses.get(id)
      if (previous !== undefined && previous !== PENDING) this.supersede(previous)
      // (an existing key keeps its position: insertion order is not changed by updates)
      this.addresses.set(id, at * TYPE_SLOTS + typeIndex)
      // later reads get what was written, like a query worker would (mutating a node without
      // setting it again does not change the stored node)
      this.cache.delete(id)
    }
    this.pending.clear()
    this.pendingBytes.clear()
    this.trimWriteBuffer()
  }

  /**
   * Copies the live records at the offsets `select` picks to `append` (which writes the first
   * `used` bytes of the write buffer and returns their offset) and points their addresses at the
   * copies. In insertion order: scans read the copies in file order. The moves are updates in
   * place for the index log (compact() writes a snapshot anyway).
   */
  private copyRecords(select: (offset: number) => boolean, append: (used: number) => number) {
    let used = 0
    let batch: Array<[id: string, at: number, typeIndex: number]> = []
    const write = () => {
      if (!used) return
      const start = append(used)
      // (an existing key keeps its position in the insertion order)
      for (const [id, at, typeIndex] of batch)
        this.addresses.set(id, (start + at) * TYPE_SLOTS + typeIndex)
      used = 0
      batch = []
    }
    for (const [id, address] of this.addresses) {
      if (address === PENDING) continue
      const offset = offsetOf(address)
      if (!select(offset)) continue
      const at = this.inWindow(offset)
      const size = recordSizeAt(this.window, at)
      if (used + size > this.writeBuffer.length) {
        write()
        if (size > this.writeBuffer.length) this.writeBuffer = Buffer.allocUnsafe(size)
      }
      this.window.copy(this.writeBuffer, used, at, at + size)
      batch.push([id, used, address % TYPE_SLOTS])
      this.changed.add(id)
      used += size
    }
    write()
    this.dropWindow()
    this.trimWriteBuffer()
  }

  /** copies the live records into a new data file */
  private compact() {
    this.version++
    const dataId = newId()
    const out = fs.openSync(this.dataFile(dataId), "w+")
    let written = 0
    // (reads come from the old file)
    this.copyRecords(
      () => true,
      (used) => {
        writeAt(out, this.writeBuffer, used, written)
        written += used
        return written - used
      },
    )
    fs.closeSync(this.dataFd!)
    this.dataId = dataId
    this.dataFd = out
    this.fileEnd = written
    this.garbage = 0
  }

  /**
   * Segmented: copies the live records of segments that are mostly garbage into the current
   * segment, and of the smallest segments when there are many, and drops those segments (their
   * files are deleted once the index no longer lists them). At most `2 × segmentMax` live bytes per
   * call, the most garbage first: the rest waits for later persists.
   */
  private compactSegments() {
    const dead = (s: Segment) => s.size - s.live
    let budget = 2 * this.segmentMax
    const chosen = new Set<Segment>()
    const choose = (s: Segment) => {
      // (the first always: a segment written before the cap may hold more than the budget)
      if (s.live > 0 && s.live > budget && chosen.size) return
      chosen.add(s)
      budget -= s.live
    }
    // (the current segment stays below the cap: it is compacted once it is full and closed)
    const others = this.segments.filter((s) => s !== this.current)
    for (const s of others
      .filter((s) => dead(s) > s.size * SEGMENT_GARBAGE_SHARE)
      .sort((a, b) => dead(b) - dead(a)))
      choose(s)
    const small = others.filter((s) => !chosen.has(s) && s.size < this.segmentMax)
    if (small.length > MAX_SEGMENTS)
      for (const s of small
        .sort((a, b) => a.size - b.size)
        .slice(0, small.length - MAX_SEGMENTS / 2))
        choose(s)
    if (!chosen.size) return
    this.version++
    // (the current segment is created only when there is something to copy: dropping empty
    // segments writes nothing)
    this.copyRecords(
      (offset) => chosen.has(this.segmentAt(offset)),
      (used) => this.appendWriteBuffer(used),
    )
    for (const s of chosen) fs.closeSync(s.fd)
    this.segments = this.segments.filter((s) => !chosen.has(s))
    this.lastSegment = undefined
  }

  /**
   * Segmented: packs the segments' bases again (virtual offsets only grow). Records stay where
   * they are in their files: only addresses change, so the index gets a new snapshot.
   */
  private rebase() {
    this.version++
    const bases = new Map<Segment, number>()
    let end = 0
    for (const s of this.segments) {
      bases.set(s, end)
      end += s.length
    }
    for (const [id, address] of this.addresses) {
      if (address === PENDING) continue
      const offset = offsetOf(address)
      const s = this.segmentAt(offset)
      this.addresses.set(
        id,
        (offset - s.base + bases.get(s)!) * TYPE_SLOTS + (address % TYPE_SLOTS),
      )
    }
    for (const s of this.segments) s.base = bases.get(s)!
    if (this.current) this.fileEnd = this.current.base + this.current.length
    this.lastSegment = undefined
    this.dropWindow()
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
    this.cache.set(id, node, this.decodedBytes)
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
    if (address !== PENDING) this.supersede(address)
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
    // (memory pressure: the read-ahead windows are allocated again for the next runs)
    this.readWindows = []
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
    this.logSeq = 0
    this.changed.clear()
    this.appended.clear()
    this.dirty = true
    this.version++
  }

  private closeFile() {
    for (const s of this.segments) fs.closeSync(s.fd)
    if (this.dataFd !== undefined) fs.closeSync(this.dataFd)
    this.dataFd = undefined
    this.fileEnd = 0
    this.segments = []
    this.current = undefined
    this.lastSegment = undefined
    this.dropWindow()
  }

  /**
   * What the WASM data side (`wasm-data/host.ts`) ingests for query workers: every type with its
   * index and its nodes' record addresses in insertion order, the shared record structures and the
   * files that hold them – the nodes as they were persisted (what query workers load). Undefined
   * when they changed since (`dirty`).
   *
   * Segmented: the segments with their bases and lengths now. A later persist() may delete
   * segment files (compaction, removeUnlisted()) or change the bases (rebase()): a reader opens the
   * files right away and keeps them open (an open file stays readable after it is deleted on
   * Linux and macOS) and maps offsets with the image's own bases.
   */
  persistedImage(): StoreImage | undefined {
    if (this.pending.size || this.dirty) return undefined
    return this.image()
  }

  /**
   * The same for the main thread: the nodes as they are now. Buffered writes are written to the
   * data file first; nothing needs to be persisted (the records are read from the data file by
   * their addresses, which only persist() compacts – a build persists after its queries ran).
   * Segmented: the current segment's length as it is after the flush (later appends to it are
   * not part of the image).
   */
  liveImage(): StoreImage | undefined {
    this.flush()
    if (this.pending.size) return undefined
    return this.image()
  }

  private image(): StoreImage | undefined {
    let segments: StoreImageSegment[]
    if (this.segmented)
      // (copies: the bases and lengths of now. Empty segments hold no record)
      segments = this.segments
        .filter((s) => s.length > 0)
        .map((s) => ({
          base: s.base,
          length: s.length,
          path: this.segmentFile(s.id),
        }))
        .sort((a, b) => a.base - b.base)
    else if (this.dataId === undefined) return undefined
    else segments = [{ base: 0, length: this.fileEnd, path: this.dataFile(this.dataId) }]
    const types: StoreImage["types"] = []
    for (const [name, ids] of this.byType) {
      const index = this.typeIndexes.get(name)
      if (index === undefined) return undefined
      const addresses = new Float64Array(ids.size)
      let i = 0
      for (const id of ids) {
        const address = this.addresses.get(id)
        if (address === undefined || address < 0) return undefined
        addresses[i++] = address
      }
      types.push({ name, index, addresses })
    }
    return { types, structures: [...this.structures], segments }
  }

  /** restores the nodes of the last persist(). Returns true when nodes were restored. */
  async load(): Promise<boolean> {
    this.clear()
    if (this.segmented) return this.loadSegmented()
    const index = this.readIndex(MAGIC, FORMAT_VERSION, isIndexMain)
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
    this.dataFd = fd
    this.dataId = main.dataId
    this.snapshotId = main.snapshotId
    this.fileEnd = length
    const meta = last ?? main
    this.garbage = length - meta.liveBytes
    this.restore(meta, main, writer, frames)
    return this.addresses.size > 0
  }

  /**
   * Segmented: the segments are opened read-only and not truncated (bytes of a run that wrote and
   * did not persist stay in its segment, after what the index covers, or in a segment the index
   * does not list, which the next persist() deletes).
   */
  private loadSegmented(): boolean {
    const index = this.readIndex(SEG_MAGIC, SEG_FORMAT_VERSION, isSegmentedIndexMain)
    if (!index) return false
    const { main, writer } = index
    const { frames, seq } = this.readSegmentLog(main.snapshotId)
    const last = frames.at(-1)
    const segments: Segment[] = []
    const fail = () => {
      for (const s of segments) fs.closeSync(s.fd)
      return false
    }
    // (all opened now: query workers keep reading a segment the main thread's compaction deletes)
    for (const ref of (last ?? main).segments) {
      let fd: number
      try {
        fd = fs.openSync(this.segmentFile(ref.id), "r")
      } catch {
        return fail()
      }
      const size = fs.fstatSync(fd).size
      segments.push({ ...ref, fd, size })
      if (size < ref.length) return fail()
    }
    this.segments = segments.sort((a, b) => a.base - b.base)
    this.snapshotId = main.snapshotId
    this.logSeq = seq
    this.restore(last ?? main, main, writer, frames)
    return this.addresses.size > 0
  }

  /** the node index of a snapshot and its log frames */
  private restore(
    meta: Pick<IndexMain, "types" | "structures" | "maxCounter">,
    main: Pick<IndexMain, "ids" | "addresses" | "parents">,
    writer: IndexWriter | undefined,
    frames: Array<{ entries: LogEntry[] }>,
  ) {
    this.types = meta.types.slice()
    this.types.forEach((type, i) => this.typeIndexes.set(type, i))
    this.codec = this.createCodec(meta.structures.slice())
    this.maxCounter = meta.maxCounter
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
  private readIndex<M>(
    magic: string,
    version: number,
    isMain: (v: unknown) => v is M,
  ): { main: M; writer?: IndexWriter } | undefined {
    let raw: Buffer
    try {
      // (retried on Windows: the writer's rename can hold the name for a moment)
      raw = retrySync(() => fs.readFileSync(path.join(this.dir, "index")))
    } catch {
      return undefined
    }
    try {
      let at = headEnd(raw, magic, version)
      if (at < 0) return undefined
      const codec = indexCodec()
      const mainLength = raw.readUInt32LE(at)
      const main: unknown = codec.unpack(raw.subarray(at + 4, at + 4 + mainLength))
      if (!isMain(main)) return undefined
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
      raw = retrySync(() => fs.readFileSync(path.join(this.dir, "index-log")))
    } catch {
      return { frames: [] }
    }
    const frames: LogFrame[] = []
    let at = headEnd(raw, LOG_MAGIC, FORMAT_VERSION)
    if (at < 0 || at + 4 > raw.length) return { frames }
    const idLength = raw.readUInt32LE(at)
    at += 4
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
   * Segmented: the index log files of the snapshot (`index-log-<seq>-<snapshot id>`), replayed in
   * order up to the first one that is missing or incomplete. Each is written to a temporary file
   * and renamed, so an incomplete one only comes from a crash of the machine.
   */
  private readSegmentLog(snapshotId: string): { frames: SegmentLogFrame[]; seq: number } {
    const files = new Map<number, string>()
    try {
      for (const name of fs.readdirSync(this.dir)) {
        const match = SEGMENT_LOG.exec(name)
        if (match?.[2] === snapshotId) files.set(Number(match[1]), name)
      }
    } catch {}
    const frames: SegmentLogFrame[] = []
    const codec = indexCodec()
    for (let seq = 1; files.has(seq); seq++) {
      try {
        const raw = fs.readFileSync(path.join(this.dir, files.get(seq)!))
        const at = headEnd(raw, SEG_LOG_MAGIC, SEG_FORMAT_VERSION)
        if (at < 0 || raw.readUInt32LE(at) !== raw.length - at - 4) break
        const frame: unknown = codec.unpack(raw.subarray(at + 4))
        if (!isSegmentLogFrame(frame)) break
        frames.push(frame)
      } catch {
        break
      }
    }
    // (files after one that could not be read are not replayed: removed before the next persist()
    // writes a file with the same or an earlier number)
    if (!this.readonly)
      for (const [seq, name] of files)
        if (seq > frames.length) fs.rmSync(path.join(this.dir, name), { force: true })
    return { frames, seq: frames.length }
  }

  /**
   * Makes the written nodes the persisted state, so query workers started from now on and the next
   * build see them: appends the changes since the last persist() to the index log (the records are
   * on disk already), or writes a new index snapshot when the log got long. Compacts the data file
   * first when superseded records take too much of it.
   *
   * Segmented: the changes go to a new index log file, compaction copies the live records of single
   * segments into the current one (logged as updates), and nothing is written when nothing changed.
   */
  async persist(): Promise<void> {
    if (this.readonly) return
    this.flush()
    if (!this.dirty && (this.segmented ? this.snapshotId !== undefined : this.dataId)) return
    let snapshot = this.snapshotId === undefined
    if (this.segmented) {
      // (single mode creates it in openForAppend(): also a store without records gets an index)
      fs.mkdirSync(this.dir, { recursive: true })
      this.compactSegments()
      if (this.segmentsEnd() > this.rebaseAt) {
        // (every address changed)
        this.rebase()
        snapshot = true
      }
    } else {
      this.openForAppend()
      if (this.garbage > COMPACT_MIN_BYTES && this.garbage > this.fileEnd * COMPACT_SHARE) {
        // (every record moved)
        this.compact()
        snapshot = true
      }
    }
    if (
      this.logEntries + this.changed.size >
        Math.max(LOG_MIN_ENTRIES, this.addresses.size * LOG_SHARE) ||
      this.ownersIncomplete
    )
      snapshot = true
    // (the snapshot or log frame is taken before the writers' first await: writes made while it is
    // written are marked for the next persist())
    const writing = snapshot
      ? this.writeSnapshot()
      : this.segmented
        ? this.writeSegmentLog()
        : this.appendLog()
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
    if (this.segmented) return this.removeUnlisted()
    // data files of earlier runs or compactions, temporary files of runs that did not finish
    for (const name of await fs.promises.readdir(this.dir))
      if (
        (name.startsWith("data-") && name !== `data-${this.dataId}`) ||
        (name.startsWith("index.") && name.endsWith(".tmp"))
      )
        await fs.promises.rm(path.join(this.dir, name), { force: true }).catch(() => {})
    // (the directory changed too: a reader keyed on the version lists the files again)
    this.version++
  }

  /**
   * Segmented: removes the segments the index does not list (compacted, or of a run that did not
   * persist), index log files of other snapshots, temporary files and the files of a store that was
   * not segmented. Deleting a file is all a layer diff records of it.
   */
  private async removeUnlisted() {
    const listed = new Set(this.segments.map((s) => `segment-${s.id}`))
    for (const name of await fs.promises.readdir(this.dir)) {
      const log = SEGMENT_LOG.exec(name)
      if (
        name.startsWith("segment-")
          ? !listed.has(name)
          : (log && log[2] !== this.snapshotId) ||
            name.startsWith("data-") ||
            name === "index-log" ||
            (name.startsWith("index") && name.endsWith(".tmp"))
      )
        await fs.promises.rm(path.join(this.dir, name), { force: true }).catch(() => {})
    }
    // (the directory changed too: a reader keyed on the version lists the files again)
    this.version++
  }

  /** what every snapshot and log frame holds besides the nodes */
  private frameMeta(): Pick<LogFrame, "maxCounter" | "types" | "structures"> {
    return {
      maxCounter: this.maxCounter,
      types: this.types.slice(),
      structures: this.structures.map((s) => (Array.isArray(s) ? [...s] : s)),
    }
  }

  /** (segmented: the index log files of the earlier snapshot are removed after it is written) */
  private async writeSnapshot() {
    const ids = [...this.addresses.keys()]
    const snapshotId = newId()
    const body = {
      ...this.frameMeta(),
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
    if (this.segmented) {
      const main: SegmentedIndexMain = {
        version: SEG_FORMAT_VERSION,
        snapshotId,
        segments: this.segments.map(segmentRef),
        ...body,
      }
      // (the log continues from 1 for the new snapshot: taken before the first await, like the rest)
      this.logSeq = 0
      await this.writeIndex(SEG_MAGIC, SEG_FORMAT_VERSION, main, writer)
    } else {
      const main: IndexMain = {
        version: FORMAT_VERSION,
        snapshotId,
        dataId: this.dataId!,
        length: this.fileEnd,
        liveBytes: this.fileEnd - this.garbage,
        ...body,
      }
      await this.writeIndex(MAGIC, FORMAT_VERSION, main, writer)
      // (a log of an earlier snapshot is ignored anyway: removed to keep the directory small. A log
      // that cannot be removed (Windows: held open) is left, appendLog() replaces it)
      await retryAsync(() =>
        fs.promises.rm(path.join(this.dir, "index-log"), { force: true }),
      ).catch((e) => {
        if (process.platform !== "win32" || !isTransientFsError(e)) throw e
      })
    }
    this.snapshotId = snapshotId
    this.logEntries = 0
  }

  /** the index file */
  private async writeIndex(magic: string, version: number, main: object, writer: IndexWriter) {
    const codec = indexCodec()
    const mainBytes = Buffer.from(codec.pack(main))
    const writerBytes = Buffer.from(codec.pack(writer))
    await writeAtomic(
      path.join(this.dir, "index"),
      Buffer.concat([
        fileHead(magic, version, mainBytes.length),
        mainBytes,
        u32(writerBytes.length),
        writerBytes,
      ]),
    )
  }

  /** the changes since the last persist(), in the order replay() gives the same order of ids */
  private logEntriesSince(): LogEntry[] {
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
    return entries
  }

  /**
   * Segmented: the changes of this persist() as a new index log file (written to a temporary file
   * and renamed: a file is complete or missing). Earlier log files are not touched.
   */
  private async writeSegmentLog() {
    const entries = this.logEntriesSince()
    const frame: SegmentLogFrame = {
      segments: this.segments.map(segmentRef),
      ...this.frameMeta(),
      entries,
    }
    const bytes = Buffer.from(indexCodec().pack(frame))
    // (numbered before the first await: a persist() that starts meanwhile takes the next number)
    const seq = ++this.logSeq
    const file = path.join(this.dir, `index-log-${String(seq).padStart(6, "0")}-${this.snapshotId}`)
    await writeAtomic(
      file,
      Buffer.concat([fileHead(SEG_LOG_MAGIC, SEG_FORMAT_VERSION, bytes.length), bytes]),
    )
    this.logEntries += entries.length
  }

  private async appendLog() {
    const entries = this.logEntriesSince()
    const frame: LogFrame = {
      length: this.fileEnd,
      liveBytes: this.fileEnd - this.garbage,
      ...this.frameMeta(),
      entries,
    }
    const bytes = Buffer.from(indexCodec().pack(frame))
    const logFile = path.join(this.dir, "index-log")
    const id = Buffer.from(this.snapshotId!, "utf8")
    const header = Buffer.concat([fileHead(LOG_MAGIC, FORMAT_VERSION, id.length), id])
    // append only to the log of this snapshot (a log that could not be removed belongs to another
    // one: its frames would be ignored)
    if (logHeaderIs(logFile, header))
      await fs.promises.appendFile(logFile, Buffer.concat([u32(bytes.length), bytes]))
    // (retried on Windows: a removed log stays "delete pending" while a reader holds it open, on file
    // systems without POSIX delete semantics)
    else
      await retryAsync(() =>
        fs.promises.writeFile(logFile, Buffer.concat([header, u32(bytes.length), bytes])),
      )
    this.logEntries += entries.length
  }

  /**
   * A read-only view of the store's internal state, for inspection tools (e.g. a devtools panel).
   * Experimental: not covered by semver. Reading it changes nothing: it does not flush, encode or
   * use the node cache (`value()` reads a node without keeping it).
   */
  inspect(): LogFileInspection {
    const segments = this.segments.map(({ id, base, length, size, live }): LogFileSegmentInfo => ({
      id,
      base,
      length,
      size,
      live,
      current: this.current?.id === id,
    }))
    return {
      dir: this.dir,
      readonly: this.readonly,
      segmented: this.segmented,
      formatVersion: this.segmented ? SEG_FORMAT_VERSION : FORMAT_VERSION,
      version: this.version,
      dataId: this.dataId ?? null,
      snapshotId: this.snapshotId ?? null,
      fileEnd: this.segmented ? segments.reduce((n, s) => n + s.size, 0) : this.fileEnd,
      garbage: this.segmented ? segments.reduce((n, s) => n + s.size - s.live, 0) : this.garbage,
      segments,
      pendingWrites: this.pending.size,
      changed: this.changed.size,
      dirty: this.dirty,
      logEntries: this.logEntries,
      logFiles: this.segmented ? this.logSeq : 0,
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

  /** a file with records is open (segmented: a segment) */
  private get readable() {
    return this.segmented ? this.segments.length > 0 : this.dataFd !== undefined
  }

  private recordInfo(id: string): LogFileRecordInfo | undefined {
    const address = this.addresses.get(id)
    if (address === undefined) return undefined
    const pending = this.pending.get(id)
    if (address === PENDING)
      return {
        offset: null,
        typeIndex: this.typeIndexes.get(pending!.type) ?? null,
        file: null,
        fileOffset: null,
        size: null,
        header: null,
        pending: true,
      }
    const offset = offsetOf(address)
    let header: Header | null = null
    // (an address outside the files the index lists: no header)
    if (this.readable && this.headerFits(offset))
      header = { ...readHeader(this.readAt(offset, HEADER_BYTES)) }
    const segment = this.segmented
      ? this.segments.find((s) => offset >= s.base && offset < s.base + s.length)
      : undefined
    const file = this.segmented
      ? segment && `segment-${segment.id}`
      : this.dataId !== undefined && `data-${this.dataId}`
    return {
      offset,
      typeIndex: address % TYPE_SLOTS,
      file: file || null,
      fileOffset: file ? offset - (segment?.base ?? 0) : null,
      size: header ? recordSize(header) : null,
      header,
      pending: pending !== undefined,
    }
  }

  /** a record header at `offset` is in the bytes of one file (without throwing) */
  private headerFits(offset: number) {
    if (offset < 0) return false
    if (!this.segmented) return offset + HEADER_BYTES <= this.fileEnd
    const s = this.segments.find((s) => offset >= s.base && offset < s.base + s.length)
    return s !== undefined && offset + HEADER_BYTES <= s.base + s.length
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
  return ({ cacheDir, cacheLayout }: { cacheDir: string; cacheLayout?: CacheLayout }) =>
    new LogFileDataStore({ segmented: cacheLayout === "partitioned", ...options, cacheDir })
}
