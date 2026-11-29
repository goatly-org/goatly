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
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-cache-backend-"))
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

  const lsm = () => path.join(dir, "caches-lsm")
  const meta = () => path.join(lsm(), "meta.sqlite")
  /** what keeps the plugin cache from being opened, and the path it leaves (relative to `dir`) */
  const unopenable = {
    "caches-lsm is a file": () => {
      fs.writeFileSync(lsm(), crypto.randomBytes(64))
      return "caches-lsm"
    },
    "meta.sqlite is a directory": () => {
      fs.mkdirSync(meta(), { recursive: true })
      return "caches-lsm/meta.sqlite/"
    },
    "meta.sqlite is not a database": () => {
      fs.mkdirSync(lsm())
      fs.writeFileSync(meta(), crypto.randomBytes(8192))
      return "caches-lsm/meta.sqlite"
    },
  }

  it.each(Object.keys(unopenable))("keeps the entries in memory when %s", async (kind) => {
    const left = unopenable[kind as keyof typeof unopenable]()
    const file = path.join(dir, left)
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
    // nothing else is written, and what kept it from being opened is left as it was
    expect(listFiles(dir)).toEqual(
      [
        ...(left.startsWith("caches-lsm/") ? ["caches-lsm/"] : []),
        left,
        "caches/",
        "caches/plugin-a/",
        "caches/plugin-b/",
      ].sort(),
    )
    if (before) expect(fs.readFileSync(file).equals(before)).toBe(true)
  })

  it("does not try to open the plugin cache again until closeCaches", async () => {
    fs.mkdirSync(meta(), { recursive: true })
    const a = cache.getCache("plugin-a")
    await a.set("key", 1)
    // (SQLite could open it now)
    fs.rmdirSync(meta())
    cache.releaseCaches()
    expect(await a.get("key")).toBe(1)
    await cache.getCache("plugin-b").set("key", 2)
    cache.persistCaches()
    expect(fs.existsSync(meta())).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    // closed (e.g. bootstrap deleted the caches): opened again, the entries in memory are gone
    cache.closeCaches()
    cache.setCacheRoot(dir)
    cache.startCacheRun()
    expect(await cache.getCache("plugin-a").get("key")).toBeUndefined()
    await cache.getCache("plugin-a").set("key", 3)
    await cache.commitCacheRun()
    cache.closeCaches()
    cache.setCacheRoot(dir)
    cache.startCacheRun()
    expect(await cache.getCache("plugin-a").get("key")).toBe(3)
    expect(fs.statSync(meta()).isFile()).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it("tells whether the caches are shared with the other threads (openPluginCache)", () => {
    expect(cache.openPluginCache()).toEqual({ shared: true })
    expect(fs.statSync(meta()).isFile()).toBe(true)
    cache.closeCaches()
    const other = path.join(dir, "other")
    fs.mkdirSync(path.join(other, "caches-lsm", "meta.sqlite"), { recursive: true })
    cache.setCacheRoot(other)
    expect(cache.openPluginCache()).toEqual({ shared: false, error: expect.stringMatching(/\S/) })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain(cache.openPluginCache().error)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it("creates the manifest of the caches in use when they are persisted", () => {
    // (the main thread creates it before the query workers start)
    cache.getCache("plugin-a")
    cache.persistCaches()
    expect(fs.statSync(meta()).isFile()).toBe(true)
  })

  it("flushes and closes the backend of every cache root", async () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-cache-backend-"))
    const { DatabaseSync } = await import("node:sqlite")
    /** the values of "key" in the run files of `root` (flushed: read with a connection of its own) */
    const stored = (root: string) => {
      const files = fs
        .readdirSync(path.join(root, "caches-lsm"))
        .filter((f) => f.startsWith("run-"))
      return files.flatMap((f) => {
        const db = new DatabaseSync(path.join(root, "caches-lsm", f), { readOnly: true })
        try {
          return db
            .prepare("SELECT value FROM cache WHERE name = 'plugin-a' AND key = 'key'")
            .all()
            .map((row: any) => Buffer.from(row.value as Uint8Array).toString("latin1"))
        } finally {
          db.close()
        }
      })
    }
    try {
      cache.startCacheRun()
      await cache.getCache("plugin-a").set("key", "first root")
      cache.setCacheRoot(other)
      cache.startCacheRun()
      await cache.getCache("plugin-a").set("key", "second root")
      cache.persistCaches()
      expect(stored(dir)).toEqual([expect.stringContaining("first root")])
      expect(stored(other)).toEqual([expect.stringContaining("second root")])
      await cache.getCache("plugin-a").set("key", "second root again")
      cache.setCacheRoot(dir)
      await cache.getCache("plugin-a").set("key", "first root again")
      cache.closeCaches()
      expect(stored(dir)).toEqual([expect.stringContaining("first root again")])
      expect(stored(other)).toEqual([expect.stringContaining("second root again")])
    } finally {
      fs.rmSync(other, { recursive: true, force: true })
    }
  })
})
