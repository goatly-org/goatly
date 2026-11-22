import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import zlib from "node:zlib"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { OpenError } from "../src/offline/errors"
import { extractArchive, isStoreFile, safeRelative } from "../src/offline/extract"
import { makeTempDir, removeTempDir, sweepStale, TEMP_PREFIX } from "../src/offline/temp"
import {
  evilMembers,
  evilTar,
  evilZip,
  expectUnchanged,
  listTree,
  makeSite,
  type MadeStore,
  membersOf,
  packTar,
  packTgz,
  packZip,
  snapshot,
  tempRoot,
} from "./offline-helpers"

const root = tempRoot("extract")
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
let n = 0
const fresh = (name: string) => path.join(root, `${name}-${++n}`)
const BIG = 1024 ** 3
const has = (cmd: string, args: string[]) => spawnSync(cmd, args).status === 0
const hasTar = has("tar", ["--version"])
const hasZip = has("zip", ["-v"])
const hasPython = has("python3", ["--version"])

function writeArchive(name: string, bytes: Buffer) {
  const file = fresh(name)
  fs.writeFileSync(file, bytes)
  return file
}

async function expectArchiveError(promise: Promise<unknown>, message: RegExp) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(OpenError)
  expect((error as OpenError).code).toBe("ARCHIVE")
  expect((error as Error).message).toMatch(message)
}

let site: MadeStore & { site: string; cache: string }
/** the store files of the site's .cache, as extracted (relative to the archive root) */
let expected: string[]

beforeAll(async () => {
  site = await makeSite(fresh("site"), { nodes: 200, unpersisted: 5, leftovers: true })
  expected = [
    ".cache/data/logfile/data-old-deadbeef",
    `.cache/data/logfile/data-${site.dataId}`,
    ".cache/data/logfile/index",
    ".cache/data/logfile/index-log",
    ".cache/little-gatsby-cache.json",
    ".cache/data/nodes-generation",
  ].sort()
})

describe("safeRelative and isStoreFile", () => {
  it("accepts relative member paths", () => {
    expect(safeRelative("a/b/index")).toBe(path.join("a", "b", "index"))
    expect(safeRelative("./.cache/data/logfile/index")).toBe(
      path.join(".cache", "data", "logfile", "index"),
    )
    expect(safeRelative("a\\b")).toBe(path.join("a", "b"))
    expect(safeRelative("a//b/")).toBe(path.join("a", "b"))
  })

  it("refuses escapes, absolute paths, drives, NUL, reserved names and characters", () => {
    for (const name of [
      "",
      ".",
      "./",
      "..",
      "../x",
      "a/../../x",
      "a/..",
      "/etc/passwd",
      "\\\\server\\share\\x",
      "C:/x",
      "c:x",
      "a\0b",
      "con",
      "a/NUL.txt",
      "lpt1/x",
      "a/b:c",
      "a/b?",
      "a/b*",
      'a/"b"',
      "a/b<",
      "a/b|c",
      "trailing./x",
      "space /x",
      "ctl\u001f",
    ])
      expect(safeRelative(name), JSON.stringify(name)).toBeNull()
  })

  it("keeps only the files of a logfile store and the cache's version files", () => {
    for (const name of [
      "index",
      "a/index-log",
      "x/data-mn3k2x-1a2b3c4d",
      "data-old-deadbeef",
      ".cache/little-gatsby-cache.json",
      ".cache/data/nodes-generation",
    ])
      expect(isStoreFile(name), name).toBe(true)
    for (const name of [
      "index.123.tmp",
      "index.js",
      "nodes.sqlite",
      "nodes.sqlite-wal",
      "caches.sqlite",
      "data-x.json",
      "data-",
      "data",
      "blob.json",
    ])
      expect(isStoreFile(name), name).toBe(false)
  })
})

describe("extractArchive", () => {
  const archives: [string, () => Buffer][] = [
    [".tgz", () => packTgz(membersOf(site.site))],
    [".tar", () => packTar(membersOf(site.site))],
    [".zip (deflated)", () => packZip(membersOf(site.site))],
    [".zip (stored)", () => packZip(membersOf(site.site), { method: 0 })],
    [".zip (zip64)", () => packZip(membersOf(site.site), { zip64: true })],
  ]

  it.each(archives)("extracts only the store files of a %s of a site", async (_, pack) => {
    const before = snapshot(site.site)
    const file = writeArchive("site", pack())
    const archiveBefore = snapshot(file)
    const dest = fresh("dest")
    const result = await extractArchive(file, dest, { maxBytes: BIG })
    expect(result.files.map((f) => f.name).sort()).toEqual(expected)
    expect(listTree(dest).filter((f) => !f.endsWith("/"))).toEqual(expected)
    for (const f of result.files) {
      const original = fs.readFileSync(path.join(site.site, f.name))
      expect(fs.readFileSync(path.join(dest, f.name)).equals(original), f.name).toBe(true)
      expect(f.size).toBe(original.length)
    }
    expect(result.bytes).toBe(result.files.reduce((s, f) => s + f.size, 0))
    const skipped = result.skipped.map((s) => s.name).sort()
    expect(skipped).toEqual(
      expect.arrayContaining([
        ".cache/caches.sqlite",
        ".cache/caches/plugin-x/blob.json",
        ".cache/caches/plugin-x/data.bin",
        ".cache/data/logfile/index.123.tmp",
      ]),
    )
    expect(new Set(result.skipped.map((s) => s.reason))).toEqual(new Set(["not a store file"]))
    // (no directory members reported)
    expect(skipped.some((s) => s.endsWith("/"))).toBe(false)
    expectUnchanged(before, site.site)
    expectUnchanged(archiveBefore, file)
  })

  it.skipIf(!hasTar).each(["gnu", "pax", "ustar"])(
    "reads a .tgz made by the tar tool (%s format, long names)",
    async (format) => {
      const box = fresh("box")
      // (ustar: a prefix of up to 155 bytes and a name of up to 100)
      const length = format === "ustar" ? 60 : 90
      const deep = path.join(box, "l".repeat(length), "m".repeat(length))
      fs.mkdirSync(deep, { recursive: true })
      fs.cpSync(site.cache, path.join(deep, ".cache"), { recursive: true })
      const file = fresh("tool.tgz")
      const run = spawnSync("tar", [`--format=${format}`, "-czf", file, "-C", box, "."])
      expect(run.status, run.stderr.toString()).toBe(0)
      const dest = fresh("dest")
      const result = await extractArchive(file, dest, { maxBytes: BIG })
      const rel = path.relative(box, deep).split(path.sep).join("/")
      expect(result.files.map((f) => f.name).sort()).toEqual(expected.map((f) => `${rel}/${f}`))
    },
  )

  it.skipIf(!hasZip)("reads a .zip made by the zip tool (and skips its symlinks)", async () => {
    const box = fresh("box")
    fs.cpSync(site.cache, path.join(box, ".cache"), { recursive: true })
    fs.symlinkSync("/etc/passwd", path.join(box, ".cache", "data", "logfile", "data-link-1"))
    const file = `${fresh("tool")}.zip`
    expect(spawnSync("zip", ["-qry", file, "."], { cwd: box }).status).toBe(0)
    const dest = fresh("dest")
    const result = await extractArchive(file, dest, { maxBytes: BIG })
    expect(result.files.map((f) => f.name).sort()).toEqual(expected)
    expect(result.skipped).toContainEqual({
      name: ".cache/data/logfile/data-link-1",
      reason: "symlink",
    })
  })

  it.skipIf(!hasPython)("reads a zip64 .zip made by Python's zipfile", async () => {
    const file = `${fresh("py64")}.zip`
    const script = [
      "import sys, zipfile",
      "with zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as z:",
      "  for name in ['s/index', 's/index-log', 's/data-ab-12']:",
      "    with z.open(name, 'w', force_zip64=True) as f: f.write((name * 1000).encode())",
    ].join("\n")
    expect(spawnSync("python3", ["-I", "-c", script, file]).status).toBe(0)
    const dest = fresh("dest")
    const result = await extractArchive(file, dest, { maxBytes: BIG })
    expect(result.files).toEqual(
      ["s/index", "s/index-log", "s/data-ab-12"].map((name) => ({
        name,
        size: name.length * 1000,
      })),
    )
    expect(fs.readFileSync(path.join(dest, "s", "index"), "utf8")).toBe("s/index".repeat(1000))
  })

  it.each(["gnu", "pax", "ustar"] as const)("reads %s long names in tars", async (long) => {
    const deep = `${"d".repeat(60)}/${"e".repeat(60)}/${"f".repeat(60)}`
    const file = writeArchive(
      "long",
      packTgz(
        [
          { name: `${deep}/index`, data: "LGLOG-long" },
          { name: `${deep}/skipped.txt`, data: "no" },
        ],
        long,
      ),
    )
    const dest = fresh("dest")
    const result = await extractArchive(file, dest, { maxBytes: BIG })
    expect(result.files).toEqual([{ name: `${deep}/index`, size: 10 }])
    expect(fs.readFileSync(path.join(dest, deep, "index"), "utf8")).toBe("LGLOG-long")
    expect(result.skipped).toEqual([{ name: `${deep}/skipped.txt`, reason: "not a store file" }])
  })

  it("reads base-256 sizes, pax sizes and global pax headers", async () => {
    const data = Buffer.from("x".repeat(700))
    const tar = packTar([{ name: "index", data }])
    // (the size field in base-256)
    tar.fill(0, 124, 136)
    tar[124] = 0x80
    tar.writeUInt32BE(data.length, 132)
    tar.fill(0x20, 148, 156)
    let sum = 0
    for (let i = 0; i < 512; i++) sum += tar[i]!
    tar.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1")
    const dest = fresh("dest")
    const result = await extractArchive(writeArchive("b256", tar), dest, { maxBytes: BIG })
    expect(result.files).toEqual([{ name: "index", size: 700 }])
    expect(fs.readFileSync(path.join(dest, "index")).equals(data)).toBe(true)
  })

  it("never writes outside dest or a link, device or unsafe member of an evil tar", async () => {
    const box = fresh("box")
    fs.mkdirSync(box)
    const dest = path.join(box, "dest")
    const result = await extractArchive(writeArchive("evil", evilTar()), dest, { maxBytes: BIG })
    expect(listTree(box)).toEqual(["dest/", "dest/ok/", "dest/ok/index-log"])
    expect(result.files).toEqual([{ name: "ok/index-log", size: 4 }])
    const reasons = Object.fromEntries(result.skipped.map((s) => [s.name, s.reason]))
    expect(reasons).toEqual({
      "../index": "unsafe path",
      "a/../../index-log": "unsafe path",
      "/tmp/abs/index": "unsafe path",
      "C:/data-abc": "unsafe path",
      "..\\data-def": "unsafe path",
      "con/index": "unsafe path",
      "bad\u0001/index": "unsafe path",
      lnk: "symlink",
      "hard/index": "hard link",
      "dev/data-x": "character device",
      "fifo/index": "fifo",
    })
    expect(fs.existsSync(path.join(root, "index"))).toBe(false)
    expect(fs.existsSync("/tmp/abs/index")).toBe(false)
  })

  it("never writes outside dest or a link, device, encrypted or unsafe member of an evil zip", async () => {
    const box = fresh("box")
    fs.mkdirSync(box)
    const dest = path.join(box, "dest")
    const result = await extractArchive(writeArchive("evil", evilZip()), dest, { maxBytes: BIG })
    expect(listTree(box)).toEqual(["dest/", "dest/ok/", "dest/ok/index-log"])
    expect(result.files).toEqual([{ name: "ok/index-log", size: 4 }])
    const reasons = Object.fromEntries(result.skipped.map((s) => [s.name, s.reason]))
    expect(reasons).toEqual({
      "../index": "unsafe path",
      "a/../../index-log": "unsafe path",
      "/tmp/abs/index": "unsafe path",
      "C:/data-abc": "unsafe path",
      "..\\data-def": "unsafe path",
      "con/index": "unsafe path",
      "bad\u0001/index": "unsafe path",
      lnk: "symlink",
      "dev/data-x": "character device",
      "fifo/index": "fifo",
      "secret/index": "encrypted",
      "bz/index": "compression method 12",
    })
    expect(evilMembers().length).toBe(11)
  })

  it("never writes through a link that exists in dest", async () => {
    const box = fresh("box")
    const dest = path.join(box, "dest")
    const outside = path.join(box, "outside")
    fs.mkdirSync(dest, { recursive: true })
    fs.mkdirSync(outside)
    fs.symlinkSync(outside, path.join(dest, "a"))
    fs.writeFileSync(path.join(outside, "index-log"), "kept")
    fs.symlinkSync(path.join(outside, "index-log"), path.join(dest, "index-log"))
    const file = writeArchive(
      "links",
      packTar([
        { name: "a/index", data: "through a link" },
        { name: "a/b/index", data: "below a link" },
        { name: "index-log", data: "over a link" },
      ]),
    )
    const result = await extractArchive(file, dest, { maxBytes: BIG })
    expect(result.files).toEqual([])
    expect(result.skipped).toEqual([
      { name: "a/index", reason: "unsafe path (a link or file in the destination)" },
      { name: "a/b/index", reason: "unsafe path (a link or file in the destination)" },
      { name: "index-log", reason: "duplicate (the first one is kept)" },
    ])
    expect(fs.readdirSync(outside)).toEqual(["index-log"])
    expect(fs.readFileSync(path.join(outside, "index-log"), "utf8")).toBe("kept")
  })

  it("keeps the first of duplicate members", async () => {
    const dest = fresh("dest")
    const file = writeArchive(
      "dup",
      packTar([
        { name: "index", data: "first" },
        { name: "index", data: "second!" },
        { name: "index-log", data: "after" },
      ]),
    )
    const result = await extractArchive(file, dest, { maxBytes: BIG })
    expect(result.files).toEqual([
      { name: "index", size: 5 },
      { name: "index-log", size: 5 },
    ])
    expect(result.skipped).toEqual([{ name: "index", reason: "duplicate (the first one is kept)" }])
    expect(fs.readFileSync(path.join(dest, "index"), "utf8")).toBe("first")
  })

  it("refuses archives over the size cap (ARCHIVE) and leaves no partial file", async () => {
    const big = Buffer.alloc(2 * 1024 * 1024)
    for (const [name, bytes] of [
      [
        "bomb.tgz",
        packTgz([
          { name: "small/index", data: "ok" },
          { name: "data-a-1", data: big },
        ]),
      ],
      [
        "bomb.zip",
        packZip([
          { name: "small/index", data: "ok" },
          { name: "data-a-1", data: big },
        ]),
      ],
    ] as const) {
      const dest = fresh("dest")
      await expectArchiveError(
        extractArchive(writeArchive(name, bytes), dest, { maxBytes: 1024 * 1024 }),
        /more than 1048576 bytes/,
      )
      expect(listTree(dest)).toEqual(["small/", "small/index"])
    }
  })

  it("refuses a zip member that inflates to more than declared and removes it", async () => {
    const dest = fresh("dest")
    const file = writeArchive(
      "liar",
      packZip([{ name: "index", data: Buffer.alloc(100_000) }], {
        override: () => ({ size: 1000 }),
      }),
    )
    await expectArchiveError(
      extractArchive(file, dest, { maxBytes: BIG }),
      /more data than its declared size/,
    )
    expect(listTree(dest)).toEqual([])
  })

  it("refuses corrupt and cut archives (ARCHIVE)", async () => {
    const tar = packTar([{ name: "index", data: Buffer.alloc(5000, 1) }])
    const zip = packZip([{ name: "index", data: Buffer.alloc(5000, 1) }])
    const cases: [string, Buffer, RegExp][] = [
      ["not.tar", Buffer.alloc(1024, 7), /not a tar archive/],
      ["cut.tar", tar.subarray(0, 2048), /cut short/],
      ["cut.tgz", zlib.gzipSync(tar).subarray(0, 40), /end of file|cut short/i],
      ["bad.tgz", Buffer.concat([Buffer.from([0x1f, 0x8b]), Buffer.alloc(100, 9)]), /./],
      ["cut.zip", zip.subarray(0, 60), /not a zip archive/],
      ["nocd.zip", Buffer.concat([zip.subarray(0, 30), Buffer.alloc(30)]), /not a zip archive/],
    ]
    const corruptCd = Buffer.from(zip)
    corruptCd.writeUInt32LE(0xdeadbeef, corruptCd.length - 22 - 46 - 5)
    cases.push(["badcd.zip", corruptCd, /corrupt central directory/])
    for (const [name, bytes, message] of cases)
      await expectArchiveError(
        extractArchive(writeArchive(name, bytes), fresh("dest"), { maxBytes: BIG }),
        message,
      )
  })
})

describe("temp dirs", () => {
  it("makes private dirs with an owner file and removes only those", () => {
    const base = fresh("tmp")
    fs.mkdirSync(base)
    const dir = makeTempDir(base)
    expect(path.basename(dir).startsWith(TEMP_PREFIX)).toBe(true)
    const owner = JSON.parse(fs.readFileSync(path.join(dir, ".owner"), "utf8"))
    expect(owner).toEqual({ pid: process.pid, startedAt: expect.any(Number) })
    expect(fs.statSync(path.join(dir, ".owner")).mode & 0o777).toBe(0o600)
    fs.mkdirSync(path.join(dir, "x"))
    expect(removeTempDir(dir)).toBe(true)
    expect(fs.existsSync(dir)).toBe(false)
    // (not made by makeTempDir: left alone)
    const other = path.join(base, `${TEMP_PREFIX}foreign`)
    fs.mkdirSync(other)
    const notOurs = path.join(base, "plain")
    fs.mkdirSync(notOurs)
    fs.writeFileSync(path.join(notOurs, ".owner"), JSON.stringify(owner))
    expect(removeTempDir(other)).toBe(false)
    expect(removeTempDir(notOurs)).toBe(false)
    expect(fs.readdirSync(base).sort()).toEqual([`${TEMP_PREFIX}foreign`, "plain"])
  })

  it("sweeps the stale temp dirs of processes that are gone, and nothing else", () => {
    const base = fresh("tmp")
    fs.mkdirSync(base)
    const hour = 60 * 60 * 1000
    const now = Date.now()
    // (no such process: above the pid limit)
    const dead = 2 ** 31 - 2
    const make = (name: string, owner: unknown) => {
      const dir = path.join(base, name)
      fs.mkdirSync(dir)
      if (owner !== undefined)
        fs.writeFileSync(
          path.join(dir, ".owner"),
          typeof owner === "string" ? owner : JSON.stringify(owner),
        )
      fs.writeFileSync(path.join(dir, "index"), "x")
      return dir
    }
    const stale = make(`${TEMP_PREFIX}stale`, { pid: dead, startedAt: now - 2 * hour })
    make(`${TEMP_PREFIX}recent`, { pid: dead, startedAt: now - 10_000 })
    make(`${TEMP_PREFIX}alive`, { pid: process.ppid, startedAt: now - 2 * hour })
    make(`${TEMP_PREFIX}mine`, { pid: process.pid, startedAt: now - 2 * hour })
    make(`${TEMP_PREFIX}no-owner`, undefined)
    make(`${TEMP_PREFIX}bad-owner`, "{not json")
    make("other-stale", { pid: dead, startedAt: now - 2 * hour })
    fs.writeFileSync(path.join(base, `${TEMP_PREFIX}file`), "")
    expect(sweepStale({ base, now })).toEqual([stale])
    expect(fs.readdirSync(base).sort()).toEqual(
      [
        `${TEMP_PREFIX}alive`,
        `${TEMP_PREFIX}bad-owner`,
        `${TEMP_PREFIX}file`,
        `${TEMP_PREFIX}mine`,
        `${TEMP_PREFIX}no-owner`,
        `${TEMP_PREFIX}recent`,
        "other-stale",
      ].sort(),
    )
    expect(sweepStale({ base: path.join(base, "missing") })).toEqual([])
  })
})
