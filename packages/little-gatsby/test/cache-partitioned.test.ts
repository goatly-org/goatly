import crypto from "node:crypto"
import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import { Worker } from "node:worker_threads"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as cache from "../src/node/cache"
import { createSelfContainedNodeCodec } from "../src/node/datastore/codec"

const require = createRequire(import.meta.url)
const codec = createSelfContainedNodeCodec()

type CacheModule = typeof import("../src/node/cache")
type ReporterModule = typeof import("../src/node/reporter")

const pkgDir = path.resolve(import.meta.dirname, "..")
/** the built cache module, for child processes (built before the tests, like the e2e tests' CLI) */
const distCache = pathToFileURL(path.join(pkgDir, "dist/node/cache.js")).href

/** what a layer diff or a file-level sync sees of each file: inode, size, times and content */
function snapshot(dir: string) {
  return new Map(
    fs.readdirSync(dir).map((f) => {
      const stat = fs.statSync(path.join(dir, f))
      const hash = crypto
        .createHash("sha1")
        .update(fs.readFileSync(path.join(dir, f)))
        .digest("hex")
      return [f, `${stat.ino} ${stat.size} ${stat.mtimeMs} ${stat.ctimeMs} ${hash}`]
    }),
  )
}

function diff(before: Map<string, string>, after: Map<string, string>) {
  const names = [...new Set([...before.keys(), ...after.keys()])].sort()
  return {
    created: names.filter((f) => !before.has(f)),
    modified: names.filter((f) => before.has(f) && after.has(f) && before.get(f) !== after.get(f)),
    deleted: names.filter((f) => !after.has(f)),
  }
}

/**
 * The partitioned layout of the plugin cache (`cacheLayout: "partitioned"`): a SQLite file per run,
 * listed in `meta.sqlite`; files of committed runs are only read, and merged into new files.
 */
describe("partitioned plugin cache", () => {
  let dir: string
  let lsm: string
  /** the processes (and query workers) of a test: connections of their own (fresh modules) */
  let others: CacheModule[]
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-cache-partitioned-"))
    lsm = path.join(dir, "caches-lsm")
    others = []
  })
  afterEach(() => {
    for (const other of others) other.closeCaches()
    cache.closeCaches()
    vi.restoreAllMocks()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  /** a process (or query worker): the cache module with connections of its own */
  const proc = async (): Promise<CacheModule & { reporter: ReporterModule["reporter"] }> => {
    vi.resetModules()
    const c = await import("../src/node/cache")
    const { reporter } = await import("../src/node/reporter")
    c.setCacheLayout("partitioned")
    c.setCacheRoot(dir)
    others.push(c)
    return Object.assign(Object.create(c), { reporter })
  }
  /** a query worker of `main`'s run */
  const worker = async (main: CacheModule) => {
    const w = await proc()
    w.openPluginCache()
    w.setCacheRun(main.getCacheRun())
    return w
  }
  /** a run of a process that ends (commit, merge, close: the end of a build) */
  const build = async (fn: (c: CacheModule) => Promise<void>) => {
    const c = await proc()
    c.startCacheRun()
    await fn(c)
    await c.commitCacheRun()
    c.mergeCacheRuns()
    c.finishCaches()
    return c
  }
  const runFiles = () => fs.readdirSync(lsm).filter((f) => /^run-.*\.sqlite$/.test(f))
  const manifest = () => {
    const { DatabaseSync } = require("node:sqlite")
    const db = new DatabaseSync(path.join(lsm, "meta.sqlite"), { readOnly: true })
    const rows = db.prepare("SELECT run, file, bytes, committed FROM files ORDER BY run").all()
    db.close()
    return rows as { run: number; file: string; bytes: number | null; committed: number }[]
  }
  const committedFiles = () =>
    manifest()
      .filter((r) => r.committed)
      .map((r) => r.file)
  const value = (i: number, run = 0) => ({ i, run, text: "x".repeat(1000) })

  it("writes a run's entries into a file of its own, read back by the next process", async () => {
    await build(async (c) => {
      for (let i = 0; i < 300; i++) await c.getCache("plugin-a").set(`key-${i}`, { i })
      for (let i = 0; i < 50; i++) await c.getCache("plugin-b").set(i, `b${i}`)
      await c.getCache("plugin-a").del("key-1")
    })
    expect(fs.existsSync(path.join(dir, "caches.sqlite"))).toBe(false)
    expect(fs.readdirSync(lsm).sort()).toEqual(["meta.sqlite", runFiles()[0]].sort())
    expect(manifest().filter((r) => r.committed)).toHaveLength(1)

    const next = await proc()
    expect(next.startCacheRun()).toBe(0)
    for (let i = 2; i < 300; i++)
      expect(await next.getCache("plugin-a").get(`key-${i}`)).toEqual({ i })
    expect(await next.getCache("plugin-a").get("key-1")).toBeUndefined()
    expect(await next.getCache("plugin-b").get("7")).toBe("b7")
  })

  it("a build that writes nothing modifies only meta.sqlite", async () => {
    await build(async (c) => {
      for (let i = 0; i < 300; i++) await c.getCache("plugin").set(`key-${i}`, value(i))
    })
    const before = snapshot(lsm)
    await build(async (c) => {
      for (let i = 0; i < 300; i++)
        expect(await c.getCache("plugin").get(`key-${i}`)).toEqual(value(i))
    })
    expect(diff(before, snapshot(lsm))).toEqual({
      created: [],
      modified: ["meta.sqlite"],
      deleted: [],
    })
    // (rollback journal, closed at the end: nothing but the databases)
    expect(fs.readdirSync(lsm).filter((f) => !f.endsWith(".sqlite"))).toEqual([])
  })

  it("a build that writes one key creates one small file and modifies only meta.sqlite", async () => {
    await build(async (c) => {
      for (let i = 0; i < 300; i++) await c.getCache("plugin").set(`key-${i}`, value(i))
    })
    const before = snapshot(lsm)
    await build(async (c) => {
      for (let i = 0; i < 300; i++) await c.getCache("plugin").get(`key-${i}`)
      await c.getCache("plugin").set("key-5", "changed")
    })
    const changes = diff(before, snapshot(lsm))
    expect(changes.modified).toEqual(["meta.sqlite"])
    expect(changes.deleted).toEqual([])
    expect(changes.created).toHaveLength(1)
    expect(changes.created[0]).toMatch(/^run-\d+\.sqlite$/)
    expect(fs.statSync(path.join(lsm, changes.created[0]!)).size).toBeLessThan(64 * 1024)

    const next = await proc()
    next.startCacheRun()
    expect(await next.getCache("plugin").get("key-5")).toBe("changed")
    expect(await next.getCache("plugin").get("key-6")).toEqual(value(6))
  })

  it("a start discards a run that did not commit: its file goes, and its writes", async () => {
    await build(async (c) => {
      for (let i = 0; i < 20; i++) await c.getCache("plugin").set(`key-${i}`, "committed")
      await c.getCache("other").set("key", "committed")
    })
    const committed = runFiles()
    const failed = await proc()
    failed.startCacheRun()
    for (let i = 0; i < 10; i++) await failed.getCache("plugin").set(`key-${i}`, "uncommitted")
    for (let i = 10; i < 15; i++) await failed.getCache("plugin").del(`key-${i}`)
    await failed.getCache("plugin").set("added", 1)
    await failed.getCache("other").reset()
    // (the write-behind wrote them, then the process was killed before its nodes were persisted)
    failed.persistCaches()
    expect(await failed.getCache("plugin").get("key-1")).toBe("uncommitted")
    expect(await failed.getCache("other").get("key")).toBeUndefined()
    expect(runFiles()).toHaveLength(2)

    const next = await proc()
    // (10 sets, 5 deletes, 1 new key and a reset)
    expect(next.startCacheRun()).toBe(17)
    for (let i = 0; i < 20; i++)
      expect(await next.getCache("plugin").get(`key-${i}`)).toBe("committed")
    expect(await next.getCache("plugin").get("added")).toBeUndefined()
    expect(await next.getCache("other").get("key")).toBe("committed")
    expect(runFiles().filter((f) => f !== `run-${next.getCacheRun()}.sqlite`)).toEqual(committed)
    expect(next.startCacheRun()).toBe(0)
  })

  it("leaves the previous state when killed between persisting the nodes and the commit", async () => {
    await build(async (c) => {
      await c.getCache("source").set("token", "v1")
      for (let i = 0; i < 200; i++) await c.getCache("source").set(`data-${i}`, "v1")
    })
    const marker = path.join(dir, "persisted")
    const script = `
      process.emitWarning = () => {}
      const fs = await import("node:fs")
      const cache = await import(${JSON.stringify(distCache)})
      cache.setCacheLayout("partitioned")
      cache.setCacheRoot(${JSON.stringify(dir)})
      cache.startCacheRun()
      const source = cache.getCache("source")
      await source.set("token", "v2")
      for (let i = 0; i < 200; i++) await source.set("data-" + i, "v2")
      await cache.commitCacheRun(async () => {
        fs.writeFileSync(${JSON.stringify(marker)}, "nodes")
        process.kill(process.pid, "SIGKILL")
      })
    `
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
    })
    expect(child.signal, child.stderr).toBe("SIGKILL")
    expect(fs.existsSync(marker)).toBe(true)
    expect(runFiles().length).toBeGreaterThanOrEqual(2)

    const next = await proc()
    expect(next.startCacheRun()).toBe(201)
    expect(await next.getCache("source").get("token")).toBe("v1")
    expect(await next.getCache("source").get("data-7")).toBe("v1")
    expect(runFiles().filter((f) => f !== `run-${next.getCacheRun()}.sqlite`)).toHaveLength(1)
  })

  it("a start removes the file and the hot journal of a run killed while writing", async () => {
    await build(async (c) => {
      await c.getCache("plugin").set("key", "committed")
    })
    const failed = await proc()
    failed.startCacheRun()
    await failed.getCache("plugin").set("key", "uncommitted")
    failed.persistCaches()
    const file = path.join(lsm, `run-${failed.getCacheRun()}.sqlite`)
    // a write cut short: the changed pages are in the file (a tiny page cache spills them), the
    // original ones in the journal
    const script = `
      process.emitWarning = () => {}
      const { DatabaseSync } = require("node:sqlite")
      const db = new DatabaseSync(process.argv[1])
      db.exec("PRAGMA cache_size = 1")
      db.exec("BEGIN IMMEDIATE")
      const insert = db.prepare("INSERT OR REPLACE INTO cache (name, key, value) VALUES ('plugin', ?, ?)")
      for (let i = 0; i < 200; i++) insert.run("filler-" + i, Buffer.alloc(8192, 1))
      process.kill(process.pid, "SIGKILL")
    `
    spawnSync(process.execPath, ["-e", script, file])
    expect(fs.existsSync(`${file}-journal`)).toBe(true)

    const next = await proc()
    expect(next.startCacheRun()).toBe(1)
    expect(await next.getCache("plugin").get("key")).toBe("committed")
    expect(fs.readdirSync(lsm).filter((f) => !f.endsWith(".sqlite"))).toEqual([])
    expect(fs.existsSync(file)).toBe(false)
  })

  it("a start keeps what query workers and scopes wrote in a run that did not commit", async () => {
    await build(async (c) => {
      await c.getCache("source").set("token", "v1")
      for (let i = 0; i < 700; i++) await c.getCache("remark").set(`ast-${i}`, value(i, 1))
    })
    const failed = await proc()
    failed.startCacheRun()
    const remark = failed.getCache("remark")
    await failed.getCache("source").set("token", "v2")
    // (buffered when the scope starts: logged)
    await remark.set("ast-0", value(0, 2))
    await failed.withPermanentCacheWrites(async () => {
      // (more than a batch: the write-behind writes inside the scope)
      for (let i = 1; i <= 600; i++) await remark.set(`ast-${i}`, value(i, 2))
    })
    // overlapping scopes: permanent until the last one has ended
    let endFirst!: () => void
    let endSecond!: () => void
    const first = failed.withPermanentCacheWrites(() => new Promise<void>((r) => (endFirst = r)))
    const second = failed.withPermanentCacheWrites(() => new Promise<void>((r) => (endSecond = r)))
    await remark.del("ast-601")
    endFirst()
    await first
    await remark.set("ast-602", value(602, 2))
    endSecond()
    await second
    // (a scope that throws: its writes are permanent too)
    await expect(
      failed.withPermanentCacheWrites(async () => {
        await remark.set("ast-603", value(603, 2))
        throw new Error("query failed")
      }),
    ).rejects.toThrow("query failed")
    await remark.set("ast-604", value(604, 2))
    const w = await worker(failed)
    await w.getCache("remark").set("ast-605", value(605, 2))
    w.finishCaches()
    // (the write-behind wrote them, then the process was killed before its nodes were persisted)
    failed.persistCaches()

    const next = await proc()
    // (the token, ast-0 and ast-604: logged)
    expect(next.startCacheRun()).toBe(3)
    const kept = next.getCache("remark")
    expect(await next.getCache("source").get("token")).toBe("v1")
    expect(await kept.get("ast-0")).toEqual(value(0, 1))
    for (let i = 1; i <= 600; i++) expect(await kept.get(`ast-${i}`)).toEqual(value(i, 2))
    expect(await kept.get("ast-601")).toBeUndefined()
    expect(await kept.get("ast-602")).toEqual(value(602, 2))
    expect(await kept.get("ast-603")).toEqual(value(603, 2))
    expect(await kept.get("ast-604")).toEqual(value(604, 1))
    expect(await kept.get("ast-605")).toEqual(value(605, 2))
    // (copied into the starting run's file: no other file is created)
    expect(runFiles().sort()).toEqual(["run-1.sqlite", `run-${next.getCacheRun()}.sqlite`])
    await next.commitCacheRun()
    next.finishCaches()
    const after = await proc()
    expect(after.startCacheRun()).toBe(0)
    expect(await after.getCache("remark").get("ast-605")).toEqual(value(605, 2))
  })

  it("keeps a key when all the run's writes of it were permanent, a reset() when its first was", async () => {
    await build(async (c) => {
      for (const name of ["a", "b", "c", "d"]) await c.getCache(name).set("old", "v1")
      for (const key of ["logged-first", "permanent-first", "deleted"])
        await c.getCache("a").set(key, "v1")
    })
    const failed = await proc()
    failed.startCacheRun()
    const permanently = (fn: () => Promise<unknown>) => failed.withPermanentCacheWrites(fn)
    const a = failed.getCache("a")
    // (as with the undo log: the key goes back to its state before the run)
    await a.set("logged-first", "logged")
    await permanently(() => a.set("logged-first", "permanent"))
    // (unlike the undo log, which keeps the permanent value: lost)
    await permanently(() => a.set("permanent-first", "permanent"))
    await a.set("permanent-first", "logged")
    await permanently(() => a.del("deleted"))
    // a logged reset, then a permanent one: not kept, the writes after them are
    await failed.getCache("b").reset()
    await permanently(async () => {
      await failed.getCache("b").reset()
      await failed.getCache("b").set("new", "permanent")
    })
    // a permanent reset, then a logged one: kept
    await permanently(() => failed.getCache("c").reset())
    await failed.getCache("c").reset()
    failed.persistCaches()

    const next = await proc()
    // (a's logged-first and permanent-first, b's reset)
    expect(next.startCacheRun()).toBe(3)
    expect(await next.getCache("a").get("logged-first")).toBe("v1")
    expect(await next.getCache("a").get("permanent-first")).toBe("v1")
    expect(await next.getCache("a").get("deleted")).toBeUndefined()
    expect(await next.getCache("b").get("old")).toBe("v1")
    expect(await next.getCache("b").get("new")).toBe("permanent")
    expect(await next.getCache("c").get("old")).toBeUndefined()
    expect(await next.getCache("d").get("old")).toBe("v1")
  })

  it("keeps the permanent writes of several runs that did not commit, the later ones winning", async () => {
    await build(async (c) => {
      await c.getCache("a").set("key", "v1")
      await c.getCache("b").set("old", "v1")
    })
    const failed = await proc()
    failed.startCacheRun()
    const w1 = await worker(failed)
    await w1.getCache("a").set("key", "first")
    await w1.getCache("a").set("only-first", "first")
    await w1.getCache("b").set("first", "first")
    w1.finishCaches()
    // a persist that failed: the first run is not committed, the next one starts
    await expect(
      failed.commitCacheRun(async () => {
        throw new Error("disk full")
      }),
    ).rejects.toThrow("disk full")
    const w2 = await worker(failed)
    await w2.getCache("a").set("key", "second")
    // (also hides what was kept of the first run)
    await w2.getCache("b").reset()
    w2.finishCaches()
    failed.closeCaches()

    const next = await proc()
    expect(next.startCacheRun()).toBe(0)
    expect(await next.getCache("a").get("key")).toBe("second")
    expect(await next.getCache("a").get("only-first")).toBe("first")
    expect(await next.getCache("b").get("first")).toBeUndefined()
    expect(await next.getCache("b").get("old")).toBeUndefined()
    // what a start kept is kept again when its run fails too
    const w3 = await worker(next)
    await w3.getCache("a").set("third", "third")
    w3.finishCaches()
    next.closeCaches()
    const last = await proc()
    expect(last.startCacheRun()).toBe(0)
    expect(await last.getCache("a").get("key")).toBe("second")
    expect(await last.getCache("a").get("third")).toBe("third")
  })

  it("keeps nothing of a run older than a committed file, which may have newer values", async () => {
    const a = await proc()
    a.startCacheRun()
    const w = await worker(a)
    await w.getCache("plugin").set("key", "a")
    w.finishCaches()
    // b's start fails, so it doesn't discard a's run: b starts its run at the first write
    const { DatabaseSync } = require("node:sqlite")
    const meta = new DatabaseSync(path.join(lsm, "meta.sqlite"))
    meta.exec("CREATE TRIGGER fail BEFORE INSERT ON cache_runs BEGIN SELECT RAISE(ABORT, 'x'); END")
    const b = await proc()
    vi.spyOn(b.reporter, "warn").mockImplementation(() => {})
    b.startCacheRun()
    meta.exec("DROP TRIGGER fail")
    meta.close()
    await b.getCache("plugin").set("key", "b")
    await b.commitCacheRun()
    b.finishCaches()
    // (and b's next run, listed without a file: nothing to keep)
    const listed = manifest().filter((r) => !r.committed)
    expect(listed.map((r) => fs.existsSync(path.join(lsm, r.file)))).toEqual([true, false])

    const next = await proc()
    expect(next.startCacheRun()).toBe(1)
    expect(await next.getCache("plugin").get("key")).toBe("b")
    for (const r of listed) expect(fs.existsSync(path.join(lsm, r.file))).toBe(false)
  })

  for (const damage of ["damaged", "of an earlier version"] as const)
    it(`keeps nothing of a run file that is ${damage}`, async () => {
      await build(async (c) => {
        await c.getCache("plugin").set("key", "v1")
      })
      const failed = await proc()
      failed.startCacheRun()
      const file = path.join(lsm, `run-${failed.getCacheRun()}.sqlite`)
      const w = await worker(failed)
      await w.getCache("plugin").set("key", "v2")
      await w.getCache("plugin").set("other", "v2")
      w.finishCaches()
      failed.closeCaches()
      if (damage === "damaged") fs.writeFileSync(file, Buffer.alloc(8192, 7))
      else {
        const { DatabaseSync } = require("node:sqlite")
        const db = new DatabaseSync(file)
        db.exec("ALTER TABLE cache DROP COLUMN permanent")
        db.exec("ALTER TABLE cache_resets DROP COLUMN permanent")
        db.close()
      }
      const next = await proc()
      // (a damaged file's entries can't be counted)
      expect(next.startCacheRun()).toBe(damage === "damaged" ? 0 : 2)
      expect(await next.getCache("plugin").get("key")).toBe("v1")
      expect(await next.getCache("plugin").get("other")).toBeUndefined()
      expect(fs.existsSync(file)).toBe(false)
    })

  it("keeps the permanent writes of a run killed while writing: its hot journal is rolled back", async () => {
    await build(async (c) => {
      await c.getCache("plugin").set("key", "committed")
    })
    const failed = await proc()
    failed.startCacheRun()
    await failed.getCache("plugin").set("key", "uncommitted")
    const w = await worker(failed)
    await w.getCache("plugin").set("worker", "kept")
    w.finishCaches()
    failed.persistCaches()
    const file = path.join(lsm, `run-${failed.getCacheRun()}.sqlite`)
    const script = `
      process.emitWarning = () => {}
      const { DatabaseSync } = require("node:sqlite")
      const db = new DatabaseSync(process.argv[1])
      db.exec("PRAGMA cache_size = 1")
      db.exec("BEGIN IMMEDIATE")
      const insert = db.prepare("INSERT OR REPLACE INTO cache (name, key, value, permanent) VALUES ('plugin', ?, ?, 1)")
      for (let i = 0; i < 200; i++) insert.run("filler-" + i, Buffer.alloc(8192, 1))
      process.kill(process.pid, "SIGKILL")
    `
    spawnSync(process.execPath, ["-e", script, file])
    expect(fs.existsSync(`${file}-journal`)).toBe(true)

    const next = await proc()
    expect(next.startCacheRun()).toBe(1)
    expect(await next.getCache("plugin").get("key")).toBe("committed")
    expect(await next.getCache("plugin").get("worker")).toBe("kept")
    expect(await next.getCache("plugin").get("filler-0")).toBeUndefined()
    expect(fs.readdirSync(lsm).filter((f) => !f.endsWith(".sqlite"))).toEqual([])
  })

  it("merges committed files of an earlier version, which have no permanent tag", async () => {
    await build(async (c) => {
      for (let i = 0; i < 50; i++) await c.getCache("plugin").set(`key-${i}`, value(i, 1))
      await c.getCache("gone").set("key", 1)
    })
    await build(async (c) => {
      await c.getCache("plugin").set("key-1", value(1, 2))
      await c.getCache("plugin").del("key-2")
      await c.getCache("gone").reset()
    })
    // (as the previous version wrote them)
    const { DatabaseSync } = require("node:sqlite")
    for (const f of committedFiles()) {
      const db = new DatabaseSync(path.join(lsm, f))
      db.exec("ALTER TABLE cache DROP COLUMN permanent")
      db.exec("ALTER TABLE cache_resets DROP COLUMN permanent")
      db.close()
    }
    expect(committedFiles()).toHaveLength(2)
    const c = await proc()
    c.startCacheRun()
    await c.getCache("plugin").set("key-3", value(3, 3))
    await c.commitCacheRun()
    c.setMergePolicy({ maxFiles: 1 })
    c.mergeCacheRuns()
    c.finishCaches()
    expect(committedFiles()).toHaveLength(1)
    const next = await proc()
    next.startCacheRun()
    expect(await next.getCache("plugin").get("key-0")).toEqual(value(0, 1))
    expect(await next.getCache("plugin").get("key-1")).toEqual(value(1, 2))
    expect(await next.getCache("plugin").get("key-2")).toBeUndefined()
    expect(await next.getCache("plugin").get("key-3")).toEqual(value(3, 3))
    expect(await next.getCache("gone").get("key")).toBeUndefined()
  })

  it("query workers write into the run's file: each thread sees what the others flushed", async () => {
    const main = await proc()
    main.startCacheRun()
    await main.getCache("plugin").set("main", 1)
    // (read before the worker wrote it: a miss, then a value in the LRU)
    expect(await main.getCache("plugin").get("worker")).toBeUndefined()
    await main.getCache("plugin").set("shared", "main")
    expect(await main.getCache("plugin").get("shared")).toBe("main")
    main.persistCaches()

    const w = await worker(main)
    expect(await w.getCache("plugin").get("main")).toBe(1)
    await w.getCache("plugin").set("worker", 2)
    await w.getCache("plugin").set("shared", "worker")
    await w.getCache("plugin").del("main")
    w.persistCaches()
    expect(await main.getCache("plugin").get("worker")).toBe(2)
    expect(await main.getCache("plugin").get("shared")).toBe("worker")
    expect(await main.getCache("plugin").get("main")).toBeUndefined()
    // a worker's reset() hides the older files' entries from the main thread too
    await w.getCache("worker-cache").set("k", 1)
    w.persistCaches()
    expect(await main.getCache("worker-cache").get("k")).toBe(1)
    await w.getCache("worker-cache").reset()
    expect(await main.getCache("worker-cache").get("k")).toBeUndefined()
    // … and the main thread's writes are seen by the worker (also a value it has in memory)
    expect(await w.getCache("plugin").get("shared")).toBe("worker")
    await main.getCache("plugin").set("shared", "main again")
    main.persistCaches()
    expect(await w.getCache("plugin").get("shared")).toBe("main again")
    w.finishCaches()
    await main.commitCacheRun()
    main.finishCaches()

    const next = await proc()
    expect(next.startCacheRun()).toBe(0)
    expect(await next.getCache("plugin").get("worker")).toBe(2)
    expect(await next.getCache("plugin").get("shared")).toBe("main again")
    expect(await next.getCache("plugin").get("main")).toBeUndefined()
  })

  it("the main thread sees a worker's file created after it last looked", async () => {
    await build(async (c) => {
      await c.getCache("plugin").set("key", "old")
    })
    const main = await proc()
    main.startCacheRun()
    // (read: no file of this run yet; the old value in the LRU)
    expect(await main.getCache("plugin").get("key")).toBe("old")
    expect(await main.getCache("plugin").get("other")).toBeUndefined()
    const w = await worker(main)
    await w.getCache("plugin").set("key", "new")
    await w.getCache("plugin").set("other", "new")
    w.persistCaches()
    expect(await main.getCache("plugin").get("key")).toBe("new")
    expect(await main.getCache("plugin").get("other")).toBe("new")
  })

  it("sees what a worker thread writes into the run's file, while this thread writes to it", async () => {
    const main = await proc()
    main.startCacheRun()
    const c = main.getCache("plugin")
    for (let i = 0; i < 64; i++) await c.set(`main-${i}`, i)
    main.persistCaches()
    const file = path.join(lsm, `run-${main.getCacheRun()}.sqlite`)
    const writes = Array.from({ length: 64 }, (_, i) => ({ key: `thread-${i}` }))
    const thread = new Worker(
      `
      process.emitWarning = () => {}
      const { workerData } = require("node:worker_threads")
      const { DatabaseSync } = require("node:sqlite")
      for (const w of workerData.writes) {
        const db = new DatabaseSync(workerData.file)
        db.exec("PRAGMA busy_timeout = 60000")
        db.prepare("INSERT OR REPLACE INTO cache (name, key, value) VALUES ('plugin', ?, ?)").run(w.key, w.value)
        db.close()
      }
      `,
      {
        eval: true,
        workerData: {
          file,
          writes: writes.map((w) => ({ ...w, value: new Uint8Array(codec.pack(w.key)) })),
        },
      },
    )
    const exited = new Promise<number>((resolve, reject) => {
      thread.on("error", reject)
      thread.on("exit", resolve)
    })
    // (writes of this thread at the same time: busy_timeout)
    for (let round = 0; round < 5; round++) {
      for (let i = 0; i < 64; i++) await c.set(`main-${i}`, round)
      main.persistCaches()
    }
    expect(await exited).toBe(0)
    for (const { key } of writes) expect(await c.get(key)).toBe(key)
    expect(await c.get("main-63")).toBe(4)
  })

  it("a reset() hides the cache's entries in older files, also once merged", async () => {
    await build(async (c) => {
      for (let i = 0; i < 20; i++) await c.getCache("a").set(`k${i}`, "old")
      await c.getCache("b").set("k0", "b")
      for (let i = 0; i < 300; i++) await c.getCache("c").set(`k${i}`, value(i))
    })
    await build(async (c) => {
      await c.getCache("a").reset()
      await c.getCache("a").set("k1", "new")
    })
    const check = async (c: CacheModule) => {
      expect(await c.getCache("a").get("k0")).toBeUndefined()
      expect(await c.getCache("a").get("k1")).toBe("new")
      expect(await c.getCache("b").get("k0")).toBe("b")
    }
    const next = await proc()
    next.startCacheRun()
    await check(next)
    // (the reset file is newer than a quarter of the other: not merged yet)
    expect(committedFiles()).toHaveLength(2)
    next.setMergePolicy({ maxFiles: 1 })
    next.mergeCacheRuns()
    next.setMergePolicy()
    expect(committedFiles()).toHaveLength(1)
    await check(next)
    await check(await proc())
  })

  it("merges files in size tiers, and a build only ever creates and deletes files", async () => {
    await build(async (c) => {
      for (let i = 0; i < 400; i++) await c.getCache("plugin").set(`key-${i}`, value(i))
    })
    let before = snapshot(lsm)
    let counts: number[] = []
    for (let run = 1; run <= 30; run++) {
      await build(async (c) => {
        for (let i = 0; i < 3; i++)
          await c.getCache("plugin").set(`key-${(run * 7 + i) % 400}`, value(i, run))
        await c.getCache("plugin").set(`new-${run}`, run)
      })
      const after = snapshot(lsm)
      const changes = diff(before, after)
      expect(changes.modified).toEqual(["meta.sqlite"])
      expect(changes.created.length).toBeGreaterThan(0)
      before = after
      counts.push(runFiles().length)
    }
    // (files shrink by 4× from the base: few of them, and some builds merged)
    expect(Math.max(...counts)).toBeLessThanOrEqual(6)
    expect(new Set(counts).size).toBeGreaterThan(1)
    const next = await proc()
    next.startCacheRun()
    for (let run = 1; run <= 30; run++)
      expect(await next.getCache("plugin").get(`new-${run}`)).toBe(run)
    expect(await next.getCache("plugin").get(`key-${(30 * 7) % 400}`)).toEqual(value(0, 30))
    expect(await next.getCache("plugin").get("key-399")).toEqual(value(399))
  })

  it("more than maxFiles files are merged, the newest first", async () => {
    for (let run = 0; run < 6; run++)
      await build(async (c) => {
        c.setMergePolicy({ maxFiles: 3, ratio: 0 })
        await c.getCache("plugin").set(`key-${run}`, run)
        await c.getCache("plugin").set("shared", run)
      })
    expect(runFiles().length).toBe(3)
    const next = await proc()
    next.startCacheRun()
    for (let run = 0; run < 6; run++)
      expect(await next.getCache("plugin").get(`key-${run}`)).toBe(run)
    expect(await next.getCache("plugin").get("shared")).toBe(5)
    next.setMergePolicy()
  })

  it("another process reads while files are merged: through its open files, and after relisting", async () => {
    // overlapping keys in 8 files
    for (let run = 0; run < 8; run++)
      await build(async (c) => {
        c.setMergePolicy({ maxFiles: 100, ratio: 0 })
        for (let i = 0; i < 100; i++)
          await c.getCache("plugin").set(`key-${(run * 37 + i) % 300}`, run)
        await c.getCache("plugin").set(`only-${run}`, run)
      })
    const merged = runFiles()
    expect(merged).toHaveLength(8)
    const expected = new Map<string, number>()
    for (let run = 0; run < 8; run++) {
      for (let i = 0; i < 100; i++) expected.set(`key-${(run * 37 + i) % 300}`, run)
      expected.set(`only-${run}`, run)
    }
    const readers = [await proc(), await proc()]
    const warns = readers.map((r) => vi.spyOn(r.reporter, "warn").mockImplementation(() => {}))
    for (const r of readers) r.openPluginCache()
    // (lists anew only when a listed file is gone, not because time passed)
    readers[1]!.setRelistInterval(Infinity)
    // every file opened by one reader, only the newest by the other (it has listed the others)
    for (const [key, v] of expected) expect(await readers[0]!.getCache("plugin").get(key)).toBe(v)
    expect(await readers[1]!.getCache("plugin").get("only-7")).toBe(7)
    const script = `
      process.emitWarning = () => {}
      const cache = await import(${JSON.stringify(distCache)})
      cache.setCacheLayout("partitioned")
      cache.setCacheRoot(${JSON.stringify(dir)})
      cache.setMergePolicy({ maxFiles: 1 })
      cache.openPluginCache()
      cache.mergeCacheRuns()
      cache.closeCaches()
    `
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script])
    expect(child.status, String(child.stderr)).toBe(0)
    // (the files the second reader listed are gone: it lists them anew)
    expect(runFiles()).toHaveLength(1)
    for (const f of merged) expect(fs.existsSync(path.join(lsm, f))).toBe(false)
    for (const r of readers)
      for (const [key, v] of expected) expect(await r.getCache("plugin").get(key)).toBe(v)
    for (const warn of warns) expect(warn).not.toHaveBeenCalled()
  })

  it("a listed file that is missing (a torn copy): its entries and older ones are misses, with a warning", async () => {
    await build(async (c) => {
      c.setMergePolicy({ maxFiles: 100, ratio: 0 })
      await c.getCache("plugin").set("base", 1)
      await c.getCache("plugin").set("overwritten", "old")
      for (let i = 0; i < 100; i++) await c.getCache("plugin").set(`filler-${i}`, value(i))
    })
    await build(async (c) => {
      c.setMergePolicy({ maxFiles: 100, ratio: 0 })
      await c.getCache("plugin").set("overwritten", "new")
    })
    await build(async (c) => {
      c.setMergePolicy({ maxFiles: 100, ratio: 0 })
      await c.getCache("plugin").set("newest", 3)
    })
    const files = manifest().filter((r) => r.committed)
    expect(files).toHaveLength(3)
    fs.rmSync(path.join(lsm, files[1]!.file))
    const next = await proc()
    const warn = vi.spyOn(next.reporter, "warn").mockImplementation(() => {})
    next.startCacheRun()
    expect(await next.getCache("plugin").get("newest")).toBe(3)
    // (not the outdated value of the base)
    expect(await next.getCache("plugin").get("overwritten")).toBeUndefined()
    expect(await next.getCache("plugin").get("base")).toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("is missing or damaged"))
    // the next merge unlists it and the older files
    await next.getCache("plugin").set("after", 4)
    await next.commitCacheRun()
    next.mergeCacheRuns()
    next.finishCaches()
    expect(committedFiles()).not.toContain(files[0]!.file)
    expect(committedFiles()).not.toContain(files[1]!.file)
    expect(runFiles()).not.toContain(files[0]!.file)
    const again = await proc()
    const quiet = vi.spyOn(again.reporter, "warn").mockImplementation(() => {})
    again.startCacheRun()
    expect(await again.getCache("plugin").get("newest")).toBe(3)
    expect(await again.getCache("plugin").get("after")).toBe(4)
    expect(await again.getCache("plugin").get("base")).toBeUndefined()
    expect(quiet).not.toHaveBeenCalled()
  })

  for (const [damage, tear] of [
    ["empty", (file: string) => fs.truncateSync(file, 0)],
    ["truncated", (file: string) => fs.truncateSync(file, Math.floor(fs.statSync(file).size / 2))],
    ["not a database", (file: string) => fs.writeFileSync(file, "garbage")],
  ] as const)
    it(`a listed file that is ${damage} (a torn copy): misses, with a warning, unlisted by the next merge`, async () => {
      await build(async (c) => {
        for (let i = 0; i < 300; i++) await c.getCache("plugin").set(`key-${i}`, value(i))
      })
      await build(async (c) => {
        await c.getCache("plugin").set("newer", 2)
      })
      const [base] = committedFiles()
      tear(path.join(lsm, base!))
      const next = await proc()
      const warn = vi.spyOn(next.reporter, "warn").mockImplementation(() => {})
      next.startCacheRun()
      expect(await next.getCache("plugin").get("newer")).toBe(2)
      // (a key on a page that is still there may be read before the damage is found)
      for (let i = 0; i < 300; i++)
        expect([undefined, value(i)]).toContainEqual(await next.getCache("plugin").get(`key-${i}`))
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${base} is missing or damaged`))
      for (const key of ["key-0", "key-150", "key-299", "missing"])
        expect(await next.getCache("plugin").get(key)).toBeUndefined()
      await next.getCache("plugin").set("key-0", "rewritten")
      await next.commitCacheRun()
      next.mergeCacheRuns()
      next.finishCaches()
      expect(runFiles()).not.toContain(base)
      expect(committedFiles()).toHaveLength(1)
      const again = await proc()
      again.startCacheRun()
      expect(await again.getCache("plugin").get("newer")).toBe(2)
      expect(await again.getCache("plugin").get("key-0")).toBe("rewritten")
      expect(await again.getCache("plugin").get("key-1")).toBeUndefined()
    })

  it("a merge finds a damaged file that no read did: unlisted with the older ones, the merge goes on", async () => {
    for (let run = 0; run < 3; run++)
      await build(async (c) => {
        c.setMergePolicy({ maxFiles: 100, ratio: 0 })
        await c.getCache("plugin").set(`key-${run}`, run)
      })
    const [oldest, middle] = committedFiles()
    // (only its first page left: it opens, and its schema reads)
    fs.truncateSync(path.join(lsm, middle!), 4096)
    const c = await proc()
    const warn = vi.spyOn(c.reporter, "warn").mockImplementation(() => {})
    c.startCacheRun()
    await c.getCache("plugin").set("key-3", 3)
    await c.commitCacheRun()
    c.setMergePolicy({ maxFiles: 1 })
    c.mergeCacheRuns()
    c.setMergePolicy()
    c.finishCaches()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${middle} is missing or damaged`))
    expect(runFiles()).toHaveLength(1)
    expect(runFiles()).not.toContain(oldest)
    const next = await proc()
    next.startCacheRun()
    expect(await next.getCache("plugin").get("key-2")).toBe(2)
    expect(await next.getCache("plugin").get("key-3")).toBe(3)
    expect(await next.getCache("plugin").get("key-0")).toBeUndefined()
  })

  it("a start removes unlisted run files and merge outputs once they are old", async () => {
    await build(async (c) => {
      await c.getCache("plugin").set("key", 1)
    })
    const old = Date.now() / 1000 - 3600
    const leftovers = ["run-999.sqlite", "run-998-1000.sqlite-journal", ".tmp-merge-5-6.sqlite"]
    for (const f of leftovers) {
      fs.writeFileSync(path.join(lsm, f), "x")
      fs.utimesSync(path.join(lsm, f), old, old)
    }
    // (being written by another process right now: kept)
    fs.writeFileSync(path.join(lsm, "run-997-1001.sqlite"), "x")
    const next = await proc()
    next.startCacheRun()
    const names = fs.readdirSync(lsm)
    for (const f of leftovers) expect(names).not.toContain(f)
    expect(names).toContain("run-997-1001.sqlite")
    expect(await next.getCache("plugin").get("key")).toBe(1)
  })

  it("a persist that failed: the next commit makes both runs' writes permanent", async () => {
    const c = await proc()
    c.startCacheRun()
    await c.getCache("plugin").set("key", "first")
    await expect(
      c.commitCacheRun(async () => {
        await c.getCache("plugin").set("during", 1)
        throw new Error("disk full")
      }),
    ).rejects.toThrow("disk full")
    // (still read in this process)
    expect(await c.getCache("plugin").get("key")).toBe("first")
    await c.getCache("plugin").set("key", "second")
    await c.commitCacheRun()
    c.finishCaches()
    const next = await proc()
    expect(next.startCacheRun()).toBe(0)
    expect(await next.getCache("plugin").get("key")).toBe("second")
    expect(await next.getCache("plugin").get("during")).toBe(1)
  })

  it("a start that fails: the run is started at the first write, and committed", async () => {
    await build(async (c) => {
      await c.getCache("plugin").set("old", 1)
    })
    const { DatabaseSync } = require("node:sqlite")
    const meta = new DatabaseSync(path.join(lsm, "meta.sqlite"))
    meta.exec("CREATE TRIGGER fail BEFORE INSERT ON cache_runs BEGIN SELECT RAISE(ABORT, 'x'); END")
    meta.close()
    const c = await proc()
    const warn = vi.spyOn(c.reporter, "warn").mockImplementation(() => {})
    expect(c.startCacheRun()).toBe(0)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not start its run"))
    const fixed = new DatabaseSync(path.join(lsm, "meta.sqlite"))
    fixed.exec("DROP TRIGGER fail")
    fixed.close()
    // (also for the query workers, which get the run before the main thread wrote)
    const run = c.getCacheRun()
    expect(run).toBeDefined()
    const w = await worker(c)
    await w.getCache("plugin").set("worker", 3)
    w.persistCaches()
    await c.getCache("plugin").set("new", 2)
    await c.commitCacheRun()
    c.finishCaches()
    expect(warn).toHaveBeenCalledTimes(1)
    const next = await proc()
    next.startCacheRun()
    expect(await next.getCache("plugin").get("old")).toBe(1)
    expect(await next.getCache("plugin").get("new")).toBe(2)
    expect(await next.getCache("plugin").get("worker")).toBe(3)
  })

  it("a commit that fails: the next start discards the run", async () => {
    await build(async (c) => {
      await c.getCache("source").set("token", "v1")
    })
    const c = await proc()
    vi.spyOn(c.reporter, "warn").mockImplementation(() => {})
    c.startCacheRun()
    await c.getCache("source").set("token", "v2")
    const { DatabaseSync } = require("node:sqlite")
    const meta = new DatabaseSync(path.join(lsm, "meta.sqlite"))
    meta.exec(
      "CREATE TRIGGER fail BEFORE UPDATE OF committed ON files BEGIN SELECT RAISE(ABORT, 'x'); END",
    )
    meta.close()
    await c.commitCacheRun()
    c.closeCaches()
    const fixed = new DatabaseSync(path.join(lsm, "meta.sqlite"))
    fixed.exec("DROP TRIGGER fail")
    fixed.close()
    const next = await proc()
    expect(next.startCacheRun()).toBe(1)
    expect(await next.getCache("source").get("token")).toBe("v1")
  })

  it("a run another process discarded meanwhile: its writes are dropped at its commit, with a warning", async () => {
    const a = await proc()
    const warn = vi.spyOn(a.reporter, "warn").mockImplementation(() => {})
    a.startCacheRun()
    await a.getCache("plugin").set("key", "a")
    a.persistCaches()
    // (another process starts: every run that did not commit is discarded)
    const b = await proc()
    expect(b.startCacheRun()).toBe(1)
    await a.commitCacheRun()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("discarded by another process"))
    a.finishCaches()
    b.finishCaches()
    expect(runFiles()).toEqual([])
    const next = await proc()
    next.startCacheRun()
    expect(await next.getCache("plugin").get("key")).toBeUndefined()
  })

  it("writes made after the files were closed (finishCaches) still belong to the run", async () => {
    const c = await proc()
    c.startCacheRun()
    c.finishCaches()
    await c.getCache("plugin").set("late", 1)
    await c.commitCacheRun()
    c.finishCaches()
    const next = await proc()
    expect(next.startCacheRun()).toBe(0)
    expect(await next.getCache("plugin").get("late")).toBe(1)
  })

  it("leaves no journal, -wal or -shm files once closed, also with several connections", async () => {
    const main = await proc()
    main.startCacheRun()
    const w = await worker(main)
    for (let i = 0; i < 100; i++) {
      await main.getCache("a").set(`key-${i}`, i)
      await w.getCache("b").set(`key-${i}`, i)
    }
    main.persistCaches()
    w.persistCaches()
    // (also while open: a rollback journal only exists during a write)
    expect(fs.readdirSync(lsm).filter((f) => !f.endsWith(".sqlite"))).toEqual([])
    w.closeCaches()
    await main.commitCacheRun()
    main.closeCaches()
    expect(fs.readdirSync(lsm).filter((f) => !f.endsWith(".sqlite"))).toEqual([])
  })

  /** overwrites the pages of `file` (4 KB, numbered from 1 like SQLite's) that `which` selects */
  const damagePages = (file: string, which: (page: number) => boolean) => {
    const fd = fs.openSync(file, "r+")
    try {
      for (let page = 1; page <= fs.fstatSync(fd).size / 4096; page++)
        if (which(page)) fs.writeSync(fd, Buffer.alloc(4096, 0xff), 0, 4096, (page - 1) * 4096)
    } finally {
      fs.closeSync(fd)
    }
  }
  const meta = () => path.join(lsm, "meta.sqlite")
  /** the single layout's database and damage marker (never written in this layout) */
  const singleFiles = () => fs.readdirSync(dir).filter((f) => f.startsWith("caches.sqlite"))

  for (const [damage, tear, error] of [
    [
      "not a database",
      (file: string) => fs.writeFileSync(file, crypto.randomBytes(8192)),
      "file is not a database",
    ],
    [
      "truncated",
      (file: string) => fs.truncateSync(file, Math.floor(fs.statSync(file).size / 2)),
      "database disk image is malformed",
    ],
    [
      "damaged in its pages",
      (file: string) => damagePages(file, (page) => page > 1),
      "database disk image is malformed",
    ],
  ] as const)
    it(`replaces a meta.sqlite that is ${damage} when the run starts, with the run files`, async () => {
      await build(async (c) => {
        for (let i = 0; i < 300; i++) await c.getCache("plugin").set(`key-${i}`, value(i))
      })
      await build(async (c) => {
        await c.getCache("plugin").set("newer", 2)
      })
      // (and a run that did not commit)
      const failed = await proc()
      failed.startCacheRun()
      await failed.getCache("plugin").set("uncommitted", 3)
      failed.persistCaches()
      failed.closeCaches()
      expect(runFiles()).toHaveLength(3)
      tear(meta())
      const c = await proc()
      const warn = vi.spyOn(c.reporter, "warn").mockImplementation(() => {})
      // (reported by bootstrap, once gatsby-config's reporter is set up)
      expect(c.startCacheRunWithReport()).toEqual({ reverted: 0, replaced: error })
      expect(c.openPluginCache()).toEqual({ shared: true })
      // (only the run's own file, created when it started)
      expect(runFiles()).toEqual(["run-1.sqlite"])
      for (const key of ["key-0", "newer", "uncommitted"])
        expect(await c.getCache("plugin").get(key)).toBeUndefined()
      // the query workers use the new files
      const w = await worker(c)
      await w.getCache("plugin").set("worker", 4)
      w.persistCaches()
      await c.getCache("plugin").set("key-0", "new")
      await c.commitCacheRun()
      c.mergeCacheRuns()
      c.finishCaches()
      const next = await proc()
      const quiet = vi.spyOn(next.reporter, "warn").mockImplementation(() => {})
      expect(next.startCacheRunWithReport()).toEqual({ reverted: 0 })
      expect(await next.getCache("plugin").get("key-0")).toBe("new")
      expect(await next.getCache("plugin").get("worker")).toBe(4)
      expect(await next.getCache("plugin").get("key-1")).toBeUndefined()
      expect(warn).not.toHaveBeenCalled()
      expect(quiet).not.toHaveBeenCalled()
      expect(singleFiles()).toEqual([])
    })

  it("leaves a damaged meta.sqlite opened outside the start to the next start, without a marker", async () => {
    await build(async (c) => {
      await c.getCache("plugin").set("key", 1)
    })
    fs.writeFileSync(meta(), crypto.randomBytes(8192))
    // (opened without startCacheRun, e.g. again by the main thread during the run: other processes
    // may have it open. A query worker fails to start instead)
    const c = await proc()
    const warn = vi.spyOn(c.reporter, "warn").mockImplementation(() => {})
    expect(c.openPluginCache()).toEqual({ shared: false, error: "file is not a database" })
    expect(warn.mock.calls).toEqual([
      [
        "The plugin cache could not be opened, cache entries are kept in memory and not saved (until the next start deletes it): file is not a database",
      ],
    ])
    expect(runFiles()).toHaveLength(1)
    expect(singleFiles()).toEqual([])
    c.closeCaches()
    c.setCacheRoot(dir)
    expect(c.startCacheRunWithReport()).toEqual({ reverted: 0, replaced: "file is not a database" })
    expect(runFiles()).toEqual(["run-1.sqlite"])
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it("a start ignores a damage marker of the single layout", async () => {
    await build(async (c) => {
      await c.getCache("plugin").set("key", 1)
    })
    fs.writeFileSync(path.join(dir, "caches.sqlite.damaged"), "database disk image is malformed")
    const c = await proc()
    expect(c.startCacheRunWithReport()).toEqual({ reverted: 0 })
    expect(await c.getCache("plugin").get("key")).toBe(1)
  })

  it("leaves a damaged meta.sqlite to the next start when not all its files could be deleted", async () => {
    await build(async (c) => {
      await c.getCache("plugin").set("key", 1)
    })
    const [base] = runFiles()
    fs.writeFileSync(meta(), crypto.randomBytes(8192))
    const c = await proc()
    const warn = vi.spyOn(c.reporter, "warn").mockImplementation(() => {})
    // (e.g. on Windows, where another process has it open)
    const rmSync = fs.rmSync
    const rm = vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (path.basename(String(target)) === base)
        throw Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${target}'`), {
          code: "EBUSY",
        })
      rmSync(target, options)
    })
    // (not reported as deleted: the manifest stays, it lists the file)
    expect(c.startCacheRunWithReport()).toEqual({ reverted: 0 })
    rm.mockRestore()
    expect(fs.readdirSync(lsm).sort()).toEqual(["meta.sqlite", base])
    expect(warn.mock.calls.map(([text]) => text)).toEqual([
      expect.stringMatching(
        /^The plugin cache is damaged \(file is not a database\) and could not be deleted, .*: EBUSY/,
      ),
      "The plugin cache could not be opened, cache entries are kept in memory and not saved (until the next start deletes it): file is not a database",
    ])
    expect(c.openPluginCache()).toEqual({ shared: false, error: "file is not a database" })
    c.closeCaches()
    const next = await proc()
    expect(next.startCacheRunWithReport()).toEqual({
      reverted: 0,
      replaced: "file is not a database",
    })
    expect(runFiles()).toEqual(["run-1.sqlite"])
  })

  for (const loss of ["deleted", "emptied", "rolled back"] as const)
    it(`a new run never takes over a file left by a manifest that was ${loss}`, async () => {
      await build(async (c) => {
        await c.getCache("source").set("token", "v1")
      })
      const saved = fs.readFileSync(meta())
      // a run sources a newer sync token, and stops before its nodes are saved
      const failed = await proc()
      failed.startCacheRun()
      await failed.getCache("source").set("token", "v2")
      failed.persistCaches()
      failed.closeCaches()
      // the run files stay: a torn copy or sync of .cache without the manifest, or the manifest
      // back at its state after the first build (a power loss: it is written without fsync)
      if (loss === "deleted") fs.rmSync(meta())
      else if (loss === "emptied") fs.truncateSync(meta(), 0)
      else fs.writeFileSync(meta(), saved)
      // (a new manifest knows none of the files: a cold plugin cache)
      const token = loss === "rolled back" ? "v1" : undefined
      for (let i = 0; i < 3; i++)
        await build(async (c) => {
          expect(await c.getCache("source").get("token")).toBe(token)
          await c.getCache("memo").set(`build-${i}`, i)
        })
    })

  it("a read that fails is a miss, never a value of an older file", async () => {
    await build(async (c) => {
      for (let i = 0; i < 300; i++) await c.getCache("plugin").set(`key-${i}`, value(i, 1))
    })
    const c = await proc()
    const warn = vi.spyOn(c.reporter, "warn").mockImplementation(() => {})
    c.startCacheRun()
    for (let i = 0; i < 300; i++) await c.getCache("plugin").set(`key-${i}`, value(i, 2))
    c.persistCaches()
    // the run's own file is damaged (a failing disk), opened again by the next read
    c.finishCaches()
    const own = runFiles().find((f) => !committedFiles().includes(f))!
    const readAll = async () => {
      const read = await Promise.allSettled(
        Array.from({ length: 300 }, (_, i) => c.getCache("plugin").get(`key-${i}`)),
      )
      expect(read.filter((r) => r.status === "rejected")).toEqual([])
      return read.map((r) => (r as PromiseFulfilledResult<unknown>).value)
    }
    damagePages(path.join(lsm, own), (page) => page >= 6 && page % 4 === 2)
    const values = await readAll()
    const misses = values.filter((v) => v === undefined).length
    expect(misses).toBeGreaterThan(0)
    expect(misses).toBeLessThan(300)
    for (const [i, v] of values.entries()) if (v !== undefined) expect(v).toEqual(value(i, 2))
    expect(warn.mock.calls).toEqual([
      [
        "The plugin cache could not be read, cache entries are treated as missing: database disk image is malformed",
      ],
    ])
    // a file whose schema can't be read, or that can't be opened any more: misses on every read
    c.finishCaches()
    const schema = fs.readFileSync(path.join(lsm, own))
    schema.fill(0xff, 100, 4096)
    fs.writeFileSync(path.join(lsm, own), schema)
    expect(await readAll()).toEqual(Array(300).fill(undefined))
    c.finishCaches()
    fs.writeFileSync(path.join(lsm, own), crypto.randomBytes(8192))
    expect(await readAll()).toEqual(Array(300).fill(undefined))
    expect(await readAll()).toEqual(Array(300).fill(undefined))
  })

  it("keeps the entries in memory when the directory can't be used", async () => {
    const c = await proc()
    vi.spyOn(c.reporter, "warn").mockImplementation(() => {})
    fs.writeFileSync(lsm, "not a directory")
    expect(c.openPluginCache().shared).toBe(false)
    await c.getCache("plugin").set("key", 1)
    expect(await c.getCache("plugin").get("key")).toBe(1)
  })
})

/** a plugin that writes to the cache in createPages (main thread) and in a resolver (query workers) */
const WRITER = `
const fs = require("fs")
const path = require("path")
const { isMainThread } = require("worker_threads")
const run = process.env.CACHE_PROBE_RUN
const log = (entry) =>
  fs.appendFileSync(path.join(process.cwd(), "trace.jsonl"), JSON.stringify({ run, ...entry }) + "\\n")

exports.onPluginInit = async ({ cache }) => {
  log({ api: "onPluginInit", pages: await cache.get("pages"), resolved: await cache.get("resolved-1") })
}
exports.createSchemaCustomization = ({ actions }) => {
  actions.createTypes("type Query { resolved(i: Int!): String }")
}
exports.createResolvers = ({ createResolvers, cache }) => {
  createResolvers({ Query: { resolved: { resolve: async (_, { i }) => {
    log({ api: "resolver", mainThread: isMainThread })
    if (process.env.CACHE_PROBE_KEEP !== "1" || !(await cache.get("resolved-" + i))) await cache.set("resolved-" + i, run)
    return "page " + i
  } } } })
}
exports.createPages = async ({ actions, cache }) => {
  if (process.env.CACHE_PROBE_KEEP !== "1") await cache.set("pages", run)
  const component = path.resolve("src/templates/page.js")
  for (let i = 1; i <= 4; i++) actions.createPage({ path: "/p/" + i, component, context: { i, run } })
}
exports.onPostBuild = () => {
  if (process.env.CACHE_PROBE_FAIL) throw new Error("cache-probe: failing build")
  if (process.env.CACHE_PROBE_KILL) process.kill(process.pid, "SIGKILL")
}
`

describe("e2e: partitioned plugin cache", () => {
  let site: string
  beforeEach(() => {
    site = fs.mkdtempSync(path.join(os.tmpdir(), "lg-cache-partitioned-site-"))
    const write = (file: string, content: string) => {
      fs.mkdirSync(path.dirname(path.join(site, file)), { recursive: true })
      fs.writeFileSync(path.join(site, file), content)
    }
    write("package.json", JSON.stringify({ name: "partitioned-site", private: true }))
    write(
      "gatsby-config.js",
      `module.exports = { cacheLayout: "partitioned", plugins: ["cache-writer"] }\n`,
    )
    write(
      "plugins/cache-writer/package.json",
      JSON.stringify({ name: "cache-writer", version: "1.0.0" }),
    )
    write("plugins/cache-writer/gatsby-node.js", WRITER)
    write(
      "src/templates/page.js",
      `import { graphql } from "gatsby"
export default function Page({ data }) {
  return <p>{data.resolved}</p>
}
export const query = graphql\`query ($i: Int!) { resolved(i: $i) }\`
`,
    )
    write("src/pages/index.js", `export default function Index() {\n  return <h1>Home</h1>\n}\n`)
    const modules = path.join(site, "node_modules")
    fs.mkdirSync(modules)
    fs.symlinkSync(pkgDir, path.join(modules, "gatsby"), "dir")
    for (const name of ["react", "react-dom"])
      fs.symlinkSync(
        fs.realpathSync(path.join(pkgDir, "node_modules", name)),
        path.join(modules, name),
        "dir",
      )
  })
  afterEach(() => {
    if (site) fs.rmSync(site, { recursive: true, force: true })
  })

  const bin = path.join(pkgDir, "bin/little-gatsby.js")
  const build = (run: string, env: Record<string, string> = {}) => {
    const { status, signal, stdout, stderr } = spawnSync(process.execPath, [bin, "build"], {
      cwd: site,
      encoding: "utf8",
      env: {
        ...process.env,
        LITTLE_GATSBY_SILENT: "",
        CI: "1",
        CACHE_PROBE_RUN: run,
        // (the page queries in query workers)
        LITTLE_GATSBY_PARALLEL_QUERY_THRESHOLD: "1",
        LITTLE_GATSBY_RENDER_WORKERS: "2",
        ...env,
      },
    })
    return { status, signal, output: stdout + stderr }
  }
  const trace = (run: string) =>
    fs
      .readFileSync(path.join(site, "trace.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.run === run)
  const lsm = () => path.join(site, ".cache/caches-lsm")

  it("keeps the query workers' writes of a failed or killed build, then only creates files", () => {
    const first = build("1")
    expect(first.status, first.output).toBe(0)
    expect(fs.existsSync(path.join(site, ".cache/caches.sqlite"))).toBe(false)
    // (closed at the end of the build: nothing but the databases)
    expect(fs.readdirSync(lsm()).filter((f) => !f.endsWith(".sqlite"))).toEqual([])

    for (const [run, env] of [
      ["2", { CACHE_PROBE_FAIL: "1" }],
      ["4", { CACHE_PROBE_KILL: "1" }],
    ] as const) {
      const failed = build(run, env)
      expect(failed.status, failed.output).not.toBe(0)
      expect(
        trace(run)
          .filter((e) => e.api === "resolver")
          .map((e) => e.mainThread),
      ).toEqual([false, false, false, false])
      const next = build(String(Number(run) + 1))
      expect(next.status, next.output).toBe(0)
      // (createPages' write was committed with the nodes before the queries ran, the query
      // workers' writes are permanent once written: kept by the next start)
      expect(trace(String(Number(run) + 1)).find((e) => e.api === "onPluginInit")).toEqual({
        run: String(Number(run) + 1),
        api: "onPluginInit",
        pages: run,
        resolved: run,
      })
      expect(next.output).not.toContain("Reverted")
    }

    // a build that writes nothing modifies only meta.sqlite
    const before = snapshot(lsm())
    const again = build("6", { CACHE_PROBE_KEEP: "1" })
    expect(again.status, again.output).toBe(0)
    expect(diff(before, snapshot(lsm()))).toEqual({
      created: [],
      modified: ["meta.sqlite"],
      deleted: [],
    })
    // one that writes: new files (and deleted ones, merged into a new file)
    const written = build("7")
    expect(written.status, written.output).toBe(0)
    const changes = diff(before, snapshot(lsm()))
    expect(changes.modified).toEqual(["meta.sqlite"])
    expect(changes.created.length).toBeGreaterThan(0)
    expect(fs.readdirSync(lsm()).filter((f) => !f.endsWith(".sqlite"))).toEqual([])
  })

  it("an earlier format of the partitioned plugin cache: one cold build", () => {
    const first = build("1")
    expect(first.status, first.output).toBe(0)
    const legacy = path.join(site, ".cache/caches-db")
    fs.mkdirSync(legacy)
    fs.writeFileSync(path.join(legacy, "part-00.sqlite"), "")
    const next = build("2")
    expect(next.status, next.output).toBe(0)
    expect(next.output).toContain(
      `The "partitioned" cache layout's format changed – deleting the cache`,
    )
    expect(fs.existsSync(legacy)).toBe(false)
    // (cold: the plugin cache is empty when the plugins start)
    expect(trace("2").find((e) => e.api === "onPluginInit")).toEqual({
      run: "2",
      api: "onPluginInit",
    })
    const third = build("3")
    expect(third.status, third.output).toBe(0)
    expect(third.output).not.toContain("deleting the cache")
    expect(trace("3").find((e) => e.api === "onPluginInit")?.pages).toBe("2")
  })
})
