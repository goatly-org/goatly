import fs from "node:fs"
import path from "node:path"

// What the files of a logfile store say before (or without) loading it: the index header, the
// data file the index names and its persisted length, the index log's frames and torn tail.
// Reads only, through "r" fds; the msgpack sections are peeked for a few top-level keys (format 3:
// `version`, `snapshotId`, `dataId` and `length` come first in the index's main section, `length`
// first in a log frame), never decoded as a whole.

const INDEX_MAGIC = "LGLOG"
const LOG_MAGIC = "LGLOGD"
/** bytes read for a peek (the keys come first; a longer read when they are not there) */
const PEEK = 4096

export interface IndexFacts {
  size: number
  /** starts with the index magic */
  magic: boolean
  /** the format version (null: no magic or too short) */
  version: number | null
  /** from the main section (null: unreadable, or of another format version) */
  snapshotId: string | null
  dataId: string | null
  length: number | null
}

export interface LogFacts {
  size: number
  magic: boolean
  version: number | null
  snapshotId: string | null
  /** the log belongs to the index's snapshot (its frames are replayed) */
  snapshotMatches: boolean
  /** complete frames (by their length prefixes) */
  frames: number
  /** the offset after the last complete frame (null: no frames are read: no magic, other version) */
  end: number | null
  /** bytes past `end`: a frame that was not completely written (ignored by load) */
  tornBytes: number
  /** the data length of the last complete frame */
  lastLength: number | null
}

export interface StoreFacts {
  dir: string
  /** null: no index file */
  index: IndexFacts | null
  /** null: no index-log file */
  log: LogFacts | null
  /** every data-* file, by name */
  dataFiles: { name: string; size: number }[]
  /** the data file the index names (`exists: false`: missing) */
  dataFile: { name: string; exists: boolean; size: number | null } | null
  /** the data length the persisted state covers: the last replayed frame's, or the index's */
  persistedLength: number | null
}

/** the facts of a store directory's files (never throws for unreadable or corrupt files) */
export function preflight(dir: string): StoreFacts {
  let names: string[] = []
  try {
    names = fs.readdirSync(dir)
  } catch {}
  const size = (name: string) => {
    try {
      const stat = fs.statSync(path.join(dir, name))
      return stat.isFile() ? stat.size : null
    } catch {
      return null
    }
  }
  const dataFiles = names
    .filter((n) => n.startsWith("data-"))
    .flatMap((name) => {
      const s = size(name)
      return s === null ? [] : [{ name, size: s }]
    })
    .sort((a, b) => a.name.localeCompare(b.name))
  const index = names.includes("index") ? readIndexFacts(path.join(dir, "index")) : null
  const log = names.includes("index-log")
    ? readLogFacts(path.join(dir, "index-log"), index?.snapshotId ?? null, index?.version ?? null)
    : null
  let dataFile: StoreFacts["dataFile"] = null
  if (index?.dataId) {
    const name = `data-${index.dataId}`
    const s = size(name)
    dataFile = { name, exists: s !== null, size: s }
  }
  const persistedLength =
    log?.snapshotMatches && log.lastLength !== null ? log.lastLength : (index?.length ?? null)
  return { dir, index, log, dataFiles, dataFile, persistedLength }
}

function withFd<T>(file: string, read: (fd: number, size: number) => T): T | null {
  let fd: number
  try {
    fd = fs.openSync(file, "r")
  } catch {
    return null
  }
  try {
    return read(fd, fs.fstatSync(fd).size)
  } catch {
    return null
  } finally {
    fs.closeSync(fd)
  }
}

function readAt(fd: number, position: number, length: number) {
  const buffer = Buffer.alloc(Math.max(0, length))
  const n = fs.readSync(fd, buffer, 0, buffer.length, position)
  return buffer.subarray(0, n)
}

function readIndexFacts(file: string): IndexFacts {
  const empty: IndexFacts = {
    size: 0,
    magic: false,
    version: null,
    snapshotId: null,
    dataId: null,
    length: null,
  }
  return (
    withFd(file, (fd, size) => {
      const facts = { ...empty, size }
      const head = readAt(fd, 0, INDEX_MAGIC.length + 8)
      facts.magic =
        head.toString("latin1", 0, INDEX_MAGIC.length) === INDEX_MAGIC &&
        head.toString("latin1", 0, LOG_MAGIC.length) !== LOG_MAGIC
      if (!facts.magic || head.length < INDEX_MAGIC.length + 4) return facts
      facts.version = head.readUInt32LE(INDEX_MAGIC.length)
      if (head.length < INDEX_MAGIC.length + 8) return facts
      const mainLength = head.readUInt32LE(INDEX_MAGIC.length + 4)
      const start = INDEX_MAGIC.length + 8
      if (start + mainLength > size) return facts
      const keys = ["snapshotId", "dataId", "length"]
      let fields = peekMap(readAt(fd, start, Math.min(mainLength, PEEK)), keys)
      if ((!fields || keys.some((k) => !(k in fields!))) && mainLength > PEEK)
        fields = peekMap(readAt(fd, start, mainLength), keys)
      if (!fields) return facts
      if (typeof fields.snapshotId === "string") facts.snapshotId = fields.snapshotId
      if (typeof fields.dataId === "string") facts.dataId = fields.dataId
      if (typeof fields.length === "number") facts.length = fields.length
      return facts
    }) ?? empty
  )
}

function readLogFacts(
  file: string,
  snapshotId: string | null,
  indexVersion: number | null,
): LogFacts {
  const empty: LogFacts = {
    size: 0,
    magic: false,
    version: null,
    snapshotId: null,
    snapshotMatches: false,
    frames: 0,
    end: null,
    tornBytes: 0,
    lastLength: null,
  }
  return (
    withFd(file, (fd, size) => {
      const facts = { ...empty, size }
      const head = readAt(fd, 0, LOG_MAGIC.length + 8)
      if (head.length < LOG_MAGIC.length + 8) return facts
      facts.magic = head.toString("latin1", 0, LOG_MAGIC.length) === LOG_MAGIC
      if (!facts.magic) return facts
      facts.version = head.readUInt32LE(LOG_MAGIC.length)
      const idLength = head.readUInt32LE(LOG_MAGIC.length + 4)
      let at = LOG_MAGIC.length + 8
      if (at + idLength > size) return facts
      facts.snapshotId = readAt(fd, at, idLength).toString("utf8")
      facts.snapshotMatches =
        facts.snapshotId === snapshotId && snapshotId !== null && facts.version === indexVersion
      at += idLength
      let last = -1
      const prefix = Buffer.alloc(4)
      while (at + 4 <= size) {
        if (fs.readSync(fd, prefix, 0, 4, at) < 4) break
        const length = prefix.readUInt32LE(0)
        if (at + 4 + length > size) break
        last = at + 4
        facts.frames++
        at += 4 + length
      }
      facts.end = at
      facts.tornBytes = size - at
      if (last >= 0) {
        const length = peekMap(readAt(fd, last, Math.min(PEEK, at - last)), ["length"])?.length
        if (typeof length === "number") facts.lastLength = length
      }
      return facts
    }) ?? empty
  )
}

// ---- a msgpack peek -----------------------------------------------------------------------------

/**
 * The string and number values of `keys` in the msgpack map at the start of `bytes`, read until
 * all are found (null: not a map, or cut before a value could be read).
 */
export function peekMap(
  bytes: Buffer,
  keys: readonly string[],
): Record<string, string | number | null> | null {
  try {
    let at = 0
    const type = bytes[at]!
    let count: number
    if (type >= 0x80 && type <= 0x8f) {
      count = type & 0x0f
      at += 1
    } else if (type === 0xde) {
      count = bytes.readUInt16BE(1)
      at += 3
    } else if (type === 0xdf) {
      count = bytes.readUInt32BE(1)
      at += 5
    } else return null
    const found: Record<string, string | number | null> = {}
    let missing = keys.length
    for (let i = 0; i < count && missing > 0; i++) {
      const key = readScalar(bytes, at)
      at = key.end
      if (typeof key.value === "string" && keys.includes(key.value) && !(key.value in found)) {
        const value = readScalar(bytes, at)
        found[key.value] = typeof value.value === "boolean" ? null : value.value
        missing--
      }
      at = skip(bytes, at)
    }
    return found
  } catch {
    return null
  }
}

/** a string, number or nil at `at` (other types: null), and where it ends */
function readScalar(
  b: Buffer,
  at: number,
): { value: string | number | boolean | null; end: number } {
  const t = b[at]
  if (t === undefined) throw new RangeError("cut")
  const str = (start: number, length: number) => {
    if (start + length > b.length) throw new RangeError("cut")
    return { value: b.toString("utf8", start, start + length), end: start + length }
  }
  if (t <= 0x7f) return { value: t, end: at + 1 }
  if (t >= 0xe0) return { value: t - 0x100, end: at + 1 }
  if (t >= 0xa0 && t <= 0xbf) return str(at + 1, t & 0x1f)
  switch (t) {
    case 0xd9:
      return str(at + 2, b.readUInt8(at + 1))
    case 0xda:
      return str(at + 3, b.readUInt16BE(at + 1))
    case 0xdb:
      return str(at + 5, b.readUInt32BE(at + 1))
    case 0xca:
      return { value: b.readFloatBE(at + 1), end: at + 5 }
    case 0xcb:
      return { value: b.readDoubleBE(at + 1), end: at + 9 }
    case 0xcc:
      return { value: b.readUInt8(at + 1), end: at + 2 }
    case 0xcd:
      return { value: b.readUInt16BE(at + 1), end: at + 3 }
    case 0xce:
      return { value: b.readUInt32BE(at + 1), end: at + 5 }
    case 0xcf:
      return { value: Number(b.readBigUInt64BE(at + 1)), end: at + 9 }
    case 0xd0:
      return { value: b.readInt8(at + 1), end: at + 2 }
    case 0xd1:
      return { value: b.readInt16BE(at + 1), end: at + 3 }
    case 0xd2:
      return { value: b.readInt32BE(at + 1), end: at + 5 }
    case 0xd3:
      return { value: Number(b.readBigInt64BE(at + 1)), end: at + 9 }
    case 0xc0:
      return { value: null, end: at + 1 }
    case 0xc2:
    case 0xc3:
      return { value: t === 0xc3, end: at + 1 }
  }
  return { value: null, end: skip(b, at) }
}

/** the offset after the msgpack value at `at` */
function skip(b: Buffer, at: number): number {
  // (an explicit stack: deep values do not recurse)
  let pending = 1
  while (pending > 0) {
    pending--
    const t = b[at]
    if (t === undefined) throw new RangeError("cut")
    let items = 0
    let length = 0
    let head = 1
    if (t <= 0x7f || t >= 0xe0 || t === 0xc0 || t === 0xc2 || t === 0xc3) head = 1
    else if (t >= 0x80 && t <= 0x8f) items = (t & 0x0f) * 2
    else if (t >= 0x90 && t <= 0x9f) items = t & 0x0f
    else if (t >= 0xa0 && t <= 0xbf) length = t & 0x1f
    else
      switch (t) {
        case 0xc4:
        case 0xd9:
          length = b.readUInt8(at + 1)
          head = 2
          break
        case 0xc5:
        case 0xda:
          length = b.readUInt16BE(at + 1)
          head = 3
          break
        case 0xc6:
        case 0xdb:
          length = b.readUInt32BE(at + 1)
          head = 5
          break
        // ext: length, type byte
        case 0xc7:
          length = b.readUInt8(at + 1) + 1
          head = 2
          break
        case 0xc8:
          length = b.readUInt16BE(at + 1) + 1
          head = 3
          break
        case 0xc9:
          length = b.readUInt32BE(at + 1) + 1
          head = 5
          break
        case 0xca:
          length = 4
          break
        case 0xcb:
          length = 8
          break
        case 0xcc:
        case 0xd0:
          length = 1
          break
        case 0xcd:
        case 0xd1:
          length = 2
          break
        case 0xce:
        case 0xd2:
          length = 4
          break
        case 0xcf:
        case 0xd3:
          length = 8
          break
        // fixext 1, 2, 4, 8, 16: type byte + data
        case 0xd4:
          length = 2
          break
        case 0xd5:
          length = 3
          break
        case 0xd6:
          length = 5
          break
        case 0xd7:
          length = 9
          break
        case 0xd8:
          length = 17
          break
        case 0xdc:
          items = b.readUInt16BE(at + 1)
          head = 3
          break
        case 0xdd:
          items = b.readUInt32BE(at + 1)
          head = 5
          break
        case 0xde:
          items = b.readUInt16BE(at + 1) * 2
          head = 3
          break
        case 0xdf:
          items = b.readUInt32BE(at + 1) * 2
          head = 5
          break
        default:
          throw new RangeError(`msgpack type 0x${t.toString(16)}`)
      }
    at += head + length
    if (at > b.length) throw new RangeError("cut")
    pending += items
  }
  return at
}
