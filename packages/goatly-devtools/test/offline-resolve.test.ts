import fs from "node:fs"
import path from "node:path"
import zlib from "node:zlib"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { OpenError, SQLITE_MESSAGE } from "../src/offline/errors"
import { pickStore, resolveStoreInput, sniffFile, type StoreHit } from "../src/offline/resolve"
import {
  expectUnchanged,
  makeSite,
  makeStore,
  type MadeStore,
  scratch,
  snapshot,
} from "./offline-helpers"

const { root, fresh } = scratch("resolve")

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
    const expected = [logfile(site.dir, cache)]
    expect(resolveStoreInput(site.site)).toEqual(expected)
    expect(resolveStoreInput(cache)).toEqual(expected)
    expect(resolveStoreInput(site.dir)).toEqual(expected)
    // (relative paths resolve against the cwd)
    expect(resolveStoreInput(path.relative(process.cwd(), site.site))).toEqual(expected)
    const hit = resolveStoreInput(site.site)[0]!
    const index = fs.statSync(path.join(site.dir, "index")).mtimeMs
    expect(hit.mtimeMs).toBeGreaterThanOrEqual(index)
  })

  it("finds the store of its index, index log and segment files", () => {
    const expected = [logfile(site.dir, path.join(site.site, ".cache"))]
    const log = fs.readdirSync(site.dir).find((f) => f.startsWith("index-log-"))!
    for (const name of ["index", log, site.segment])
      expect(resolveStoreInput(path.join(site.dir, name)), name).toEqual(expected)
  })

  it("finds a store in a custom directory (no cache root)", async () => {
    const made = await makeStore(fresh("custom-store"), { nodes: 5 })
    expect(resolveStoreInput(made.dir)).toEqual([logfile(made.dir, null)])
    expect(resolveStoreInput(path.join(made.dir, "index"))).toEqual([logfile(made.dir, null)])
  })

  it("finds a store that was never persisted (segment files and an index log, no index)", () => {
    const dir = fresh("never")
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, "segment-abc-12345678"), "x")
    fs.writeFileSync(path.join(dir, "index-log-000001-abc-12345678"), "GOATLYSEGD")
    expect(resolveStoreInput(dir)).toEqual([logfile(dir, null)])
    // (segment files alone, or an index that is not one, are not a store)
    fs.rmSync(path.join(dir, "index-log-000001-abc-12345678"))
    fs.writeFileSync(path.join(dir, "index"), "not an index")
    expect(openError(() => resolveStoreInput(dir)).code).toBe("NOT_A_STORE")
  })

  it("refuses archives, told by their magic bytes or their name, with how to unpack them", () => {
    const ustar = Buffer.alloc(1024)
    ustar.write("ustar", 257, "latin1")
    const files: [string, Buffer, string][] = [
      ["a.bin", zlib.gzipSync("x"), "gzip"],
      ["b.bin", Buffer.from("PK\x03\x04rest"), "zip"],
      ["e.bin", Buffer.from("PK\x05\x06"), "zip"],
      ["c.bin", ustar, "tar"],
      ["d.tar", Buffer.alloc(1024), "tar"],
      ["f.tgz", Buffer.alloc(0), "gzip"],
      ["g.tar.gz", Buffer.from("x"), "gzip"],
      ["h.ZIP", Buffer.from("x"), "zip"],
      ["data-backup.tgz", zlib.gzipSync("x"), "gzip"],
    ]
    for (const [name, bytes, kind] of files) {
      const file = path.join(fresh("archives"), name)
      fs.mkdirSync(path.dirname(file))
      fs.writeFileSync(file, bytes)
      expect(sniffFile(file), name).toBe(kind)
      const error = openError(() => resolveStoreInput(file))
      expect(error.code, name).toBe("ARCHIVE")
      expect(error.message, name).toBe(
        `${file}: an archive (${kind}): the offline tools read a directory or store file: unpack it first (e.g. ${kind === "zip" ? "unzip" : kind === "tar" ? "tar xf" : "tar xzf"} ${JSON.stringify(name)}) and pass the folder`,
      )
    }
  })

  it("tells a segment file by its name first, whatever its first bytes", () => {
    const dir = fresh("data-magic")
    fs.cpSync(site.dir, dir, { recursive: true })
    const data = path.join(dir, site.segment)
    // (a first record's length of 35615 starts with gzip's magic)
    const bytes = fs.readFileSync(data)
    bytes.set([0x1f, 0x8b, 0, 0])
    fs.writeFileSync(data, bytes)
    expect(resolveStoreInput(data)).toEqual([logfile(dir, null)])
  })

  it("refuses an unreadable index (EACCES) as NOT_FOUND, not a crash", () => {
    const index = path.join(site.dir, "index")
    const openSync = fs.openSync
    const spy = vi.spyOn(fs, "openSync").mockImplementation((file, ...rest) => {
      if (file === index) throw Object.assign(new Error("EACCES"), { code: "EACCES" })
      return openSync(file, ...(rest as [fs.OpenMode]))
    })
    try {
      const error = openError(() => resolveStoreInput(site.dir))
      expect(error.code).toBe("NOT_FOUND")
      expect(error.message).toBe(`${index}: cannot be read (EACCES)`)
    } finally {
      spy.mockRestore()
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
      expect(resolved, input).toEqual([expected])
      const error = openError(() => pickStore(resolved))
      expect(error.code).toBe("SQLITE")
      expect(error.message).toBe(`${file}: ${SQLITE_MESSAGE}`)
      expect(error.message).toContain("sqlite3 nodes.sqlite")
    }
    // (any name: told by the magic)
    const other = sqliteFile(path.join(fresh("sqlite"), "renamed.db"))
    expect(openError(() => pickStore(resolveStoreInput(other))).code).toBe("SQLITE")
  })

  it("refuses the plugin cache (caches-lsm)", () => {
    for (const file of ["meta.sqlite", "run-1.sqlite"]) {
      const error = openError(() => resolveStoreInput(path.join(site.cache, "caches-lsm", file)))
      expect(error.code).toBe("NOT_A_STORE")
      expect(error.message).toMatch(/plugin cache \(caches-lsm\), not the node store/)
    }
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

  it("refuses missing paths, other files and devices", () => {
    expect(openError(() => resolveStoreInput(path.join(root, "missing"))).code).toBe("NOT_FOUND")
    const text = path.join(fresh("text"), "notes.txt")
    fs.mkdirSync(path.dirname(text))
    fs.writeFileSync(text, "hello")
    const error = openError(() => resolveStoreInput(text))
    expect(error.code).toBe("NOT_A_STORE")
    expect(error.message).toMatch(/not a logfile store file/)
    if (fs.existsSync("/dev/null"))
      expect(openError(() => resolveStoreInput("/dev/null")).code).toBe("NOT_A_STORE")
  })

  it("collects both stores of a site", () => {
    const dir = fresh("both")
    fs.cpSync(site.site, dir, { recursive: true })
    const file = sqliteFile(path.join(dir, ".cache", "data", "nodes.sqlite"))
    const hits = resolveStoreInput(dir)
    expect(hits.map((h) => h.kind)).toEqual(["logfile", "sqlite"])
    const picked = pickStore(hits)
    expect(picked.hit.dir).toBe(path.join(dir, ".cache", "data", "logfile"))
    expect(picked.notes).toEqual([
      `a SQLite node store was also found (${file}): the offline tools read logfile stores only`,
    ])
  })

  it("follows the user's own symlinks, and searches only the known places", () => {
    const dir = fresh("links")
    fs.mkdirSync(dir)
    fs.symlinkSync(site.dir, path.join(dir, "linked-store"))
    expect(resolveStoreInput(path.join(dir, "linked-store"))).toEqual([
      logfile(path.join(dir, "linked-store"), null),
    ])
    fs.cpSync(site.dir, path.join(dir, "deeper", "store"), { recursive: true })
    expect(openError(() => resolveStoreInput(dir)).code).toBe("NOT_A_STORE")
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
