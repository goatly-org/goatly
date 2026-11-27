import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest"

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

  const unopenable = {
    "a directory": (file: string) => fs.mkdirSync(file),
  }

  it.each(Object.keys(unopenable))(
    "keeps the entries in memory when caches.sqlite is %s",
    async (kind) => {
      const file = path.join(dir, "caches.sqlite")
      unopenable[kind as keyof typeof unopenable](file)
      const before = fs.statSync(file).isFile() ? fs.readFileSync(file) : undefined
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
        /^The plugin cache could not be opened, cache entries are kept in memory for this run only: \S/,
      )
      // nothing else is written (no snapshot files), and caches.sqlite is left as it was
      expect(listFiles(dir)).toEqual(
        before
          ? ["caches.sqlite", "caches/", "caches/plugin-a/", "caches/plugin-b/"]
          : ["caches.sqlite/", "caches/", "caches/plugin-a/", "caches/plugin-b/"],
      )
      if (before) expect(fs.readFileSync(file).equals(before)).toBe(true)
    },
  )

  const file = () => path.join(dir, "caches.sqlite")
  const damagedWarning = (error: string) =>
    `The cache is damaged and is deleted at the next start. Until then plugins miss some or all of its entries, so this build's output may be incomplete or outdated: ${error}`
  /** overwrites the pages of caches.sqlite (4 KB, numbered from 1 like SQLite's) `which` selects */
  const damagePages = (
    which: (page: number) => boolean,
    content = () => crypto.randomBytes(4096),
  ) => {
    const fd = fs.openSync(file(), "r+")
    try {
      for (let page = 1; page <= fs.fstatSync(fd).size / 4096; page++)
        if (which(page)) fs.writeSync(fd, content(), 0, 4096, (page - 1) * 4096)
    } finally {
      fs.closeSync(fd)
    }
  }
  /**
   * 300 entries of 3 KB written (one per page), then every fourth page from page 10 on damaged
   * (about one in four entries can't be read), or only the page of entry `only`. Returns the values.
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
    damagePages(damaged)
    cache.setCacheRoot(dir)
    return values
  }
  /** what another thread reads (a new module instance, e.g. a query worker), and its warnings */
  const elsewhere = async (keys: number[]) => {
    vi.resetModules()
    const { reporter } = await import("../src/node/reporter")
    const warned = vi.spyOn(reporter, "warn").mockImplementation(() => {})
    const other = await import("../src/node/cache")
    other.setCacheRoot(dir)
    try {
      const values = await Promise.all(keys.map((key) => other.getCache("plugin-a").get(key)))
      return { values, warnings: warned.mock.calls.map(([text]) => text) }
    } finally {
      other.closeCaches()
    }
  }

  it("serves misses from a database that is not a database, and records it for the next start", async () => {
    const garbage = crypto.randomBytes(8192)
    fs.writeFileSync(file(), garbage)
    // (opened during a run, e.g. by a query worker: it runs, with misses)
    const a = cache.getCache("plugin-a")
    await a.set("key", 1)
    cache.persistCaches()
    expect(await a.get("key")).toBeUndefined()
    expect(cache.openPluginCache()).toEqual({ shared: false, damaged: true })
    expect(cache.readCacheDamage(dir)).toBe("file is not a database")
    expect(warn.mock.calls).toEqual([[damagedWarning("file is not a database")]])
    // (left as it is: bootstrap deletes it with the rest of the cache)
    expect(fs.readFileSync(file()).equals(garbage)).toBe(true)
  })

  it.each([
    ["not a database", "file is not a database"],
    ["damaged in its log of uncommitted writes", "database disk image is malformed"],
  ])(
    "records a database that is %s when the run starts, without a warning (bootstrap reports it)",
    async (kind, error) => {
      if (kind === "not a database") fs.writeFileSync(file(), crypto.randomBytes(8192))
      else {
        cache.startCacheRun()
        for (let i = 0; i < 300; i++) await cache.getCache("plugin-a").set(i, i)
        // (not committed: logged, the next start reverts them)
        cache.closeCaches()
        damagePages(
          (page) => page > 1,
          () => Buffer.alloc(4096),
        )
        cache.setCacheRoot(dir)
      }
      expect(cache.startCacheRun()).toBe(0)
      expect(cache.readCacheDamage(dir)).toBe(error)
      expect(cache.openPluginCache()).toEqual({ shared: false, damaged: true })
      expect(await cache.getCache("plugin-a").get(1)).toBeUndefined()
      expect(warn).not.toHaveBeenCalled()
    },
  )

  it("reads misses once a read finds the database damaged, and drops the writes, never an older value", async () => {
    const values = await damagedDatabase(150)
    expect(cache.startCacheRun()).toBe(0)
    const a = cache.getCache("plugin-a")
    const read = await Promise.allSettled(values.map((_, i) => a.get(i)))
    expect(read.filter((r) => r.status === "rejected")).toEqual([])
    const results = read.map((r) => (r as PromiseFulfilledResult<unknown>).value)
    // read until entry 150's damaged page, misses from then on (also of the entries on intact pages)
    expect(results.slice(0, 150)).toEqual(values.slice(0, 150))
    expect(results.slice(150)).toEqual(values.slice(150).map(() => undefined))
    expect(cache.readCacheDamage(dir)).toBe("database disk image is malformed")
    expect(warn.mock.calls).toEqual([[damagedWarning("database disk image is malformed")]])
    // (the page queries run in the main thread then: another thread may read older values)
    expect(cache.openPluginCache()).toEqual({ shared: false, damaged: true })

    for (const i of values.keys()) await a.set(i, Buffer.from(`new ${i}`))
    await a.reset()
    await cache.commitCacheRun()
    cache.releaseCaches()
    expect(await Promise.all(values.map((_, i) => a.get(i)))).toEqual(values.map(() => undefined))
    // another thread warns once too, when it finds the damage
    expect((await elsewhere([0, 150, 299])).warnings).toEqual([
      damagedWarning("database disk image is malformed"),
    ])
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it("drops a write batch that finds the database damaged, and reads misses from then on", async () => {
    const values = await damagedDatabase(150)
    expect(cache.startCacheRun()).toBe(0)
    const a = cache.getCache("plugin-a")
    // (none read: the batch needs entry 150's damaged page, SQLite rejects it as a whole)
    for (const i of values.keys()) await a.set(i, Buffer.from(`new ${i}`))
    cache.persistCaches()
    expect(warn.mock.calls).toEqual([[damagedWarning("database disk image is malformed")]])
    // neither the new values nor the older ones the database still has
    expect(await Promise.all(values.map((_, i) => a.get(i)))).toEqual(values.map(() => undefined))
    expect(cache.readCacheDamage(dir)).toBe("database disk image is malformed")
    // the later writes are dropped, not written (another thread reads what the database had)
    await a.set(0, "later")
    cache.persistCaches()
    expect((await elsewhere([0])).values).toEqual([values[0]])
  })

  it("resolves a reset that finds the database damaged, and reads misses from then on", async () => {
    await damagedDatabase()
    cache.startCacheRun()
    const a = cache.getCache("plugin-a")
    // (its log of the entries reads them all)
    await expect(a.reset()).resolves.toBeUndefined()
    expect(warn.mock.calls).toEqual([[damagedWarning("database disk image is malformed")]])
    expect(await a.get(1)).toBeUndefined()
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
