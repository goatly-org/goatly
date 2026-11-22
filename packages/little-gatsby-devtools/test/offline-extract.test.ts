import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import zlib from "node:zlib"
import { beforeAll, describe, expect, it } from "vitest"
import { OpenError } from "../src/offline/errors"
import {
  extractArchive,
  isStoreFile,
  MAX_DIRS,
  MAX_FILES,
  MAX_SKIPPED,
  safeRelative,
} from "../src/offline/extract"
import { makeTempDir, removeTempDir, TEMP_PREFIX } from "../src/offline/temp"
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
  scratch,
  snapshot,
} from "./offline-helpers"

const { root, fresh } = scratch("extract")
const BIG = 1024 ** 3
const has = (cmd: string, args: string[]) => spawnSync(cmd, args).status === 0
const hasTar = has("tar", ["--version"])
const hasZip = has("zip", ["-v"])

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

describe("extractArchive limits", () => {
  it("keeps at most MAX_SKIPPED skipped names, cut short, and counts them all", async () => {
    // (GNU long names: one per skipped member)
    const n = MAX_SKIPPED + 200
    const members = []
    for (let i = 0; i < n; i++)
      members.push(
        { name: "././@LongLink", type: "L", data: `${i}-${"a".repeat(2000)}` },
        { name: "x", data: "" },
      )
    const dest = fresh("dest")
    const result = await extractArchive(writeArchive("longnames.tgz", packTgz(members)), dest, {
      maxBytes: BIG,
    })
    expect(result.skipped).toHaveLength(MAX_SKIPPED)
    expect(result.skippedByReason).toEqual({ "not a store file": n })
    expect(result.skipped[0]!.name).toBe(`0-${"a".repeat(254)}…`)
    expect(listTree(dest)).toEqual([])
    // (a long name over 64 KiB is refused)
    await expectArchiveError(
      extractArchive(
        writeArchive(
          "huge-name.tgz",
          packTgz([{ name: "././@LongLink", type: "L", data: "a".repeat(64 * 1024 + 1) }]),
        ),
        fresh("dest"),
        { maxBytes: BIG },
      ),
      /a tar header of 65537 bytes/,
    )
  })

  it("refuses archives of more than MAX_FILES store files or MAX_DIRS directories", async () => {
    const many = Array.from({ length: MAX_FILES + 1 }, (_, i) => ({ name: `a${i}`, data: "" }))
    for (const [name, bytes] of [
      ["many.tgz", packTgz(many.map((m) => ({ ...m, name: `${m.name}/index` })))],
      ["many.zip", packZip(many.map((m) => ({ ...m, name: `data-${m.name}` })))],
    ] as const) {
      const dest = fresh("dest")
      await expectArchiveError(
        extractArchive(writeArchive(name, bytes), dest, { maxBytes: BIG }),
        new RegExp(`more than ${MAX_FILES} store files`),
      )
      expect(listTree(dest).filter((f) => !f.endsWith("/"))).toHaveLength(MAX_FILES)
    }
    const deep = `${Array.from({ length: MAX_DIRS + 1 }, () => "d").join("/")}/index`
    const deepTgz = packTgz([
      { name: "././@LongLink", type: "L", data: deep },
      { name: "x", data: "" },
    ])
    await expectArchiveError(
      extractArchive(writeArchive("deep.tgz", deepTgz), fresh("dest"), { maxBytes: BIG }),
      new RegExp(`more than ${MAX_DIRS} directories`),
    )
  })

  it("refuses archives of more members than maxMembers", async () => {
    const members = Array.from({ length: 11 }, (_, i) => ({ name: `junk${i}`, data: "" }))
    for (const [name, bytes] of [
      ["members.tar", packTar(members)],
      ["members.zip", packZip(members)],
    ] as const)
      await expectArchiveError(
        extractArchive(writeArchive(name, bytes), fresh("dest"), { maxBytes: BIG, maxMembers: 10 }),
        /more than 10 members/,
      )
  })

  it("stops a tar at its end-of-archive marker (two zero blocks)", async () => {
    const tar = packTar([{ name: "s/index", data: "LGLOG" }])
    const after = packTar([{ name: "t/index", data: "never" }])
    for (const [name, bytes] of [
      ["junk.tar", Buffer.concat([tar, Buffer.alloc(700, "garbage")])],
      ["more.tar", Buffer.concat([tar, after])],
      ["junk.tgz", zlib.gzipSync(Buffer.concat([tar, Buffer.alloc(700, "garbage")]))],
    ] as const) {
      const dest = fresh("dest")
      const result = await extractArchive(writeArchive(name, bytes), dest, { maxBytes: BIG })
      expect(result.files, name).toEqual([{ name: "s/index", size: 5 }])
      expect(listTree(dest)).toEqual(["s/", "s/index"])
    }
    // (a single zero block is skipped)
    const lone = Buffer.concat([tar.subarray(0, 1024), Buffer.alloc(512), after])
    const dest = fresh("dest")
    await extractArchive(writeArchive("lone.tar", lone), dest, { maxBytes: BIG })
    expect(listTree(dest)).toEqual(["s/", "s/index", "t/", "t/index"])
  })

  it("gives the written files the members' mtimes (tar, pax, zip)", async () => {
    const mtime = 1_500_000_000
    const cases: [string, Buffer, number][] = [
      ["times.tar", packTar([{ name: "index", data: "x", mtime }]), mtime],
      [
        "pax.tar",
        packTar([
          { name: "pax", type: "x", data: "22 mtime=1400000000.5\n" },
          { name: "index", data: "x", mtime },
        ]),
        1_400_000_000.5,
      ],
      ["times.zip", packZip([{ name: "index", data: "x", mtime }]), mtime],
    ]
    for (const [name, bytes, expected] of cases) {
      const dest = fresh("dest")
      await extractArchive(writeArchive(name, bytes), dest, { maxBytes: BIG })
      expect(fs.statSync(path.join(dest, "index")).mtimeMs, name).toBe(expected * 1000)
    }
  })
})

describe("temp dirs", () => {
  it("makes private dirs and removes only those", () => {
    const base = fresh("tmp")
    fs.mkdirSync(base)
    const dir = makeTempDir(base)
    expect(path.basename(dir).startsWith(TEMP_PREFIX)).toBe(true)
    fs.mkdirSync(path.join(dir, "x"))
    expect(removeTempDir(dir)).toBe(true)
    expect(fs.existsSync(dir)).toBe(false)
    // (not made by makeTempDir: left alone)
    fs.mkdirSync(path.join(base, "plain"))
    expect(removeTempDir(path.join(base, "plain"))).toBe(false)
    expect(fs.readdirSync(base)).toEqual(["plain"])
  })
})
