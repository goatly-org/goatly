import crypto from "node:crypto"
import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest"

const require = createRequire(import.meta.url)

// (a fresh module per test: the cache warns once per thread)
let cache: typeof import("../src/node/cache")
let warn: MockInstance<(text: string) => void>

/** every path below `dir`, relative to it (directories end with a slash) */
function listFiles(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)) + (e.isDirectory() ? "/" : ""))
    .sort()
}

/**
 * Overwrites the pages of the database `file` (4 KB, numbered from 1 like SQLite's) that `which`
 * selects with `content()`, all but the first page (the schema) by default
 */
function damagePages(
  file: string,
  content: () => Buffer,
  which: (page: number) => boolean = (page) => page > 1,
) {
  const pages = fs.statSync(file).size / 4096
  const fd = fs.openSync(file, "r+")
  try {
    for (let page = 1; page <= pages; page++)
      if (which(page)) fs.writeSync(fd, content(), 0, 4096, (page - 1) * 4096)
  } finally {
    fs.closeSync(fd)
  }
}

describe("plugin cache backend", () => {
  let dir: string
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-cache-backend-"))
    vi.resetModules()
    const { reporter } = await import("../src/node/reporter")
    warn = vi.spyOn(reporter, "warn").mockImplementation(() => {})
    cache = await import("../src/node/cache")
    cache.setCacheRoot(dir)
  })
  afterEach(() => {
    cache.closeCaches()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const file = () => path.join(dir, "caches.sqlite")
  const marker = () => path.join(dir, "caches.sqlite.damaged")

  it("keeps the entries in memory when caches.sqlite can't be opened (not damaged)", async () => {
    fs.mkdirSync(file())
    // (startCacheRun leaves it as it is: it is not a damaged database)
    expect(cache.startCacheRun()).toEqual({ reverted: 0 })
    const a = cache.getCache("plugin-a")
    const b = cache.getCache("plugin-b")
    await a.set("key", { html: "<p>a</p>" })
    await a.set("gone", 1)
    await b.set("key", "b")
    await a.del("gone")
    // (drops the in-memory copies: the values come from the backend)
    cache.releaseCaches()
    expect(await a.get("key")).toEqual({ html: "<p>a</p>" })
    expect(await a.get("gone")).toBeUndefined()
    expect(await b.get("key")).toBe("b")
    await b.reset()
    cache.releaseCaches()
    expect(await b.get("key")).toBeUndefined()
    expect(await a.get("key")).toEqual({ html: "<p>a</p>" })
    expect(() => cache.persistCaches()).not.toThrow()
    expect(() => cache.closeCaches()).not.toThrow()

    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toMatch(
      /^The plugin cache could not be opened, cache entries are kept in memory and not saved \(on every run until the cause is fixed\): \S/,
    )
    // nothing else is written (no snapshot files, no damage marker; the run's unsynced marker)
    expect(listFiles(dir)).toEqual([
      "caches.sqlite.unsynced",
      "caches.sqlite/",
      "caches/",
      "caches/plugin-a/",
      "caches/plugin-b/",
    ])
  })

  /** the next process: a new connection to the database */
  const reopen = () => {
    cache.closeCaches()
    cache.setCacheRoot(dir)
  }

  it.each([
    ["not a database", "file is not a database"],
    ["truncated", "database disk image is malformed"],
  ])("replaces a database that is %s when the run starts", async (kind, error) => {
    if (kind === "not a database") fs.writeFileSync(file(), crypto.randomBytes(8192))
    else {
      for (let i = 0; i < 300; i++)
        await cache.getCache("plugin-a").set(i, crypto.randomBytes(3000))
      cache.closeCaches()
      fs.truncateSync(file(), Math.floor(fs.statSync(file()).size / 2) + 100)
      cache.setCacheRoot(dir)
    }
    // (reported by bootstrap, once gatsby-config's reporter is set up)
    expect(cache.startCacheRun()).toEqual({ reverted: 0, replaced: error })
    expect(warn).not.toHaveBeenCalled()
    expect(cache.openPluginCache()).toEqual({ shared: true })
    expect(await cache.getCache("plugin-a").get(1)).toBeUndefined()
    await cache.getCache("plugin-a").set("key", "new")
    await cache.commitCacheRun()
    reopen()
    expect(cache.startCacheRun()).toEqual({ reverted: 0 })
    expect(await cache.getCache("plugin-a").get("key")).toBe("new")
    expect(fs.existsSync(marker())).toBe(false)
    expect(warn).not.toHaveBeenCalled()
  })

  it("replaces a database whose entries of earlier runs can't be reverted", async () => {
    cache.startCacheRun()
    for (let i = 0; i < 300; i++) await cache.getCache("plugin-a").set(i, i)
    // (not committed: logged)
    cache.closeCaches()
    damagePages(file(), () => Buffer.alloc(4096))
    cache.setCacheRoot(dir)
    expect(cache.startCacheRun()).toEqual({
      reverted: 0,
      replaced: "database disk image is malformed",
    })
    expect(await cache.getCache("plugin-a").get(1)).toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
  })

  /**
   * 300 entries of 3 KB written (one per page), then every fourth page from page 10 on damaged,
   * after the tables' first pages (about one in four entries can't be read), or only the page of
   * entry `only`. Returns the values.
   */
  const damagedDatabase = async (only?: number) => {
    const values = Array.from({ length: 300 }, () => crypto.randomBytes(3000))
    for (const [i, value] of values.entries()) await cache.getCache("plugin-a").set(i, value)
    cache.closeCaches()
    let damaged = (page: number) => page >= 10 && page % 4 === 0
    if (only !== undefined) {
      const at = fs.readFileSync(file()).indexOf(values[only])
      expect(at).toBeGreaterThan(0)
      damaged = (page) => page === Math.floor(at / 4096) + 1
    }
    damagePages(file(), () => crypto.randomBytes(4096), damaged)
    cache.setCacheRoot(dir)
    return values
  }
  /** what a new connection (another module instance, e.g. a query worker started now) reads */
  const readElsewhere = async (keys: number[]) => {
    vi.resetModules()
    const other = await import("../src/node/cache")
    other.setCacheRoot(dir)
    try {
      return await Promise.all(keys.map((key) => other.getCache("plugin-a").get(key)))
    } finally {
      other.closeCaches()
    }
  }
  const damagedWarning =
    "The plugin cache is damaged and is deleted at the next start. Until then the entries it can't read are cache misses, and the writes it can't take stay in the memory of the thread that made them (other threads may read older values): database disk image is malformed"

  it("replaces a damaged database right away in the main thread before query workers start", async () => {
    const values = await damagedDatabase()
    expect(cache.startCacheRun()).toEqual({ reverted: 0 })
    const a = cache.getCache("plugin-a")
    const read = await Promise.allSettled(values.map((_, i) => a.get(i)))
    expect(read.filter((r) => r.status === "rejected")).toEqual([])
    const results = read.map((r) => (r as PromiseFulfilledResult<unknown>).value)
    // read until the first damaged page, misses from then on (the new database is empty)
    const first = results.indexOf(undefined)
    expect(first).toBeGreaterThanOrEqual(0)
    expect(results.slice(0, first)).toEqual(values.slice(0, first))
    expect(results.slice(first).filter((value) => value !== undefined)).toEqual([])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toBe(
      "The plugin cache was damaged and has been deleted, plugins compute what they had cached again: database disk image is malformed",
    )
    expect(fs.existsSync(marker())).toBe(false)

    // the run goes on in the new database: its writes are read back (here and in other threads),
    // logged under the run and committed with its nodes
    const updated = values.map(() => crypto.randomBytes(3000))
    for (const [i, value] of updated.entries()) await a.set(i, value)
    await cache.commitCacheRun()
    await a.set("uncommitted", 1)
    cache.releaseCaches()
    expect(await Promise.all(updated.map((_, i) => a.get(i)))).toEqual(updated)
    expect(await readElsewhere([0, 150, 299])).toEqual([updated[0], updated[150], updated[299]])
    reopen()
    expect(cache.startCacheRun()).toEqual({ reverted: 1 })
    const b = cache.getCache("plugin-a")
    expect(await Promise.all(updated.map((_, i) => b.get(i)))).toEqual(updated)
    expect(await b.get("uncommitted")).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it("leaves a damaged database to the next start once query workers have it open, the thread reads its own writes", async () => {
    const values = await damagedDatabase()
    expect(cache.startCacheRun()).toEqual({ reverted: 0 })
    cache.shareCachesWithWorkers()
    const a = cache.getCache("plugin-a")
    const read = await Promise.allSettled(values.map((_, i) => a.get(i)))
    expect(read.filter((r) => r.status === "rejected")).toEqual([])
    const results = read.map((r) => (r as PromiseFulfilledResult<unknown>).value)
    const misses = results.filter((value) => value === undefined).length
    expect(misses).toBeGreaterThan(0)
    expect(misses).toBeLessThan(values.length)
    for (const [i, value] of results.entries())
      if (value !== undefined) expect(value).toEqual(values[i])
    // recorded for the next start, warned once
    expect(fs.readFileSync(marker(), "utf8")).toBe("database disk image is malformed")
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toBe(damagedWarning)

    // new values for every key: SQLite rejects a batch that needs a damaged page as a whole, this
    // thread reads them from memory, not the older values the database still has
    const updated = values.map(() => crypto.randomBytes(3000))
    for (const [i, value] of updated.entries()) await a.set(i, value)
    await a.del(0)
    await cache.commitCacheRun()
    expect(await Promise.all(updated.map((_, i) => a.get(i)))).toEqual([
      undefined,
      ...updated.slice(1),
    ])
    // (the page queries run in the main thread then)
    expect(cache.openPluginCache()).toEqual({
      shared: false,
      error: "it is damaged, and this thread holds writes it could not take",
    })
    // under memory pressure: misses, never the older values
    cache.releaseCaches()
    const released = await Promise.all(updated.map((_, i) => a.get(i)))
    for (const [i, value] of released.entries())
      expect(value === undefined || value.equals(updated[i])).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)

    reopen()
    expect(cache.startCacheRun()).toEqual({
      reverted: 0,
      replaced: "database disk image is malformed",
    })
    expect(fs.existsSync(marker())).toBe(false)
    expect(cache.openPluginCache()).toEqual({ shared: true })
    expect(await cache.getCache("plugin-a").get(1)).toBeUndefined()
    await cache.getCache("plugin-a").set(1, "new")
    await cache.commitCacheRun()
    reopen()
    expect(cache.startCacheRun()).toEqual({ reverted: 0 })
    expect(await cache.getCache("plugin-a").get(1)).toBe("new")
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it("replaces a damaged database right away when a write finds it, before query workers start", async () => {
    const values = await damagedDatabase(150)
    expect(cache.startCacheRun()).toEqual({ reverted: 0 })
    const a = cache.getCache("plugin-a")
    // none read: the batch the damaged database rejects is written into the new one
    const updated = values.map(() => crypto.randomBytes(3000))
    for (const [i, value] of updated.entries()) await a.set(i, value)
    // (written while the nodes are persisted: logged under the next run, which the new database
    // allocates after the run it took over)
    await cache.commitCacheRun(() => a.set("while persisting", 1))
    expect(warn.mock.calls).toEqual([[cache.replacedMessage("database disk image is malformed")]])
    expect(cache.openPluginCache()).toEqual({ shared: true })
    cache.releaseCaches()
    expect(await Promise.all(updated.map((_, i) => a.get(i)))).toEqual(updated)
    expect(await readElsewhere([0, 150, 299])).toEqual([updated[0], updated[150], updated[299]])
    reopen()
    expect(cache.startCacheRun()).toEqual({ reverted: 1 })
    expect(await cache.getCache("plugin-a").get("while persisting")).toBeUndefined()
    expect(await cache.getCache("plugin-a").get(150)).toEqual(updated[150])
  })

  it("reads a later write of a key the damaged database took, a miss when it was dropped (query workers have it open)", async () => {
    const values = await damagedDatabase(150)
    cache.startCacheRun()
    cache.shareCachesWithWorkers()
    const a = cache.getCache("plugin-a")
    // (rejected as a whole: entry 150 is on the damaged page)
    await a.set(0, "rejected")
    await a.set(150, "rejected")
    cache.persistCaches()
    expect(fs.existsSync(marker())).toBe(true)
    expect(await a.get(0)).toBe("rejected")
    // dropped (a lock timeout): a miss, not the older value the database has
    const { prototype } = process.versions.bun
      ? require("bun:sqlite").Database
      : require("node:sqlite").DatabaseSync
    vi.spyOn(prototype, "exec").mockImplementationOnce(() => {
      throw new Error("database is locked")
    })
    await a.set(0, "dropped")
    cache.persistCaches()
    expect(await a.get(0)).toBeUndefined()
    expect(await readElsewhere([0])).toEqual([values[0]])
    // written (its pages are not damaged): read back, here and elsewhere
    await a.set(0, "written")
    cache.persistCaches()
    expect(await a.get(0)).toBe("written")
    expect(await readElsewhere([0])).toEqual(["written"])
    cache.releaseCaches()
    expect(await a.get(0)).toBe("written")
    expect(await a.get(150)).toBeUndefined()
    expect(warn.mock.calls.map(([text]) => text)).toEqual([
      damagedWarning,
      "The plugin cache could not be written, cache entries are dropped: database is locked",
    ])
  })

  /**
   * A database whose index sends the lookups of "a" and "b" to each other's rows, with no error from
   * SQLite (as an index page older than the table's can after a power loss): the index page of a
   * database with a in row 1 and b in row 2, put into one with b in row 1 and a in row 2
   */
  const swappedRows = async () => {
    const a = cache.getCache("plugin-a")
    await a.set("a", "value of a")
    await a.set("b", "value of b")
    cache.closeCaches()
    const raw = () => cache.openBuiltinSqlite(file())!
    let db = raw()
    const root = Number(
      db.prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'sqlite_autoindex_cache_1'").get()
        .rootpage,
    )
    db.close()
    const page = fs.readFileSync(file()).subarray((root - 1) * 4096, root * 4096)
    cache.setCacheRoot(dir)
    const b = cache.getCache("plugin-a")
    await b.del("a")
    await b.del("b")
    cache.persistCaches()
    await b.set("b", "value of b")
    await b.set("a", "value of a")
    cache.closeCaches()
    const fd = fs.openSync(file(), "r+")
    fs.writeSync(fd, page, 0, 4096, (root - 1) * 4096)
    fs.closeSync(fd)
    // (what a lookup by the key alone finds: b's row for a)
    db = raw()
    const byKey = "SELECT name, key, value FROM cache WHERE name = ? AND key = ?"
    const keyOf = (rowid: number) =>
      db.prepare("SELECT key FROM cache WHERE rowid = ?").get(rowid).key
    expect([keyOf(1), keyOf(2)]).toEqual(["b", "a"])
    const row = db.prepare(byKey).get("plugin-a", "a")
    // (the index's key, the table's value)
    expect(row.key).toBe("a")
    expect(Buffer.from(row.value)).toEqual(
      Buffer.from(db.prepare("SELECT value FROM cache WHERE rowid = 1").get().value),
    )
    db.close()
    cache.setCacheRoot(dir)
  }
  const wrongRow = (key: string) =>
    `database disk image is malformed (the lookup of key "${key}" of cache "plugin-a" found another entry's row)`

  it("treats a lookup that finds another entry's row as damage: replaced right away before query workers start", async () => {
    await swappedRows()
    expect(cache.startCacheRun()).toEqual({ reverted: 0 })
    const a = cache.getCache("plugin-a")
    // a miss, not b's value (the database is replaced: b is gone too)
    expect(await a.get("a")).toBeUndefined()
    expect(warn.mock.calls).toEqual([[cache.replacedMessage(wrongRow("a"))]])
    expect(await a.get("b")).toBeUndefined()
    await a.set("a", "new")
    cache.releaseCaches()
    expect(await a.get("a")).toBe("new")
  })

  it("treats a lookup that finds another entry's row as damage: recorded once query workers have it open", async () => {
    await swappedRows()
    expect(cache.startCacheRun()).toEqual({ reverted: 0 })
    cache.shareCachesWithWorkers()
    const a = cache.getCache("plugin-a")
    expect(await a.get("a")).toBeUndefined()
    expect(await a.get("b")).toBeUndefined()
    expect(fs.readFileSync(marker(), "utf8")).toBe(wrongRow("a"))
    expect(warn.mock.calls).toEqual([[damagedWarning.replace(/: [^:]+$/, `: ${wrongRow("a")}`)]])
    reopen()
    expect(cache.startCacheRun()).toEqual({ reverted: 0, replaced: wrongRow("a") })
    expect(await cache.getCache("plugin-a").get("b")).toBeUndefined()
  })

  it("finds the entries of keys that read back from SQLite as other strings (no damage)", async () => {
    // (a lone surrogate, e.g. text cut in the middle of an emoji, reads back as U+FFFD, on Node
    // and Bun; node:sqlite returns text up to a NUL)
    const keys = ["excerpt-\uD83D", "\uDC00x", "a\0b", "x😀"]
    expect(cache.startCacheRun()).toEqual({ reverted: 0 })
    for (const key of keys) await cache.getCache("plugin-a").set(key, key.length)
    await cache.getCache("plugin-a").set("plain", "plain")
    await cache.commitCacheRun()
    // (in the main thread before query workers start, a damaged database would be replaced right
    // away; once they have it open, recorded)
    for (const run of [1, 2]) {
      reopen()
      expect(cache.startCacheRun()).toEqual({ reverted: 0 })
      if (run === 2) cache.shareCachesWithWorkers()
      const a = cache.getCache("plugin-a")
      for (const key of keys) expect(await a.get(key)).toBe(key.length)
      expect(await a.get("plain")).toBe("plain")
    }
    expect(warn).not.toHaveBeenCalled()
    expect(fs.existsSync(marker())).toBe(false)
  })

  it("keeps up to 32 MB of the writes a damaged database rejects, misses beyond", async () => {
    await cache.getCache("plugin-a").set("key", 1)
    cache.closeCaches()
    // (every write needs a damaged page)
    damagePages(file(), () => crypto.randomBytes(4096))
    cache.setCacheRoot(dir)
    cache.shareCachesWithWorkers()
    const a = cache.getCache("plugin-a")
    const values = Array.from({ length: 40 }, (_, i) => Buffer.alloc(1024 * 1024, i))
    for (const [i, value] of values.entries()) await a.set(i, value)
    cache.persistCaches()
    const read: (Buffer | undefined)[] = await Promise.all(values.map((_, i) => a.get(i)))
    const kept = read.filter((value) => value !== undefined)
    // (compared with equals(): toEqual compares 1 MB Buffers byte by byte, for seconds)
    expect(kept.every((value, i) => value.equals(values[i]))).toBe(true)
    expect(kept.length).toBeGreaterThan(25)
    expect(kept.length).toBeLessThan(32)
    // under memory pressure: none kept (misses). A later write of a key replaces its kept value
    cache.releaseCaches()
    expect(await a.get(0)).toBeUndefined()
    for (const value of values) {
      await a.set("again", value)
      cache.persistCaches()
    }
    expect((await a.get<Buffer>("again"))?.equals(values[39])).toBe(true)
    expect(warn.mock.calls).toEqual([[damagedWarning]])
  })

  it("closes a damaged database whose replacement could not be opened", async () => {
    await damagedDatabase(150)
    cache.startCacheRun()
    // (a directory appears in place of the deleted database)
    const rmSync = fs.rmSync
    const rm = vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
      rmSync(target, options)
      if (target === file()) fs.mkdirSync(target)
    })
    expect(await cache.getCache("plugin-a").get(150)).toBeUndefined()
    rm.mockRestore()
    expect(fs.readFileSync(marker(), "utf8")).toBe("database disk image is malformed")
    expect(() => cache.closeCaches()).not.toThrow()
    expect(warn.mock.calls).toEqual([[damagedWarning]])
  })

  it("warns once per run when several threads find the database damaged", async () => {
    const values = await damagedDatabase()
    cache.startCacheRun()
    cache.shareCachesWithWorkers()
    vi.resetModules()
    const { reporter } = await import("../src/node/reporter")
    const workerWarn = vi.spyOn(reporter, "warn").mockImplementation(() => {})
    const worker = await import("../src/node/cache")
    worker.setCacheRoot(dir)
    worker.shareCachesWithWorkers()
    try {
      for (const thread of [worker, cache])
        await Promise.all(values.map((_, i) => thread.getCache("plugin-a").get(i)))
      expect(workerWarn.mock.calls).toEqual([[damagedWarning]])
      expect(warn).not.toHaveBeenCalled()
    } finally {
      worker.closeCaches()
    }
  })

  it("leaves a damaged database to the next start when it is opened later (e.g. in a query worker)", async () => {
    const garbage = crypto.randomBytes(8192)
    fs.writeFileSync(file(), garbage)
    // (opened without startCacheRun: other threads and processes may have it open)
    const a = cache.getCache("plugin-a")
    await a.set("key", 1)
    cache.releaseCaches()
    expect(await a.get("key")).toBe(1)
    expect(cache.openPluginCache()).toEqual({ shared: false, error: "file is not a database" })
    expect(fs.readFileSync(file()).equals(garbage)).toBe(true)
    expect(fs.readFileSync(marker(), "utf8")).toBe("file is not a database")
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toMatch(
      /^The plugin cache is damaged and is deleted at the next start/,
    )

    reopen()
    expect(cache.startCacheRun()).toEqual({ reverted: 0, replaced: "file is not a database" })
    expect(cache.openPluginCache()).toEqual({ shared: true })
    expect(listFiles(dir).filter((f) => !f.startsWith("caches.sqlite-"))).toEqual([
      "caches.sqlite",
      "caches.sqlite.unsynced",
      "caches/",
      "caches/plugin-a/",
    ])
  })

  it("does not try to open the database again until closeCaches", async () => {
    const file = path.join(dir, "caches.sqlite")
    fs.mkdirSync(file)
    const a = cache.getCache("plugin-a")
    await a.set("key", 1)
    // (SQLite could open it now)
    fs.rmdirSync(file)
    cache.releaseCaches()
    expect(await a.get("key")).toBe(1)
    await cache.getCache("plugin-b").set("key", 2)
    cache.persistCaches()
    expect(fs.existsSync(file)).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    // closed (e.g. bootstrap deleted the caches): opened again, the entries in memory are gone
    cache.closeCaches()
    cache.setCacheRoot(dir)
    expect(await cache.getCache("plugin-a").get("key")).toBeUndefined()
    await cache.getCache("plugin-a").set("key", 3)
    cache.closeCaches()
    cache.setCacheRoot(dir)
    expect(await cache.getCache("plugin-a").get("key")).toBe(3)
    expect(fs.statSync(file).isFile()).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it("tells whether the caches are shared with the other threads (openPluginCache)", () => {
    expect(cache.openPluginCache()).toEqual({ shared: true })
    expect(fs.statSync(path.join(dir, "caches.sqlite")).isFile()).toBe(true)
    cache.closeCaches()
    const other = path.join(dir, "other")
    fs.mkdirSync(path.join(other, "caches.sqlite"), { recursive: true })
    cache.setCacheRoot(other)
    expect(cache.openPluginCache()).toEqual({ shared: false, error: expect.stringMatching(/\S/) })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain(cache.openPluginCache().error)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it("creates the database of the caches in use when they are persisted", () => {
    // (the main thread creates it before the query workers start: threads that create it at the
    // same time can fail with "database is locked")
    cache.getCache("plugin-a")
    cache.persistCaches()
    expect(fs.statSync(path.join(dir, "caches.sqlite")).isFile()).toBe(true)
  })

  it("flushes and closes the backend of every cache root", async () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "lg-cache-backend-"))
    /** what the database of `root` holds (read by another module instance) */
    const stored = async (root: string) => {
      vi.resetModules()
      const reader = await import("../src/node/cache")
      reader.setCacheRoot(root)
      try {
        return await reader.getCache("plugin-a").get("key")
      } finally {
        reader.closeCaches()
      }
    }
    try {
      await cache.getCache("plugin-a").set("key", "first root")
      cache.setCacheRoot(other)
      await cache.getCache("plugin-a").set("key", "second root")
      cache.persistCaches()
      expect(await stored(dir)).toBe("first root")
      expect(await stored(other)).toBe("second root")
      await cache.getCache("plugin-a").set("key", "second root again")
      cache.setCacheRoot(dir)
      await cache.getCache("plugin-a").set("key", "first root again")
      cache.closeCaches()
      expect(await stored(dir)).toBe("first root again")
      expect(await stored(other)).toBe("second root again")
    } finally {
      fs.rmSync(other, { recursive: true, force: true })
    }
  })

  it("uses SQLite with LITTLE_GATSBY_CACHE=v8 (no snapshot files)", async () => {
    vi.stubEnv("LITTLE_GATSBY_CACHE", "v8")
    await cache.getCache("plugin-a").set("key", { list: [1, 2] })
    cache.closeCaches()
    cache.setCacheRoot(dir)
    expect(await cache.getCache("plugin-a").get("key")).toEqual({ list: [1, 2] })
    cache.closeCaches()
    expect(listFiles(dir).filter((f) => !f.startsWith("caches.sqlite-"))).toEqual([
      "caches.sqlite",
      "caches/",
      "caches/plugin-a/",
    ])
    expect(warn).not.toHaveBeenCalled()
  })
})
