import fs from "node:fs"
import path from "node:path"
import zlib from "node:zlib"
import { OpenError } from "./errors"

// A small extractor for .tar, .tar.gz/.tgz and .zip archives of a store (node:zlib, no
// dependencies). It writes only the files of a logfile store (and the cache's version and
// generation files), only regular files, only below `dest`, never over an existing file (wx), and
// at most `maxBytes`, MAX_FILES files and MAX_DIRS directories in all, with the members' mtimes;
// everything else is skipped and reported.

export interface ExtractResult {
  /** written files, relative to dest ("/"-separated) */
  files: { name: string; size: number }[]
  /** members not written, as named in the archive (cut to MAX_NAME), with the reason: the first
   * MAX_SKIPPED */
  skipped: { name: string; reason: string }[]
  /** the number of members not written, by reason (all of them) */
  skippedByReason: Record<string, number>
  /** bytes written */
  bytes: number
}

export interface ExtractOptions {
  /** cap on the bytes written (an archive that would write more is refused: ARCHIVE) */
  maxBytes: number
  /** cap on the members read (default MAX_MEMBERS) */
  maxMembers?: number
}

/** cap on a pax header or GNU long name */
const MAX_META = 64 * 1024
/** caps on the files and directories written, the members read, the skipped members kept */
export const MAX_FILES = 1_000
export const MAX_DIRS = 1_000
export const MAX_MEMBERS = 1_000_000
export const MAX_SKIPPED = 1_000
/** skipped names are kept up to this length */
const MAX_NAME = 256
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)(\..*)?$/i

/**
 * A member name as a safe relative path (platform separators), or null: empty, NUL, absolute, a
 * drive letter or UNC path, `..`, Windows-reserved names and characters, a trailing dot or space.
 */
export function safeRelative(name: string): string | null {
  if (!name || name.includes("\0")) return null
  const slashed = name.replace(/\\/g, "/")
  if (slashed.startsWith("/") || /^[a-zA-Z]:/.test(slashed)) return null
  const parts = slashed.split("/").filter((p) => p && p !== ".")
  if (!parts.length) return null
  for (const part of parts)
    if (
      part === ".." ||
      // oxlint-disable-next-line no-control-regex
      /[<>:"|?*\u0000-\u001f]/.test(part) ||
      WINDOWS_RESERVED.test(part) ||
      /[. ]$/.test(part)
    )
      return null
  return parts.join(path.sep)
}

/** the files written from an archive: a logfile store's, and the cache's version and generation */
export function isStoreFile(rel: string): boolean {
  const name = path.basename(rel)
  return (
    name === "index" ||
    name === "index-log" ||
    /^data-[0-9a-z][0-9a-z-]*$/i.test(name) ||
    name === "little-gatsby-cache.json" ||
    name === "nodes-generation"
  )
}

/** extracts the store files of a .tar, .tar.gz/.tgz or .zip archive into dest (created if needed) */
export async function extractArchive(
  file: string,
  dest: string,
  options: ExtractOptions,
): Promise<ExtractResult> {
  const archive = path.resolve(file)
  const out = new Output(path.resolve(dest), options.maxBytes, options.maxMembers ?? MAX_MEMBERS)
  fs.mkdirSync(dest, { recursive: true })
  try {
    const head = Buffer.alloc(4)
    const fd = fs.openSync(archive, "r")
    let n: number
    try {
      n = fs.readSync(fd, head, 0, 4, 0)
    } finally {
      fs.closeSync(fd)
    }
    if (n >= 4 && head.toString("latin1", 0, 2) === "PK" && (head[2] === 3 || head[2] === 5))
      await extractZip(archive, out)
    else await extractTar(archive, head[0] === 0x1f && head[1] === 0x8b, out)
  } catch (error) {
    if (error instanceof OpenError) throw error
    throw new OpenError("ARCHIVE", `${archive}: ${(error as Error).message}`, { cause: error })
  }
  return out.result
}

class Output {
  readonly result: ExtractResult = { files: [], skipped: [], skippedByReason: {}, bytes: 0 }
  private dirs = 0
  private members = 0

  constructor(
    private readonly dest: string,
    private readonly maxBytes: number,
    private readonly maxMembers: number,
  ) {}

  /** counts a member read (refuses an archive of more than maxMembers: ARCHIVE) */
  member() {
    if (++this.members > this.maxMembers)
      throw new OpenError("ARCHIVE", `the archive has more than ${this.maxMembers} members`)
  }

  skip(name: string, reason: string) {
    const counts = this.result.skippedByReason
    counts[reason] = (counts[reason] ?? 0) + 1
    if (this.result.skipped.length < MAX_SKIPPED)
      this.result.skipped.push({
        name: name.length > MAX_NAME ? `${name.slice(0, MAX_NAME)}…` : name,
        reason,
      })
  }

  /** skips a member that is not a store file (a SQLite node store is told apart) */
  skipOther(name: string, rel: string) {
    this.skip(
      name,
      path.basename(rel) === "nodes.sqlite" ? "SQLite node store" : "not a store file",
    )
  }

  /** refuses (ARCHIVE) a member that would take the total over the cap */
  reserve(size: number) {
    if (this.result.bytes + size > this.maxBytes)
      throw new OpenError("ARCHIVE", `the archive extracts to more than ${this.maxBytes} bytes`)
  }

  /** the open target of a member (null: skipped, reported) */
  open(name: string, rel: string): { fd: number; target: string } | null {
    const target = path.join(this.dest, rel)
    if (!target.startsWith(this.dest + path.sep)) {
      this.skip(name, "unsafe path")
      return null
    }
    // (each directory is made, or must be a directory: never a link to elsewhere)
    let dir = this.dest
    for (const part of rel.split(path.sep).slice(0, -1)) {
      dir = path.join(dir, part)
      let stat: fs.Stats | undefined
      try {
        stat = fs.lstatSync(dir)
      } catch {}
      if (!stat) {
        if (++this.dirs > MAX_DIRS)
          throw new OpenError(
            "ARCHIVE",
            `the archive extracts to more than ${MAX_DIRS} directories`,
          )
        fs.mkdirSync(dir)
      } else if (!stat.isDirectory()) {
        this.skip(name, "unsafe path (a link or file in the destination)")
        return null
      }
    }
    try {
      return { fd: fs.openSync(target, "wx", 0o600), target }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      this.skip(name, "duplicate (the first one is kept)")
      return null
    }
  }

  /**
   * writes a member's bytes, then its mtime (seconds; so that the newest store is told by the
   * archive's times, not the extraction's); a member over its declared size or the cap is removed
   * and refused
   */
  async write(
    name: string,
    rel: string,
    declared: number,
    chunks: AsyncIterable<Buffer>,
    mtime?: number,
  ): Promise<boolean> {
    this.reserve(declared)
    if (this.result.files.length >= MAX_FILES)
      throw new OpenError("ARCHIVE", `the archive holds more than ${MAX_FILES} store files`)
    const opened = this.open(name, rel)
    if (!opened) return false
    let size = 0
    try {
      for await (const chunk of chunks) {
        size += chunk.length
        if (size > declared) throw new Error(`${name}: more data than its declared size`)
        this.reserve(size)
        let at = 0
        while (at < chunk.length) at += fs.writeSync(opened.fd, chunk, at)
      }
      if (size !== declared) throw new Error(`${name}: ${size} bytes, ${declared} declared`)
      if (mtime !== undefined && Number.isFinite(mtime) && mtime > 0)
        try {
          fs.futimesSync(opened.fd, mtime, mtime)
        } catch {}
    } catch (error) {
      fs.closeSync(opened.fd)
      fs.rmSync(opened.target, { force: true })
      throw error
    }
    fs.closeSync(opened.fd)
    this.result.bytes += size
    this.result.files.push({ name: rel.split(path.sep).join("/"), size })
    return true
  }
}

/** exact reads from a stream of chunks */
class Reader {
  private chunks: Buffer[] = []
  private buffered = 0
  private ended = false
  offset = 0

  constructor(private readonly source: AsyncIterator<Buffer>) {}

  private async fill(n: number) {
    while (this.buffered < n && !this.ended) {
      const next = await this.source.next()
      if (next.done) this.ended = true
      else if (next.value.length) {
        this.chunks.push(next.value)
        this.buffered += next.value.length
      }
    }
  }

  /** the next chunk of at most n bytes (null: the end) */
  private async chunk(n: number): Promise<Buffer | null> {
    await this.fill(1)
    const first = this.chunks[0]
    if (!first) return null
    const part = first.length > n ? first.subarray(0, n) : first
    if (part === first) this.chunks.shift()
    else this.chunks[0] = first.subarray(n)
    this.buffered -= part.length
    this.offset += part.length
    return part
  }

  /** exactly n bytes; null at the end of the stream (throws when it ends inside them) */
  async take(n: number): Promise<Buffer | null> {
    await this.fill(n)
    if (this.buffered === 0 && this.ended) return null
    if (this.buffered < n) throw new Error("the archive is cut short")
    const parts: Buffer[] = []
    for (let left = n; left > 0;) {
      const part = (await this.chunk(left))!
      parts.push(part)
      left -= part.length
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts)
  }

  /** the next n bytes, in chunks */
  async *stream(n: number): AsyncGenerator<Buffer> {
    for (let left = n; left > 0;) {
      const part = await this.chunk(left)
      if (!part) throw new Error("the archive is cut short")
      left -= part.length
      yield part
    }
  }

  async skip(n: number) {
    for await (const _ of this.stream(n));
  }
}

function octal(field: Buffer): number {
  const text = field.toString("latin1").replace(/\0.*$/s, "").trim()
  if (!text) return 0
  if (!/^[0-7]+$/.test(text)) return NaN
  return parseInt(text, 8)
}

/** a size field: octal, or base-256 (GNU: the high bit set) */
function sizeField(field: Buffer): number {
  if (!(field[0]! & 0x80)) return octal(field)
  let value = field[0]! & 0x7f
  for (let i = 1; i < field.length; i++) value = value * 256 + field[i]!
  return value
}

function checksumOk(header: Buffer) {
  const stored = octal(header.subarray(148, 156))
  let unsigned = 0
  let signed = 0
  for (let i = 0; i < 512; i++) {
    const b = i >= 148 && i < 156 ? 0x20 : header[i]!
    unsigned += b
    signed += b > 127 ? b - 256 : b
  }
  return stored === unsigned || stored === signed
}

function parsePax(data: Buffer): Record<string, string> {
  const records: Record<string, string> = {}
  let at = 0
  while (at < data.length) {
    const space = data.indexOf(0x20, at)
    if (space < 0) break
    const length = parseInt(data.toString("latin1", at, space), 10)
    if (!(length > 0) || at + length > data.length) break
    const record = data.toString("utf8", space + 1, at + length - 1)
    const eq = record.indexOf("=")
    if (eq > 0) records[record.slice(0, eq)] = record.slice(eq + 1)
    at += length
  }
  return records
}

const TAR_TYPES: Record<string, string> = {
  "1": "hard link",
  "2": "symlink",
  "3": "character device",
  "4": "block device",
  "6": "fifo",
  S: "sparse file",
  V: "volume label",
  M: "multi-volume continuation",
}

async function extractTar(file: string, gzip: boolean, out: Output) {
  const input = fs.createReadStream(file)
  let stream: NodeJS.ReadableStream = input
  let gunzip: zlib.Gunzip | undefined
  if (gzip) {
    gunzip = zlib.createGunzip()
    input.on("error", (error) => gunzip!.destroy(error))
    stream = input.pipe(gunzip)
  }
  const reader = new Reader(stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>)
  try {
    let pax: Record<string, string> = {}
    let globalPax: Record<string, string> = {}
    let longName: string | null = null
    let headers = 0
    let zero = false
    while (true) {
      const at = reader.offset
      const header = await reader.take(512)
      if (!header) break
      // (two zero blocks end the archive: what follows is not read)
      if (header.every((b) => b === 0)) {
        if (zero) break
        zero = true
        continue
      }
      zero = false
      if (!checksumOk(header))
        throw new Error(
          headers ? `a corrupt tar header at byte ${at}` : "not a tar archive (or a corrupt one)",
        )
      headers++
      out.member()
      const field = (start: number, length: number) =>
        header.toString("utf8", start, start + length).replace(/\0.*$/s, "")
      const type = header[156] === 0 ? "0" : String.fromCharCode(header[156]!)
      const meta = { ...globalPax, ...pax }
      let size = sizeField(header.subarray(124, 136))
      if (meta.size !== undefined && /^\d+$/.test(meta.size)) size = Number(meta.size)
      if (!Number.isSafeInteger(size) || size < 0) throw new Error(`a bad size at byte ${at}`)
      const padding = (512 - (size % 512)) % 512
      if (type === "x" || type === "g" || type === "L") {
        if (size > MAX_META) throw new Error(`a tar header of ${size} bytes at byte ${at}`)
        const data = (await reader.take(size)) ?? Buffer.alloc(0)
        await reader.skip(padding)
        if (type === "x") pax = parsePax(data)
        else if (type === "g") globalPax = { ...globalPax, ...parsePax(data) }
        else longName = data.toString("utf8").replace(/\0.*$/s, "")
        continue
      }
      const prefix = header.toString("latin1", 257, 262) === "ustar" ? field(345, 155) : ""
      const mtime = /^\d+(\.\d+)?$/.test(meta.mtime ?? "")
        ? Number(meta.mtime)
        : octal(header.subarray(136, 148))
      const name = meta.path ?? longName ?? (prefix ? `${prefix}/` : "") + field(0, 100)
      pax = {}
      longName = null
      let written = false
      if (type === "K") {
        // (a GNU long link name: belongs to the next member)
      } else if (type === "5" || name.endsWith("/")) {
        // (directories are created for the files in them)
      } else if (type !== "0" && type !== "7") out.skip(name, TAR_TYPES[type] ?? `type ${type}`)
      else if (Object.keys(meta).some((k) => k.startsWith("GNU.sparse.")))
        out.skip(name, "sparse file")
      else {
        const rel = safeRelative(name)
        if (!rel) out.skip(name, "unsafe path")
        else if (!isStoreFile(rel)) out.skipOther(name, rel)
        else written = await out.write(name, rel, size, reader.stream(size), mtime)
      }
      await reader.skip((written ? 0 : size) + padding)
    }
  } finally {
    input.destroy()
    gunzip?.destroy()
  }
}

function readExact(fd: number, position: number, length: number) {
  const buffer = Buffer.alloc(length)
  let at = 0
  while (at < length) {
    const n = fs.readSync(fd, buffer, at, length - at, position + at)
    if (!n) throw new Error("the archive is cut short")
    at += n
  }
  return buffer
}

/** the bytes of a member: stored or deflated */
async function* memberData(
  file: string,
  start: number,
  size: number,
  method: number,
): AsyncGenerator<Buffer> {
  if (size === 0) return
  const input = fs.createReadStream(file, { start, end: start + size - 1 })
  let stream: NodeJS.ReadableStream = input
  let inflate: zlib.InflateRaw | undefined
  if (method === 8) {
    inflate = zlib.createInflateRaw()
    input.on("error", (error) => inflate!.destroy(error))
    stream = input.pipe(inflate)
  }
  try {
    for await (const chunk of stream) yield chunk as Buffer
  } finally {
    input.destroy()
    inflate?.destroy()
  }
}

/** a zip DOS date and time (local time) in seconds */
function dosTime(date: number, time: number): number {
  return (
    new Date(
      ((date >> 9) & 0x7f) + 1980,
      ((date >> 5) & 0xf) - 1,
      date & 0x1f,
      time >> 11,
      (time >> 5) & 0x3f,
      (time & 0x1f) * 2,
    ).getTime() / 1000
  )
}

const ZIP_KINDS: Record<number, string> = {
  0o120000: "symlink",
  0o020000: "character device",
  0o060000: "block device",
  0o010000: "fifo",
  0o140000: "socket",
}

async function extractZip(file: string, out: Output) {
  const fd = fs.openSync(file, "r")
  try {
    const size = fs.fstatSync(fd).size
    const tailLength = Math.min(size, 22 + 65535)
    const tail = readExact(fd, size - tailLength, tailLength)
    // (the end of central directory record: the last signature whose comment ends the file)
    let eocd = -1
    for (let at = tail.length - 22; at >= 0; at--)
      if (
        tail.readUInt32LE(at) === 0x06054b50 &&
        at + 22 + tail.readUInt16LE(at + 20) <= tail.length
      ) {
        eocd = at
        break
      }
    if (eocd < 0) throw new Error("not a zip archive (no end of central directory)")
    let count = tail.readUInt16LE(eocd + 10)
    let cdSize = tail.readUInt32LE(eocd + 12)
    let cdOffset = tail.readUInt32LE(eocd + 16)
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      if (eocd < 20 || tail.readUInt32LE(eocd - 20) !== 0x07064b50)
        throw new Error("a zip64 archive without its locator")
      const z = readExact(fd, Number(tail.readBigUInt64LE(eocd - 20 + 8)), 56)
      if (z.readUInt32LE(0) !== 0x06064b50) throw new Error("a corrupt zip64 end record")
      count = Number(z.readBigUInt64LE(32))
      cdSize = Number(z.readBigUInt64LE(40))
      cdOffset = Number(z.readBigUInt64LE(48))
    }
    if (cdOffset + cdSize > size) throw new Error("the central directory is past the end")
    const cd = readExact(fd, cdOffset, cdSize)
    let at = 0
    for (let i = 0; i < count; i++) {
      if (at + 46 > cd.length || cd.readUInt32LE(at) !== 0x02014b50)
        throw new Error("a corrupt central directory")
      const host = cd[at + 5]
      const flags = cd.readUInt16LE(at + 8)
      const method = cd.readUInt16LE(at + 10)
      let mtime = dosTime(cd.readUInt16LE(at + 14), cd.readUInt16LE(at + 12))
      let compressed = cd.readUInt32LE(at + 20)
      let uncompressed = cd.readUInt32LE(at + 24)
      const nameLength = cd.readUInt16LE(at + 28)
      const extraLength = cd.readUInt16LE(at + 30)
      const commentLength = cd.readUInt16LE(at + 32)
      const mode = host === 3 || host === 19 ? cd.readUInt32LE(at + 38) >>> 16 : 0
      let local = cd.readUInt32LE(at + 42)
      const name = cd.toString(flags & 0x800 ? "utf8" : "latin1", at + 46, at + 46 + nameLength)
      // (zip64 extra field: the 64-bit values of the fields that are 0xffffffff, in this order)
      const extraEnd = at + 46 + nameLength + extraLength
      for (let x = at + 46 + nameLength; x + 4 <= extraEnd;) {
        const id = cd.readUInt16LE(x)
        const length = cd.readUInt16LE(x + 2)
        if (id === 0x0001) {
          let p = x + 4
          if (uncompressed === 0xffffffff) {
            uncompressed = Number(cd.readBigUInt64LE(p))
            p += 8
          }
          if (compressed === 0xffffffff) {
            compressed = Number(cd.readBigUInt64LE(p))
            p += 8
          }
          if (local === 0xffffffff) local = Number(cd.readBigUInt64LE(p))
        } else if (id === 0x5455 && length >= 5 && x + 9 <= extraEnd && cd[x + 4]! & 1) {
          // (extended timestamp: the mtime in unix seconds)
          mtime = cd.readUInt32LE(x + 5)
        }
        x += 4 + length
      }
      at = extraEnd + commentLength
      out.member()
      const kind = ZIP_KINDS[mode & 0o170000]
      if (name.endsWith("/") || (mode & 0o170000) === 0o040000) continue
      if (kind) {
        out.skip(name, kind)
        continue
      }
      if (flags & 1) {
        out.skip(name, "encrypted")
        continue
      }
      const rel = safeRelative(name)
      if (!rel) {
        out.skip(name, "unsafe path")
        continue
      }
      if (!isStoreFile(rel)) {
        out.skipOther(name, rel)
        continue
      }
      if (method !== 0 && method !== 8) {
        out.skip(name, `compression method ${method}`)
        continue
      }
      const header = readExact(fd, local, 30)
      if (header.readUInt32LE(0) !== 0x04034b50) throw new Error(`a corrupt local header: ${name}`)
      const start = local + 30 + header.readUInt16LE(26) + header.readUInt16LE(28)
      if (start + compressed > size) throw new Error(`${name}: past the end of the archive`)
      await out.write(name, rel, uncompressed, memberData(file, start, compressed, method), mtime)
    }
  } finally {
    fs.closeSync(fd)
  }
}
