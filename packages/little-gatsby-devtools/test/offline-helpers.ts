import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import zlib from "node:zlib"
import { afterAll, expect } from "vitest"
import { LogFileDataStore } from "../../little-gatsby/src/node/datastore/logfile"
import type { Node } from "../../little-gatsby/src/node/types"
import { TEMP_PREFIX } from "../src/offline/temp"

// Helpers of the offline tests: stores written by core's writer, snapshots of their files, and
// test-only archive writers (tar, zip) including hostile ones.

/**
 * A temp root of a test file, removed after its tests (call it first: hooks after it run before):
 * `fresh(name)` is a new path below it, `tmpDir` a directory for the tools' temp dirs, `tempDirs()`
 * the ones left there.
 */
export function scratch(name: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `lg-devtools-test-${name}-`))
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
  const tmpDir = path.join(root, "tmp")
  fs.mkdirSync(tmpDir)
  let n = 0
  return {
    root,
    tmpDir,
    fresh: (base: string) => path.join(root, `${base}-${++n}`),
    tempDirs: () => fs.readdirSync(tmpDir).filter((f) => f.startsWith(TEMP_PREFIX)),
  }
}

export function testNode(
  id: string,
  type: string,
  data: Record<string, unknown> = {},
  parent: string | null = null,
  children: string[] = [],
): Node {
  return {
    id,
    parent,
    children,
    internal: { type, contentDigest: `digest-${id}`, owner: "test-plugin", counter: 1 },
    ...data,
  }
}

export interface MakeStoreOptions {
  /** persisted nodes `n0`…, of types A and B (default 300) */
  nodes?: number
  /** then a persisted index-log frame: updates of n0…n9 and a node `late` of type C (default true) */
  logFrame?: boolean
  /** then nodes `u0`… written to the data file and not persisted */
  unpersisted?: number
  /** bytes of an incompletely written frame appended to index-log */
  tornLog?: boolean
  /** leftover files of a crashed compaction / snapshot (data-old-deadbeef, index.123.tmp) */
  leftovers?: boolean
}

export interface MadeStore {
  dir: string
  /** ids of the persisted state */
  ids: string[]
  dataId: string
}

/** a logfile store written by core's writer (main thread) */
export async function makeStore(dir: string, options: MakeStoreOptions = {}): Promise<MadeStore> {
  const {
    nodes = 300,
    logFrame = true,
    unpersisted = 0,
    tornLog = false,
    leftovers = false,
  } = options
  const ds = new LogFileDataStore({ dir })
  await ds.load()
  const ids: string[] = []
  for (let i = 0; i < nodes; i++) {
    ds.setNode(
      testNode(`n${i}`, i % 2 ? "A" : "B", { i, body: "x".repeat(i % 50) }, i ? `n${i - 1}` : null),
    )
    ids.push(`n${i}`)
  }
  await ds.persist()
  if (logFrame) {
    for (let i = 0; i < Math.min(10, nodes); i++)
      ds.setNode(testNode(`n${i}`, i % 2 ? "A" : "B", { i, v: 2, deep: { i } }))
    ds.setNode(testNode("late", "C", { z: 1 }))
    ids.push("late")
    await ds.persist()
  }
  for (let i = 0; i < unpersisted; i++) ds.setNode(testNode(`u${i}`, "U", { fresh: i }))
  await ds.ready()
  const dataId = ds.inspect().dataId!
  ds.close()
  if (tornLog) fs.appendFileSync(path.join(dir, "index-log"), Buffer.from([0xff, 0, 0, 0, 1, 2, 3]))
  if (leftovers) {
    fs.writeFileSync(path.join(dir, "data-old-deadbeef"), "zz")
    fs.writeFileSync(path.join(dir, "index.123.tmp"), "tmp")
  }
  return { dir, ids, dataId }
}

/** a site with a store in .cache/data/logfile, the cache's version files and plugin-cache junk */
export async function makeSite(
  root: string,
  options: MakeStoreOptions & { version?: string; generation?: boolean } = {},
): Promise<MadeStore & { site: string; cache: string }> {
  const cache = path.join(root, ".cache")
  const made = await makeStore(path.join(cache, "data", "logfile"), options)
  fs.writeFileSync(
    path.join(cache, "little-gatsby-cache.json"),
    JSON.stringify({ cacheKey: "k", version: options.version ?? "9.8.7" }),
  )
  if (options.generation !== false)
    fs.writeFileSync(path.join(cache, "data", "nodes-generation"), "1")
  fs.mkdirSync(path.join(cache, "caches", "plugin-x"), { recursive: true })
  fs.writeFileSync(path.join(cache, "caches", "plugin-x", "blob.json"), "{}".repeat(1000))
  fs.writeFileSync(path.join(cache, "caches", "plugin-x", "data.bin"), "junk")
  fs.writeFileSync(path.join(cache, "caches.sqlite"), "SQLite format 3\0")
  return { ...made, site: root, cache }
}

export type Snapshot = Record<string, string>

/** every file and directory below `target` (or the file itself): size, mtime, ctime, sha256 */
export function snapshot(target: string): Snapshot {
  const out: Snapshot = {}
  const visit = (file: string, rel: string) => {
    const stat = fs.lstatSync(file)
    const times = `${stat.mtimeMs}/${stat.ctimeMs}`
    if (stat.isDirectory()) {
      out[`${rel}/`] = times
      for (const name of fs.readdirSync(file).sort())
        visit(path.join(file, name), rel ? `${rel}/${name}` : name)
    } else if (stat.isFile()) {
      const hash = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")
      out[rel] = `${stat.size}/${times}/${hash}`
    } else out[rel] = `other/${times}`
  }
  visit(target, "")
  return out
}

/** asserts that nothing below `target` changed since `before` */
export function expectUnchanged(before: Snapshot, target: string): void {
  expect(snapshot(target)).toEqual(before)
}

export interface Member {
  name: string
  data?: Buffer | string
  /**
   * tar: "0" file, "1" hard link, "2" symlink, "3"/"4" devices, "5" directory, "6" fifo; "L" a GNU
   * long name, "x" a pax header (their data: the name or records)
   */
  type?: string
  linkname?: string
  /** unix mode (zip: symlinks and devices are told by it) */
  mode?: number
  /** modification time in unix seconds (default: now) */
  mtime?: number
}

/** the members of a directory (directories first, then their files), named with `prefix` */
export function membersOf(dir: string, prefix = ""): Member[] {
  const out: Member[] = []
  const visit = (current: string, rel: string) => {
    for (const entry of fs
      .readdirSync(current, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const name = `${rel}${entry.name}`
      const file = path.join(current, entry.name)
      if (entry.isDirectory()) {
        out.push({ name: `${name}/`, type: "5", mode: 0o40755 })
        visit(file, `${name}/`)
      } else if (entry.isFile()) out.push({ name, data: fs.readFileSync(file), mode: 0o100644 })
    }
  }
  visit(dir, prefix)
  return out
}

/** tar types whose data follows the header */
const DATA_TYPES = new Set(["0", "7", "L", "K", "x", "g"])

function tarHeader(
  name: string,
  size: number,
  type: string,
  linkname = "",
  mtime = Math.floor(Date.now() / 1000),
) {
  const h = Buffer.alloc(512)
  h.write(name, 0, 100, "utf8")
  h.write("0000644\0", 100, "latin1")
  h.write("0000000\0", 108, "latin1")
  h.write("0000000\0", 116, "latin1")
  h.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "latin1")
  h.write(`${mtime.toString(8).padStart(11, "0")}\0`, 136, "latin1")
  h.write(type, 156, "latin1")
  h.write(linkname, 157, 100, "utf8")
  h.write("ustar\0", 257, "latin1")
  h.write("00", 263, "latin1")
  h.fill(0x20, 148, 156)
  let sum = 0
  for (const b of h) sum += b
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1")
  return h
}

const pad512 = (data: Buffer) =>
  Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)])

/** a tar archive (names up to 100 bytes) */
export function packTar(members: Member[]): Buffer {
  const blocks: Buffer[] = []
  for (const m of members) {
    const data = Buffer.from(m.data ?? "")
    const type = m.type ?? "0"
    const carries = DATA_TYPES.has(type)
    blocks.push(tarHeader(m.name, carries ? data.length : 0, type, m.linkname, m.mtime))
    if (carries) blocks.push(pad512(data))
  }
  blocks.push(Buffer.alloc(1024))
  return Buffer.concat(blocks)
}

export const packTgz = (members: Member[]) => zlib.gzipSync(packTar(members))

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

function crc32(data: Buffer) {
  let c = 0xffffffff
  for (const b of data) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

export interface ZipOptions {
  /** 0: stored, 8: deflated (default) */
  method?: number
  /** zip64 records (sizes and offsets in the extra field and the zip64 end record) */
  zip64?: boolean
  /** per member: general purpose flags, a method or a declared size other than the real one */
  override?: (m: Member) => { flags?: number; method?: number; size?: number } | undefined
}

/** a zip DOS date and time (local time) of unix seconds: [time, date] */
function dosDateTime(seconds: number): [number, number] {
  const d = new Date(seconds * 1000)
  return [
    (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  ]
}

/** a zip archive */
export function packZip(members: Member[], options: ZipOptions = {}): Buffer {
  const locals: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const m of members) {
    const raw = Buffer.from(m.data ?? "")
    const o = options.override?.(m) ?? {}
    const method = o.method ?? (m.name.endsWith("/") ? 0 : (options.method ?? 8))
    const data = method === 8 ? zlib.deflateRawSync(raw) : raw
    const flags = 0x800 | (o.flags ?? 0)
    const name = Buffer.from(m.name)
    const usize = o.size ?? raw.length
    const z64 = options.zip64 === true
    const extra = z64 ? Buffer.alloc(4 + 24) : Buffer.alloc(0)
    if (z64) {
      extra.writeUInt16LE(1, 0)
      extra.writeUInt16LE(24, 2)
      extra.writeBigUInt64LE(BigInt(usize), 4)
      extra.writeBigUInt64LE(BigInt(data.length), 12)
      extra.writeBigUInt64LE(BigInt(offset), 20)
    }
    const [time, date] = dosDateTime(m.mtime ?? Math.floor(Date.now() / 1000))
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(z64 ? 45 : 20, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc32(raw), 14)
    local.writeUInt32LE(z64 ? 0xffffffff : data.length, 18)
    local.writeUInt32LE(z64 ? 0xffffffff : usize, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(extra.length, 28)
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE((3 << 8) | 45, 4)
    cd.writeUInt16LE(z64 ? 45 : 20, 6)
    cd.writeUInt16LE(flags, 8)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt16LE(time, 12)
    cd.writeUInt16LE(date, 14)
    cd.writeUInt32LE(crc32(raw), 16)
    cd.writeUInt32LE(z64 ? 0xffffffff : data.length, 20)
    cd.writeUInt32LE(z64 ? 0xffffffff : usize, 24)
    cd.writeUInt16LE(name.length, 28)
    cd.writeUInt16LE(extra.length, 30)
    cd.writeUInt32LE(((m.mode ?? 0o100644) << 16) >>> 0, 38)
    cd.writeUInt32LE(z64 ? 0xffffffff : offset, 42)
    locals.push(local, name, extra, data)
    central.push(cd, name, extra)
    offset += local.length + name.length + extra.length + data.length
  }
  const cdBytes = Buffer.concat(central)
  const tail: Buffer[] = []
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  if (options.zip64) {
    const z = Buffer.alloc(56)
    z.writeUInt32LE(0x06064b50, 0)
    z.writeBigUInt64LE(44n, 4)
    z.writeUInt16LE(45, 12)
    z.writeUInt16LE(45, 14)
    z.writeBigUInt64LE(BigInt(members.length), 24)
    z.writeBigUInt64LE(BigInt(members.length), 32)
    z.writeBigUInt64LE(BigInt(cdBytes.length), 40)
    z.writeBigUInt64LE(BigInt(offset), 48)
    const locator = Buffer.alloc(20)
    locator.writeUInt32LE(0x07064b50, 0)
    locator.writeBigUInt64LE(BigInt(offset + cdBytes.length), 8)
    locator.writeUInt32LE(1, 16)
    tail.push(z, locator)
    eocd.writeUInt16LE(0xffff, 8)
    eocd.writeUInt16LE(0xffff, 10)
    eocd.writeUInt32LE(0xffffffff, 12)
    eocd.writeUInt32LE(0xffffffff, 16)
  } else {
    eocd.writeUInt16LE(members.length, 8)
    eocd.writeUInt16LE(members.length, 10)
    eocd.writeUInt32LE(cdBytes.length, 12)
    eocd.writeUInt32LE(offset, 16)
  }
  return Buffer.concat([...locals, cdBytes, ...tail, eocd])
}

/** store-named members that must never be written: escapes, links, devices */
export function evilMembers(): Member[] {
  return [
    { name: "../index", data: "LGLOG escape" },
    { name: "a/../../index-log", data: "escape" },
    { name: "/tmp/abs/index", data: "absolute" },
    { name: "C:/data-abc", data: "drive" },
    { name: "..\\data-def", data: "backslash escape" },
    { name: "con/index", data: "reserved" },
    { name: "bad\u0001/index", data: "control" },
    { name: "lnk", type: "2", linkname: "/tmp", mode: 0o120777, data: "/tmp" },
    { name: "hard/index", type: "1", linkname: "/etc/passwd" },
    { name: "dev/data-x", type: "3", mode: 0o020644 },
    { name: "fifo/index", type: "6", mode: 0o010644 },
  ]
}

/** a tar with every evil member (and one fine store file: ok/index-log) */
export function evilTar(): Buffer {
  return packTar([...evilMembers(), { name: "ok/index-log", data: "fine" }])
}

/** a zip with the evil members that zip can hold (links and devices by mode), encrypted, method 12 */
export function evilZip(): Buffer {
  const members = [
    ...evilMembers().filter((m) => m.type !== "1"),
    { name: "secret/index", data: "encrypted" },
    { name: "bz/index", data: "bzip2" },
    { name: "ok/index-log", data: "fine" },
  ]
  return packZip(members, {
    method: 0,
    override: (m) =>
      m.name === "secret/index" ? { flags: 1 } : m.name === "bz/index" ? { method: 12 } : undefined,
  })
}

/** every file and directory below `dir`, relative ("/"-separated) */
export function listTree(dir: string): string[] {
  const out: string[] = []
  const visit = (current: string, rel: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const name = rel ? `${rel}/${entry.name}` : entry.name
      out.push(entry.isDirectory() ? `${name}/` : name)
      if (entry.isDirectory()) visit(path.join(current, entry.name), name)
    }
  }
  visit(dir, "")
  return out.sort()
}
