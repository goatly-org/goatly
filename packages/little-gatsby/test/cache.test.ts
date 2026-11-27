import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  closeCaches,
  commitCacheRun,
  getCache,
  openBuiltinSqlite,
  persistCaches,
  readCacheDamage,
  setCacheRoot,
  startCacheRun,
  vacuumCaches,
} from "../src/node/cache"

describe("plugin cache (SQLite)", () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-cache-"))
    setCacheRoot(dir)
  })
  afterEach(() => {
    closeCaches()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it("keeps values for the next run", async () => {
    await getCache("plugin-a").set("key", { html: "<p>a</p>", list: [1, 2] })
    await getCache("plugin-b").set("key", "b")
    closeCaches()
    setCacheRoot(dir)
    expect(await getCache("plugin-a").get("key")).toEqual({ html: "<p>a</p>", list: [1, 2] })
    expect(await getCache("plugin-b").get("key")).toBe("b")
  })

  it("stores large values without much overhead (rowid table)", async () => {
    const cache = getCache("plugin-a")
    const value = "x".repeat(6000)
    for (let i = 0; i < 2000; i++) await cache.set(`key-${i}`, `${i}:${value}`)
    closeCaches()
    // (a WITHOUT ROWID table needs about 1.45 times the size of 6 KB values)
    const size = fs.statSync(path.join(dir, "caches.sqlite")).size
    expect(size / (2000 * 6000)).toBeLessThan(1.25)
    setCacheRoot(dir)
    expect(await getCache("plugin-a").get("key-1999")).toBe(`1999:${value}`)
  })

  const file = () => path.join(dir, "caches.sqlite")
  /** the database's layout, read by a connection of its own */
  const layout = () => {
    const db = openBuiltinSqlite(file())!
    const pragma = (name: string) => Number(Object.values(db.prepare(`PRAGMA ${name}`).get())[0])
    try {
      return {
        pageSize: pragma("page_size"),
        autoVacuum: pragma("auto_vacuum"),
        pages: pragma("page_count"),
        free: pragma("freelist_count"),
      }
    } finally {
      db.close()
    }
  }
  const values = Array.from({ length: 200 }, () => crypto.randomBytes(3000))
  /**
   * two runs that write every entry, committed: the second one's commit frees the undo log's copies
   * of the first one's values
   */
  const overwrite = async () => {
    for (const run of [0, 1]) {
      startCacheRun()
      for (const [i, value] of values.entries())
        await getCache("plugin-a").set(i, run ? Buffer.from(value).reverse() : value)
      await commitCacheRun()
    }
  }
  const read = () => Promise.all(values.map((_, i) => getCache("plugin-a").get(i)))

  it("creates a new database with incremental auto-vacuum, opens it again without writing", async () => {
    await getCache("plugin-a").set("key", 1)
    persistCaches()
    expect(layout()).toMatchObject({ autoVacuum: 2, free: 0 })
    // opened again (e.g. by a query worker): no write, which would make every other connection
    // drop its decoded values
    closeCaches()
    const db = openBuiltinSqlite(file())!
    const version = () => db.prepare("PRAGMA data_version").get().data_version
    const before = version()
    setCacheRoot(dir)
    expect(await getCache("plugin-a").get("key")).toBe(1)
    expect(version()).toBe(before)
    db.close()
  })

  it("gives the free pages back at the end of a run (vacuumCaches)", async () => {
    await overwrite()
    const before = layout()
    expect(before.free).toBeGreaterThan(before.pages / 3)
    vacuumCaches()
    closeCaches()
    const after = layout()
    expect(after).toMatchObject({ free: 0, pages: before.pages - before.free })
    // (the file truncated)
    expect(fs.statSync(file()).size).toBe(after.pages * after.pageSize)
    setCacheRoot(dir)
    expect(await read()).toEqual(values.map((value) => Buffer.from(value).reverse()))
  })

  it("records damage the vacuum finds, without failing the run", async () => {
    await overwrite()
    closeCaches()
    // (zeroes over the pointer map, page 2: only the vacuum reads it)
    const fd = fs.openSync(file(), "r+")
    fs.writeSync(fd, Buffer.alloc(4096), 0, 4096, 4096)
    fs.closeSync(fd)
    setCacheRoot(dir)
    expect(await read()).toEqual(values.map((value) => Buffer.from(value).reverse()))
    expect(() => vacuumCaches()).not.toThrow()
    expect(readCacheDamage(dir)).toMatch(/malformed/)
  })
})
