import fs from "node:fs"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { OpenError, SQLITE_MESSAGE } from "../src/offline/errors"
import { peekMap, preflight } from "../src/offline/preflight"
import {
  MAX_DEPTH,
  pickStore,
  resolveStoreInput,
  sniffFile,
  type StoreHit,
} from "../src/offline/resolve"
import {
  expectUnchanged,
  makeSite,
  makeStore,
  type MadeStore,
  packTar,
  packTgz,
  packZip,
  snapshot,
  tempRoot,
} from "./offline-helpers"

const root = tempRoot("resolve")
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
let n = 0
const fresh = (name: string) => path.join(root, `${name}-${++n}`)

function openError(run: () => unknown): OpenError {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(OpenError)
    return error as OpenError
  }
  throw new Error("expected an OpenError")
}

/** a fake SQLite database (the magic is enough) */
function sqliteFile(file: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(100)]))
  return file
}

let site: MadeStore & { site: string; cache: string }
let siteBefore: ReturnType<typeof snapshot>

beforeAll(async () => {
  site = await makeSite(fresh("site"), { nodes: 50, unpersisted: 3, tornLog: true })
  siteBefore = snapshot(site.site)
})

afterAll(() => expectUnchanged(siteBefore, site.site))

const logfile = (dir: string, cacheRoot: string | null) =>
  ({ kind: "logfile", dir, cacheRoot, mtimeMs: expect.any(Number) }) as const

describe("resolveStoreInput", () => {
  it("finds the store of a site, a .cache directory and a store directory", () => {
    const cache = path.join(site.site, ".cache")
    const expected = { hits: [logfile(site.dir, cache)] }
    expect(resolveStoreInput(site.site)).toEqual(expected)
    expect(resolveStoreInput(cache)).toEqual(expected)
    expect(resolveStoreInput(site.dir)).toEqual(expected)
    // (relative paths resolve against the cwd)
    expect(resolveStoreInput(path.relative(process.cwd(), site.site))).toEqual(expected)
    const hit = resolveStoreInput(site.site).hits![0]!
    const index = fs.statSync(path.join(site.dir, "index")).mtimeMs
    expect(hit.mtimeMs).toBeGreaterThanOrEqual(index)
  })

  it("finds the store of its index, index-log and data files", () => {
    const expected = { hits: [logfile(site.dir, path.join(site.site, ".cache"))] }
    for (const name of ["index", "index-log", `data-${site.dataId}`])
      expect(resolveStoreInput(path.join(site.dir, name)), name).toEqual(expected)
  })

  it("finds a store in a custom directory (no cache root)", async () => {
    const made = await makeStore(fresh("custom-store"), { nodes: 5 })
    expect(resolveStoreInput(made.dir)).toEqual({ hits: [logfile(made.dir, null)] })
    expect(resolveStoreInput(path.join(made.dir, "index"))).toEqual({
      hits: [logfile(made.dir, null)],
    })
  })

  it("finds a store that was never persisted (data files and an index log, no index)", () => {
    const dir = fresh("never")
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, "data-abc-12345678"), "x")
    fs.writeFileSync(path.join(dir, "index-log"), "LGLOGD")
    expect(resolveStoreInput(dir)).toEqual({ hits: [logfile(dir, null)] })
    // (data files alone, or an index that is not one, are not a store)
    fs.rmSync(path.join(dir, "index-log"))
    fs.writeFileSync(path.join(dir, "index"), "not an index")
    expect(openError(() => resolveStoreInput(dir)).code).toBe("NOT_A_STORE")
  })

  it("tells archives by their magic bytes (and old tars by the name)", () => {
    const files: [string, Buffer, string][] = [
      ["a.bin", packTgz([{ name: "index", data: "x" }]), "gzip"],
      ["b.bin", packZip([{ name: "index", data: "x" }]), "zip"],
      ["e.bin", packZip([]), "zip"],
      ["c.bin", packTar([{ name: "index", data: "x" }]), "tar"],
      ["d.tar", Buffer.alloc(1024), "tar"],
    ]
    for (const [name, bytes, kind] of files) {
      const file = path.join(fresh("archives"), name)
      fs.mkdirSync(path.dirname(file))
      fs.writeFileSync(file, bytes)
      expect(sniffFile(file), name).toBe(kind)
      expect(resolveStoreInput(file), name).toEqual({ archive: file })
    }
  })

  it("recognises a SQLite node store and refuses it with a pointer to SQLite tools", () => {
    const dir = fresh("sqlite-site")
    const file = sqliteFile(path.join(dir, ".cache", "data", "nodes.sqlite"))
    const expected = {
      kind: "sqlite",
      file,
      cacheRoot: path.join(dir, ".cache"),
      mtimeMs: expect.any(Number),
    }
    for (const input of [dir, path.join(dir, ".cache"), file]) {
      const resolved = resolveStoreInput(input)
      expect(resolved, input).toEqual({ hits: [expected] })
      const error = openError(() => pickStore(resolved.hits!))
      expect(error.code).toBe("SQLITE")
      expect(error.message).toBe(`${file}: ${SQLITE_MESSAGE}`)
      expect(error.message).toContain("sqlite3 nodes.sqlite")
    }
    // (any name: told by the magic)
    const other = sqliteFile(path.join(fresh("sqlite"), "renamed.db"))
    expect(openError(() => pickStore(resolveStoreInput(other).hits!)).code).toBe("SQLITE")
  })

  it("refuses the plugin cache (caches.sqlite)", () => {
    const error = openError(() => resolveStoreInput(path.join(site.cache, "caches.sqlite")))
    expect(error.code).toBe("NOT_A_STORE")
    expect(error.message).toMatch(/plugin cache \(caches\.sqlite\), not the node store/)
  })

  it("says when a .cache holds no node store", () => {
    const dir = fresh("cleaned")
    fs.mkdirSync(path.join(dir, ".cache", "caches"), { recursive: true })
    for (const input of [dir, path.join(dir, ".cache")]) {
      const error = openError(() => resolveStoreInput(input))
      expect(error.code).toBe("NOT_A_STORE")
      expect(error.message).toBe(
        `${path.join(dir, ".cache")}: the cache holds no node store (cleaned, or a store without files)`,
      )
    }
  })

  it("lists what it looked for when there is no store", () => {
    const dir = fresh("empty")
    fs.mkdirSync(dir)
    const error = openError(() => resolveStoreInput(dir))
    expect(error.code).toBe("NOT_A_STORE")
    expect(error.message).toContain(path.join(dir, ".cache", "data", "logfile"))
    expect(error.message).toContain(path.join(dir, "data", "logfile"))
  })

  it("refuses missing paths, other files, devices and other compressions", () => {
    expect(openError(() => resolveStoreInput(path.join(root, "missing"))).code).toBe("NOT_FOUND")
    const text = path.join(fresh("text"), "notes.txt")
    fs.mkdirSync(path.dirname(text))
    fs.writeFileSync(text, "hello")
    const error = openError(() => resolveStoreInput(text))
    expect(error.code).toBe("NOT_A_STORE")
    expect(error.message).toMatch(/not a logfile store file/)
    if (fs.existsSync("/dev/null"))
      expect(openError(() => resolveStoreInput("/dev/null")).code).toBe("NOT_A_STORE")
    const xz = path.join(path.dirname(text), "cache.tar.xz")
    fs.writeFileSync(xz, Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00, 0, 0]))
    const compressed = openError(() => resolveStoreInput(xz))
    expect(compressed.code).toBe("ARCHIVE")
    expect(compressed.message).toMatch(/compressed with xz: unpack it first/)
  })

  it("collects both stores of a site", () => {
    const dir = fresh("both")
    fs.cpSync(site.site, dir, { recursive: true })
    const file = sqliteFile(path.join(dir, ".cache", "data", "nodes.sqlite"))
    const { hits } = resolveStoreInput(dir)
    expect(hits!.map((h) => h.kind)).toEqual(["logfile", "sqlite"])
    const picked = pickStore(hits!)
    expect(picked.hit.dir).toBe(path.join(dir, ".cache", "data", "logfile"))
    expect(picked.notes).toEqual([
      `a SQLite node store was also found (${file}): the offline tools read logfile stores only`,
    ])
  })

  describe("deep (an extracted archive)", () => {
    it("searches subdirectories up to MAX_DEPTH, skipping node_modules", async () => {
      const dir = fresh("deep")
      const near = path.join(dir, "a", "b", "c")
      fs.cpSync(site.dir, near, { recursive: true })
      const far = path.join(dir, ...Array.from({ length: MAX_DEPTH + 1 }, (_, i) => `x${i}`))
      fs.cpSync(site.dir, far, { recursive: true })
      fs.cpSync(site.dir, path.join(dir, "node_modules", "pkg"), { recursive: true })
      expect(resolveStoreInput(dir, { deep: true })).toEqual({ hits: [logfile(near, null)] })
      // (not deep: only the known places)
      expect(openError(() => resolveStoreInput(dir)).code).toBe("NOT_A_STORE")
    })

    it("keeps the cache root of a .cache layout", () => {
      const dir = fresh("deep-cache")
      fs.cpSync(site.site, path.join(dir, "site"), { recursive: true })
      expect(resolveStoreInput(dir, { deep: true })).toEqual({
        hits: [
          logfile(
            path.join(dir, "site", ".cache", "data", "logfile"),
            path.join(dir, "site", ".cache"),
          ),
        ],
      })
    })

    it("never follows symlinks (directories or files)", () => {
      const dir = fresh("deep-links")
      fs.mkdirSync(dir)
      fs.symlinkSync(site.dir, path.join(dir, "linked-store"))
      const files = path.join(dir, "linked-files")
      fs.mkdirSync(files)
      fs.symlinkSync(path.join(site.dir, "index"), path.join(files, "index"))
      const error = openError(() => resolveStoreInput(dir, { deep: true }))
      expect(error.code).toBe("NOT_A_STORE")
      expect(error.message).toContain(`${dir} and its subdirectories`)
      // (the user's own paths are followed)
      expect(resolveStoreInput(path.join(dir, "linked-store")).hits).toHaveLength(1)
    })

    it("lists the stores found in several places", () => {
      const dir = fresh("deep-two")
      fs.cpSync(site.dir, path.join(dir, "one"), { recursive: true })
      fs.cpSync(site.dir, path.join(dir, "two"), { recursive: true })
      sqliteFile(path.join(dir, "three", "nodes.sqlite"))
      // (breadth first, by name: one, three, two)
      expect(resolveStoreInput(dir, { deep: true }).hits!.map((h) => h.kind)).toEqual([
        "logfile",
        "sqlite",
        "logfile",
      ])
    })
  })
})

describe("pickStore", () => {
  const hit = (dir: string, mtimeMs: number): StoreHit => ({
    kind: "logfile",
    dir,
    cacheRoot: null,
    mtimeMs,
  })

  it("picks the newest logfile store and says so", () => {
    const picked = pickStore([hit("/a", 1), hit("/b", 3), hit("/c", 2)])
    expect(picked.hit.dir).toBe("/b")
    expect(picked.notes).toEqual([
      "3 logfile stores found: opened the newest (/b); the others: /c, /a",
    ])
    expect(pickStore([hit("/a", 1)])).toEqual({ hit: hit("/a", 1), notes: [] })
  })

  it("refuses no hits", () => {
    expect(openError(() => pickStore([])).code).toBe("NOT_A_STORE")
  })
})

describe("preflight", () => {
  it("reads the index header, data file, persisted length and the log's torn tail", async () => {
    const made = await makeStore(fresh("facts"), { nodes: 40, unpersisted: 4, tornLog: true })
    const before = snapshot(made.dir)
    const facts = preflight(made.dir)
    const dataSize = fs.statSync(path.join(made.dir, `data-${made.dataId}`)).size
    expect(facts.index).toEqual({
      size: fs.statSync(path.join(made.dir, "index")).size,
      magic: true,
      version: 3,
      snapshotId: expect.any(String),
      dataId: made.dataId,
      length: expect.any(Number),
    })
    expect(facts.dataFile).toEqual({ name: `data-${made.dataId}`, exists: true, size: dataSize })
    expect(facts.dataFiles).toEqual([{ name: `data-${made.dataId}`, size: dataSize }])
    expect(facts.log).toMatchObject({
      magic: true,
      version: 3,
      snapshotId: facts.index!.snapshotId,
      snapshotMatches: true,
      frames: 1,
      tornBytes: 7,
    })
    expect(facts.log!.end).toBe(facts.log!.size - 7)
    // (the log frame's length covers more than the snapshot; the unpersisted nodes are past it)
    expect(facts.persistedLength).toBe(facts.log!.lastLength)
    expect(facts.persistedLength!).toBeGreaterThan(facts.index!.length!)
    expect(facts.persistedLength!).toBeLessThan(dataSize)
    expectUnchanged(before, made.dir)
  })

  it("reads stores without a log, and missing or corrupt files without throwing", async () => {
    const made = await makeStore(fresh("facts"), { nodes: 10, logFrame: false })
    const facts = preflight(made.dir)
    expect(facts.log).toBeNull()
    expect(facts.persistedLength).toBe(facts.index!.length)
    expect(facts.persistedLength).toBe(fs.statSync(path.join(made.dir, `data-${made.dataId}`)).size)
    fs.rmSync(path.join(made.dir, `data-${made.dataId}`))
    expect(preflight(made.dir).dataFile).toEqual({
      name: `data-${made.dataId}`,
      exists: false,
      size: null,
    })
    const index = path.join(made.dir, "index")
    const bytes = fs.readFileSync(index)
    bytes.fill(0xc1, 13)
    fs.writeFileSync(index, bytes)
    expect(preflight(made.dir).index).toMatchObject({ magic: true, version: 3, dataId: null })
    fs.writeFileSync(index, "LGLOG")
    expect(preflight(made.dir).index).toMatchObject({ magic: true, version: null })
    fs.writeFileSync(index, "nope")
    expect(preflight(made.dir).index).toMatchObject({ magic: false, version: null })
    expect(preflight(path.join(root, "missing"))).toEqual({
      dir: path.join(root, "missing"),
      index: null,
      log: null,
      dataFiles: [],
      dataFile: null,
      persistedLength: null,
    })
  })

  it("peeks string and number keys of a msgpack map", () => {
    // {a: [1, {x: "y"}], b: "str", c: 70000, d: 1.5, e: -3, f: null, g: true}
    const bytes = Buffer.from([
      0x87, 0xa1, 0x61, 0x92, 0x01, 0x81, 0xa1, 0x78, 0xa1, 0x79, 0xa1, 0x62, 0xa3, 0x73, 0x74,
      0x72, 0xa1, 0x63, 0xce, 0x00, 0x01, 0x11, 0x70, 0xa1, 0x64, 0xcb, 0x3f, 0xf8, 0, 0, 0, 0, 0,
      0, 0xa1, 0x65, 0xfd, 0xa1, 0x66, 0xc0, 0xa1, 0x67, 0xc3,
    ])
    expect(peekMap(bytes, ["b", "c", "d", "e", "f", "g", "a", "zz"])).toEqual({
      a: null,
      b: "str",
      c: 70000,
      d: 1.5,
      e: -3,
      f: null,
      g: null,
    })
    expect(peekMap(bytes, ["b"])).toEqual({ b: "str" })
    expect(peekMap(bytes.subarray(0, 12), ["b"])).toBeNull()
    expect(peekMap(Buffer.from([0x92, 1, 2]), ["a"])).toBeNull()
    expect(peekMap(Buffer.alloc(0), ["a"])).toBeNull()
  })
})
