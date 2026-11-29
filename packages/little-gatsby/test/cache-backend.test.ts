import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest"
import { slash } from "../src/node/utils/paths"

// (a fresh module per test: the cache warns once per thread)
let cache: typeof import("../src/node/cache")
let warn: MockInstance<(text: string) => void>

/** every path below `dir`, relative to it (directories end with a slash) */
function listFiles(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .map(
      (e) =>
        slash(path.relative(dir, path.join(e.parentPath, e.name))) + (e.isDirectory() ? "/" : ""),
    )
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
    "not a database": (file: string) => fs.writeFileSync(file, crypto.randomBytes(8192)),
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
