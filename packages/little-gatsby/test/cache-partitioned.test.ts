import crypto from "node:crypto"
import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { Worker } from "node:worker_threads"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as cache from "../src/node/cache"
import { partitionOf } from "../src/node/cache"
import { createSelfContainedNodeCodec } from "../src/node/datastore/codec"
import { reporter } from "../src/node/reporter"

const require = createRequire(import.meta.url)
const codec = createSelfContainedNodeCodec()
const encode = (value: unknown) => new Uint8Array(codec.pack(value))

type CacheModule = typeof import("../src/node/cache")

/** keys of cache `name` in partition `partition` (`count` of them) */
function keysIn(name: string, partition: number, count = 1, prefix = "k"): string[] {
  const keys: string[] = []
  for (let i = 0; keys.length < count; i++) {
    const key = `${prefix}${i}`
    if (partitionOf(name, key) === partition) keys.push(key)
  }
  return keys
}

/**
 * The partitioned layout of the plugin cache (`cacheLayout: "partitioned"`): one SQLite file per
 * partition of the keys, written only when the run writes one of its keys.
 */
describe("partitioned plugin cache", () => {
  let dir: string
  let dbDir: string
  /** other connections opened by a test (other processes, query workers) */
  let others: CacheModule[]
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-cache-partitioned-"))
    dbDir = path.join(dir, "caches-db")
    others = []
    cache.setCacheLayout("partitioned")
    cache.setCacheRoot(dir)
  })
  afterEach(() => {
    for (const other of others) other.closeCaches()
    cache.closeCaches()
    cache.setCacheLayout("single")
    vi.restoreAllMocks()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  /** the next process: reads the cache as it is on disk */
  const next = () => {
    cache.closeCaches()
    cache.setCacheRoot(dir)
  }
  const get = (name: string, key: string) => cache.getCache(name).get(key)
  const file = (partition: number) =>
    path.join(dbDir, `part-${String(partition).padStart(2, "0")}.sqlite`)

  /** another process or a query worker: a connection of its own (a fresh module) */
  const otherConnection = async (): Promise<CacheModule> => {
    vi.resetModules()
    const other = await import("../src/node/cache")
    other.setCacheLayout("partitioned")
    other.setCacheRoot(dir)
    others.push(other)
    return other
  }

  const raw = (partition: number) => {
    const { DatabaseSync } = require("node:sqlite")
    return new DatabaseSync(file(partition))
  }
  const partitionFiles = () => fs.readdirSync(dbDir).filter((f) => /^part-\d+\.sqlite$/.test(f))
  /** the committed runs (meta.sqlite) */
  const commits = (): number[] => {
    const { DatabaseSync } = require("node:sqlite")
    const db = new DatabaseSync(path.join(dbDir, "meta.sqlite"), { readOnly: true })
    const runs = db
      .prepare("SELECT run FROM cache_commits")
      .all()
      .map((r: any) => Number(r.run))
    db.close()
    return runs
  }
  /** the undo records of all partitions (`all`: also those of committed runs) */
  const undoRecords = (all = false) => {
    let n = 0
    const { DatabaseSync } = require("node:sqlite")
    const committed = all ? [] : commits()
    for (const f of partitionFiles()) {
      const db = new DatabaseSync(path.join(dbDir, f), { readOnly: true })
      n += Number(
        db
          .prepare(`SELECT count(*) AS n FROM cache_undo WHERE run NOT IN (${committed.join(",")})`)
          .get().n,
      )
      db.close()
    }
    return n
  }

  /** what a layer diff sees of each file: inode, size, times and content */
  const snapshot = () =>
    new Map(
      fs.readdirSync(dbDir).map((f) => {
        const stat = fs.statSync(path.join(dbDir, f))
        const hash = crypto
          .createHash("sha1")
          .update(fs.readFileSync(path.join(dbDir, f)))
          .digest("hex")
        return [f, `${stat.ino} ${stat.size} ${stat.mtimeMs} ${stat.ctimeMs} ${hash}`]
      }),
    )
  const changedFiles = (before: Map<string, string>, after: Map<string, string>) =>
    [...new Set([...before.keys(), ...after.keys()])]
      .filter((f) => before.get(f) !== after.get(f))
      .sort()

  /** the files of `dbDir` this process has open for writing (Linux: /proc/self/fdinfo) */
  const openForWriting = (): string[] | undefined => {
    if (!fs.existsSync("/proc/self/fdinfo")) return undefined
    const files: string[] = []
    for (const fd of fs.readdirSync("/proc/self/fd")) {
      let target: string
      let info: string
      try {
        target = fs.readlinkSync(`/proc/self/fd/${fd}`)
        info = fs.readFileSync(`/proc/self/fdinfo/${fd}`, "utf8")
      } catch {
        continue
      }
      if (!target.startsWith(fs.realpathSync(dbDir))) continue
      const flags = parseInt(/flags:\s*(\d+)/.exec(info)![1]!, 8)
      // (O_WRONLY 1, O_RDWR 2)
      if (flags & 3) files.push(path.basename(target))
    }
    return files.sort()
  }

  it("spreads the entries over partition files and reads them back", async () => {
    const a = cache.getCache("plugin-a")
    const b = cache.getCache("plugin-b")
    for (let i = 0; i < 300; i++) await a.set(`key-${i}`, { i })
    for (let i = 0; i < 50; i++) await b.set(`key-${i}`, `b${i}`)
    cache.persistCaches()
    expect(fs.existsSync(path.join(dir, "caches.sqlite"))).toBe(false)
    expect(fs.existsSync(path.join(dbDir, "meta.sqlite"))).toBe(true)
    // (300 keys: nearly all 64 partitions)
    expect(partitionFiles().length).toBeGreaterThan(55)
    next()

    for (let i = 0; i < 300; i++) expect(await get("plugin-a", `key-${i}`)).toEqual({ i })
    for (let i = 0; i < 50; i++) expect(await get("plugin-b", `key-${i}`)).toBe(`b${i}`)
    await cache.getCache("plugin-a").del("key-1")
    await cache.getCache("plugin-a").set(2, "two")
    next()
    expect(await get("plugin-a", "key-1")).toBeUndefined()
    expect(await get("plugin-a", "2")).toBe("two")
    expect(await get("plugin-a", "key-2")).toEqual({ i: 2 })
  })

  it("the partition of an entry is stable and spreads the keys evenly", () => {
    // (the files of an earlier run must be found again: any change here is a format change)
    expect(partitionOf("gatsby-transformer-remark", "abc")).toBe(
      partitionOf("gatsby-transformer-remark", "abc"),
    )
    expect([partitionOf("a", "b"), partitionOf("a\0b", ""), partitionOf("", "a\0b")]).toEqual([
      23, 61, 18,
    ])
    const counts = Array.from({ length: 64 }, () => 0)
    for (let i = 0; i < 64_000; i++) counts[partitionOf("plugin", `node-${i}`)]!++
    expect(Math.min(...counts)).toBeGreaterThan(800)
    expect(Math.max(...counts)).toBeLessThan(1200)
  })

  it("a read does not create a partition, nor open one for writing", async () => {
    const [key] = keysIn("plugin-a", 7)
    expect(await get("plugin-a", key!)).toBeUndefined()
    expect(fs.existsSync(file(7))).toBe(false)
    await cache.getCache("plugin-a").set(key!, "x")
    cache.persistCaches()
    next()
    expect(await get("plugin-a", key!)).toBe("x")
    const [other] = keysIn("plugin-a", 7, 1, "other")
    expect(await get("plugin-a", other!)).toBeUndefined()
    // (meta.sqlite: the run ids)
    const writing = openForWriting()
    if (writing) expect(writing).toEqual(["meta.sqlite"])
  })

  it("reset() deletes the cache's entries in every partition, and leaves the others' files", async () => {
    // plugin-b's keys in partitions plugin-a has no keys in
    const aKeys = Array.from({ length: 40 }, (_, i) => `a${i}`)
    const aPartitions = new Set(aKeys.map((k) => partitionOf("plugin-a", k)))
    const free = [...Array(64).keys()].filter((p) => !aPartitions.has(p))
    expect(free.length).toBeGreaterThan(0)
    const bOnly = keysIn("plugin-b", free[0]!)[0]!
    for (const k of aKeys) await cache.getCache("plugin-a").set(k, k)
    await cache.getCache("plugin-b").set(bOnly, "b")
    await cache.getCache("plugin-b").set(aKeys[0]!, "b")
    cache.persistCaches()
    next()
    const before = snapshot()

    await cache.getCache("plugin-a").reset()
    for (const k of aKeys) expect(await get("plugin-a", k)).toBeUndefined()
    expect(await get("plugin-b", bOnly)).toBe("b")
    expect(await get("plugin-b", aKeys[0]!)).toBe("b")
    next()
    for (const k of aKeys) expect(await get("plugin-a", k)).toBeUndefined()
    const changed = changedFiles(before, snapshot())
    expect(changed).not.toContain(path.basename(file(free[0]!)))
    expect(changed.length).toBe(aPartitions.size)
  })

  it("reverts what a run that did not commit wrote, in every partition", async () => {
    expect(cache.startCacheRun()).toBe(0)
    const a = cache.getCache("plugin-a")
    for (let i = 0; i < 100; i++) await a.set(`key-${i}`, "committed")
    await cache.commitCacheRun()
    expect(undoRecords()).toBe(0)
    next()

    expect(cache.startCacheRun()).toBe(0)
    const b = cache.getCache("plugin-a")
    for (let i = 0; i < 100; i++) await b.set(`key-${i}`, "uncommitted")
    for (let i = 0; i < 10; i++) await b.del(`key-${i}`)
    await b.set("added", 1)
    // (the write-behind wrote them, then the run failed before its nodes were persisted)
    next()
    expect(await get("plugin-a", "key-50")).toBe("uncommitted")

    expect(cache.startCacheRun()).toBe(101)
    for (let i = 0; i < 100; i++) expect(await get("plugin-a", `key-${i}`)).toBe("committed")
    expect(await get("plugin-a", "added")).toBeUndefined()
    expect(undoRecords()).toBe(0)
    next()
    expect(cache.startCacheRun()).toBe(0)
  })

  it("commits the writes another connection made under the run, in partitions this one never wrote", async () => {
    cache.startCacheRun()
    const run = cache.getCacheRun()
    await cache.getCache("main").set("key", "main")
    // a query worker: its own connection, logs under the main thread's run
    const worker = await otherConnection()
    worker.setCacheRun(run)
    for (let i = 0; i < 64; i++) await worker.getCache("worker").set(`key-${i}`, "worker")
    worker.persistCaches()
    // (the main thread's write is still buffered)
    expect(undoRecords()).toBe(64)
    await cache.commitCacheRun()
    expect(undoRecords()).toBe(0)
    worker.closeCaches()
    next()

    expect(cache.startCacheRun()).toBe(0)
    expect(await get("worker", "key-3")).toBe("worker")
    expect(await get("main", "key")).toBe("main")
  })

  it("a commit only writes the partitions with records of the run", async () => {
    cache.startCacheRun()
    for (let i = 0; i < 300; i++) await cache.getCache("plugin").set(`key-${i}`, i)
    await cache.commitCacheRun()
    next()
    const before = snapshot()

    cache.startCacheRun()
    // reads of every partition, one write
    for (let i = 0; i < 300; i++) expect(await get("plugin", `key-${i}`)).toBe(i)
    await cache.getCache("plugin").set("key-5", "changed")
    await cache.commitCacheRun()
    const writing = openForWriting()
    if (writing)
      expect(writing).toEqual(
        [path.basename(file(partitionOf("plugin", "key-5"))), "meta.sqlite"].sort(),
      )
    cache.finishCaches()
    const after = snapshot()
    expect(changedFiles(before, after)).toEqual(
      [path.basename(file(partitionOf("plugin", "key-5"))), "meta.sqlite"].sort(),
    )
    // (rollback journal: nothing but the databases)
    expect([...after.keys()].filter((f) => !f.endsWith(".sqlite"))).toEqual([])

    // a run that only reads changes nothing but the run ids
    cache.setCacheRoot(dir)
    cache.startCacheRun()
    for (let i = 0; i < 300; i++) await get("plugin", `key-${i}`)
    await cache.commitCacheRun()
    cache.finishCaches()
    expect(changedFiles(after, snapshot())).toEqual(["meta.sqlite"])
  })

  it("leaves no journal, -wal or -shm files once closed, also with several connections", async () => {
    cache.startCacheRun()
    const other = await otherConnection()
    other.setCacheRun(cache.getCacheRun())
    for (let i = 0; i < 100; i++) {
      await cache.getCache("a").set(`key-${i}`, i)
      await other.getCache("b").set(`key-${i}`, i)
    }
    cache.persistCaches()
    other.persistCaches()
    // (also while open: a rollback journal only exists during a write)
    expect(fs.readdirSync(dbDir).filter((f) => !f.endsWith(".sqlite"))).toEqual([])
    other.closeCaches()
    await cache.commitCacheRun()
    cache.closeCaches()
    expect(fs.readdirSync(dbDir).filter((f) => !f.endsWith(".sqlite"))).toEqual([])
  })

  it("keeps at most LITTLE_GATSBY_CACHE_OPEN_PARTITIONS partitions open, and rechecks values of closed ones", async () => {
    // writes to 12 partitions (one key each)
    const keys = Array.from({ length: 12 }, (_, i) => keysIn("plugin", i)[0]!)
    for (const [i, key] of keys.entries()) await cache.getCache("plugin").set(key, { v: i })
    cache.persistCaches()
    cache.closeCaches()
    vi.stubEnv("LITTLE_GATSBY_CACHE_OPEN_PARTITIONS", "4")
    try {
      vi.resetModules()
      const limited: CacheModule = await import("../src/node/cache")
      others.push(limited)
      limited.setCacheLayout("partitioned")
      limited.setCacheRoot(dir)
      const c = limited.getCache("plugin")
      for (const [i, key] of keys.entries()) expect(await c.get(key)).toEqual({ v: i })
      expect(limited.partitionPragma("cache_size")).toHaveLength(4)
      // a value of a partition that was closed since: read again (another connection may have
      // committed to it while it was closed)
      const other = await otherConnection()
      await other.getCache("plugin").set(keys[0]!, { v: "new" })
      other.persistCaches()
      expect(await c.get(keys[0]!)).toEqual({ v: "new" })
      // writes to more partitions than the limit, and a run's revert across all of them
      limited.startCacheRun()
      for (const key of keys) await c.set(key, "uncommitted")
      limited.persistCaches()
      expect(limited.partitionPragma("cache_size").length).toBeLessThanOrEqual(4)
      limited.closeCaches()
      limited.setCacheRoot(dir)
      expect(limited.startCacheRun()).toBe(12)
      expect(await limited.getCache("plugin").get(keys[1]!)).toEqual({ v: 1 })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("a value served from memory is checked against its own partition only", async () => {
    const [k1] = keysIn("plugin", 3)
    const [k2] = keysIn("plugin", 4)
    const c = cache.getCache("plugin")
    await c.set(k1!, { v: 1 })
    await c.set(k2!, { v: 1 })
    cache.persistCaches()
    next()
    const c1 = cache.getCache("plugin")
    const v1 = await c1.get(k1!)
    expect(await c1.get(k1!)).toBe(v1)

    // another connection commits to another partition: the decoded value stays
    const other = await otherConnection()
    await other.getCache("other").set(keysIn("other", 9)[0]!, 1)
    other.persistCaches()
    expect(await c1.get(k1!)).toBe(v1)
    // … and to the value's partition: read again
    await other.getCache("plugin").set(k1!, { v: 2 })
    other.persistCaches()
    expect(await c1.get(k1!)).toEqual({ v: 2 })
    // (a partition opened for writing since: a commit made in between is still seen)
    await other.getCache("plugin").set(k2!, { v: 2 })
    expect(await c1.get(k2!)).toEqual({ v: 1 })
    other.persistCaches()
    await c1.set(keysIn("plugin", 4, 1, "own")[0]!, "own")
    cache.persistCaches()
    expect(await c1.get(k2!)).toEqual({ v: 2 })
  })

  it("sees what a worker thread commits, while this thread writes to the same partitions", async () => {
    const c = cache.getCache("plugin")
    for (let i = 0; i < 64; i++) await c.set(`main-${i}`, i)
    cache.persistCaches()
    expect(await c.get("main-0")).toBe(0)
    // (to the partitions this thread created)
    const writes = Array.from({ length: 64 }, (_, i) => `thread-${i}`)
      .map((key) => ({ key, file: file(partitionOf("plugin", key)), value: encode(key) }))
      .filter((w) => fs.existsSync(w.file))
    expect(writes.length).toBeGreaterThan(30)
    const worker = new Worker(
      `
      process.emitWarning = () => {}
      const { workerData } = require("node:worker_threads")
      const { DatabaseSync } = require("node:sqlite")
      for (const w of workerData.writes) {
        const db = new DatabaseSync(w.file)
        db.exec("PRAGMA busy_timeout = 60000")
        db.prepare("INSERT OR REPLACE INTO cache (name, key, value) VALUES ('plugin', ?, ?)").run(w.key, w.value)
        db.close()
      }
      `,
      { eval: true, workerData: { writes } },
    )
    const exited = new Promise<number>((resolve, reject) => {
      worker.on("error", reject)
      worker.on("exit", resolve)
    })
    // (writes of this thread at the same time: busy_timeout)
    for (let round = 0; round < 5; round++) {
      for (let i = 0; i < 64; i++) await c.set(`main-${i}`, round)
      cache.persistCaches()
    }
    expect(await exited).toBe(0)
    for (const { key } of writes) expect(await c.get(key)).toBe(key)
    expect(await c.get("main-63")).toBe(4)
  })

  it("recovers a partition a process was killed in while writing (hot journal)", async () => {
    const [key] = keysIn("plugin", 5)
    await cache.getCache("plugin").set(key!, "committed")
    cache.persistCaches()
    next()
    // a commit cut short: the changed pages are in the database file (a tiny page cache spills
    // them), the original ones in the journal
    const script = `
      process.emitWarning = () => {}
      const { DatabaseSync } = require("node:sqlite")
      const db = new DatabaseSync(process.argv[1])
      db.exec("PRAGMA cache_size = 1")
      db.exec("BEGIN IMMEDIATE")
      const insert = db.prepare("INSERT OR REPLACE INTO cache (name, key, value) VALUES ('plugin', ?, ?)")
      insert.run(${JSON.stringify(key)}, Buffer.from("garbage"))
      for (let i = 0; i < 200; i++) insert.run("filler-" + i, Buffer.alloc(8192, 1))
      process.kill(process.pid, "SIGKILL")
    `
    spawnSync(process.execPath, ["-e", script, file(5)])
    expect(fs.existsSync(`${file(5)}-journal`)).toBe(true)

    expect(cache.startCacheRun()).toBe(0)
    expect(await get("plugin", key!)).toBe("committed")
    expect(await get("plugin", "filler-1")).toBeUndefined()
    expect(fs.existsSync(`${file(5)}-journal`)).toBe(false)
  })

  it("a start that fails in one partition leaves its records for the next start", async () => {
    const warn = vi.spyOn(reporter, "warn").mockImplementation(() => {})
    cache.startCacheRun()
    const keys = [...keysIn("plugin", 1, 3), ...keysIn("plugin", 2, 3)]
    for (const k of keys) await cache.getCache("plugin").set(k, "committed")
    await cache.commitCacheRun()
    next()
    cache.startCacheRun()
    for (const k of keys) await cache.getCache("plugin").set(k, "uncommitted")
    next()

    // partition 2 can't be written (as with a lock held past the busy timeout)
    const db = raw(2)
    db.exec(
      "CREATE TRIGGER fail BEFORE DELETE ON cache_undo BEGIN SELECT RAISE(ABORT, 'locked'); END",
    )
    db.close()
    expect(cache.startCacheRun()).toBe(0)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not revert"))
    expect(cache.getCacheRun()).toBeUndefined()
    // (partition 1 was reverted)
    expect(await get("plugin", keys[0]!)).toBe("committed")
    expect(await get("plugin", keys[3]!)).toBe("uncommitted")
    next()

    const fixed = raw(2)
    fixed.exec("DROP TRIGGER fail")
    fixed.close()
    expect(cache.startCacheRun()).toBe(3)
    for (const k of keys) expect(await get("plugin", k)).toBe("committed")
  })

  it("a commit makes all of the run's writes permanent at once, without writing the partitions", async () => {
    const [token] = keysIn("source", 1)
    const [data] = keysIn("source", 2)
    cache.startCacheRun()
    await cache.getCache("source").set(token!, "v1")
    await cache.getCache("source").set(data!, "v1")
    await cache.commitCacheRun()
    next()

    cache.startCacheRun()
    await cache.getCache("source").set(token!, "v2")
    await cache.getCache("source").set(data!, "v2")
    cache.persistCaches()
    // (a partition that can't delete records, e.g. locked past the busy timeout: a commit that
    // deleted the run's records partition by partition would keep token v2 with data v1)
    const db = raw(2)
    db.exec("CREATE TRIGGER fail BEFORE DELETE ON cache_undo BEGIN SELECT RAISE(ABORT, 'x'); END")
    db.close()
    const before = snapshot()
    await cache.commitCacheRun()
    expect(changedFiles(before, snapshot())).toEqual(["meta.sqlite"])
    next()
    expect(cache.startCacheRun()).toBe(0)
    expect(await get("source", token!)).toBe("v2")
    expect(await get("source", data!)).toBe("v2")
    const fixed = raw(2)
    fixed.exec("DROP TRIGGER fail")
    fixed.close()
  })

  it("a commit that fails reverts all of the run's writes at the next start", async () => {
    vi.spyOn(reporter, "warn").mockImplementation(() => {})
    const [token] = keysIn("source", 1)
    const [data] = keysIn("source", 2)
    cache.startCacheRun()
    await cache.getCache("source").set(token!, "v1")
    await cache.getCache("source").set(data!, "v1")
    await cache.commitCacheRun()
    next()

    cache.startCacheRun()
    await cache.getCache("source").set(token!, "v2")
    await cache.getCache("source").set(data!, "v2")
    const { DatabaseSync } = require("node:sqlite")
    const meta = new DatabaseSync(path.join(dbDir, "meta.sqlite"))
    meta.exec(
      "CREATE TRIGGER fail BEFORE INSERT ON cache_commits BEGIN SELECT RAISE(ABORT, 'x'); END",
    )
    meta.close()
    const run = cache.getCacheRun()!
    expect(run).toBeGreaterThan(0)
    await cache.commitCacheRun()
    // (warned once per thread: maybe by an earlier test)
    expect(commits()).not.toContain(run)
    next()
    expect(cache.startCacheRun()).toBe(2)
    expect(await get("source", token!)).toBe("v1")
    expect(await get("source", data!)).toBe("v1")
  })

  it("deletes a committed run's records with the next write of their partition, then forgets the commit", async () => {
    const [k1] = keysIn("plugin", 1)
    const [k2] = keysIn("plugin", 2)
    cache.startCacheRun()
    const run1 = cache.getCacheRun()!
    await cache.getCache("plugin").set(k1!, "a")
    await cache.getCache("plugin").set(k2!, "a")
    await cache.commitCacheRun()
    expect(undoRecords(true)).toBe(2)
    expect(undoRecords()).toBe(0)
    expect(commits()).toContain(run1)
    next()

    // (a start leaves partitions with records of committed runs only as they are)
    const before = snapshot()
    expect(cache.startCacheRun()).toBe(0)
    expect(changedFiles(before, snapshot())).toEqual(["meta.sqlite"])
    await cache.getCache("plugin").set(k1!, "b")
    cache.persistCaches()
    // (partition 1: run 1's record was deleted, this run's added; partition 2 keeps run 1's)
    expect(undoRecords(true)).toBe(2)
    expect(undoRecords()).toBe(1)
    await cache.commitCacheRun()
    next()
    cache.startCacheRun()
    expect(commits()).toContain(run1)
    await cache.getCache("plugin").set(k2!, "b")
    await cache.commitCacheRun()
    next()
    cache.startCacheRun()
    expect(commits()).not.toContain(run1)
    expect(await get("plugin", k1!)).toBe("b")
    expect(await get("plugin", k2!)).toBe("b")
  })

  it("reverts to the state before the first uncommitted run, past records of committed runs", async () => {
    const [k] = keysIn("plugin", 5)
    cache.startCacheRun()
    await cache.getCache("plugin").set(k!, "a")
    await cache.commitCacheRun()
    next()
    // (the committed runs' records can't be deleted: they stay next to the later runs' ones)
    const db = raw(5)
    db.exec("CREATE TRIGGER fail BEFORE DELETE ON cache_undo BEGIN SELECT RAISE(ABORT, 'x'); END")
    db.close()
    cache.startCacheRun()
    await cache.getCache("plugin").set(k!, "b")
    await cache.commitCacheRun()
    await cache.getCache("plugin").set(k!, "c")
    cache.persistCaches()
    next()
    expect(undoRecords(true)).toBe(3)
    const fixed = raw(5)
    fixed.exec("DROP TRIGGER fail")
    fixed.close()

    expect(cache.startCacheRun()).toBe(1)
    expect(await get("plugin", k!)).toBe("b")
    expect(undoRecords(true)).toBe(0)
  })

  it("gives every partition connection a small page cache", async () => {
    cache.startCacheRun()
    for (let i = 0; i < 300; i++) await cache.getCache("plugin").set(`key-${i}`, i)
    await cache.commitCacheRun()
    next()
    for (let i = 0; i < 300; i++) await get("plugin", `key-${i}`)
    // (read-only connections, then one that was opened for writing)
    await cache.getCache("plugin").set("key-1", "changed")
    cache.persistCaches()
    const sizes = cache.partitionPragma("cache_size")
    expect(sizes.length).toBe(64)
    expect(new Set(sizes.map(Number))).toEqual(new Set([-64]))
  })

  it("flushes larger batches than the single layout", async () => {
    cache.startCacheRun()
    for (let i = 0; i < 1000; i++) await cache.getCache("plugin").set(`key-${i}`, i)
    // (still buffered: the single layout would have written two batches)
    expect(partitionFiles()).toEqual([])
    cache.persistCaches()
    expect(partitionFiles().length).toBe(64)
  })

  it("an empty partition file or one of another version: a miss, migrated by a write", async () => {
    const [k1] = keysIn("plugin", 10)
    const [k2] = keysIn("plugin", 11)
    fs.mkdirSync(dbDir, { recursive: true })
    // (as created by another thread that opened it for writing a moment ago)
    fs.writeFileSync(file(10), "")
    const old = raw(11)
    old.exec("CREATE TABLE cache (name TEXT, key TEXT, value BLOB)")
    old.prepare("INSERT INTO cache VALUES ('plugin', ?, ?)").run(k2, encode("old"))
    old.exec("PRAGMA user_version = 1")
    old.close()
    cache.openPluginCache()
    const before = snapshot()

    expect(await get("plugin", k1!)).toBeUndefined()
    expect(await get("plugin", k2!)).toBeUndefined()
    expect(changedFiles(before, snapshot())).toEqual([])
    await cache.getCache("plugin").set(k1!, "new")
    await cache.getCache("plugin").set(k2!, "new")
    cache.persistCaches()
    next()
    expect(await get("plugin", k1!)).toBe("new")
    expect(await get("plugin", k2!)).toBe("new")
  })

  it("keeps the entries in memory when the directory can't be used", async () => {
    vi.spyOn(reporter, "warn").mockImplementation(() => {})
    fs.writeFileSync(dbDir, "not a directory")
    expect(cache.openPluginCache().shared).toBe(false)
    await cache.getCache("plugin").set("key", 1)
    expect(await get("plugin", "key")).toBe(1)
  })
})

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/little-gatsby.js")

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
    await cache.set("resolved-" + i, run)
    return run
  } } } })
}
exports.createPages = async ({ actions, cache }) => {
  await cache.set("pages", run)
  const component = path.resolve("src/templates/page.js")
  for (let i = 1; i <= 4; i++) actions.createPage({ path: "/p/" + i, component, context: { i, run } })
}
exports.onPostBuild = () => {
  if (process.env.CACHE_PROBE_FAIL) throw new Error("cache-probe: failing build")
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

  const build = (run: string, env: Record<string, string> = {}) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [bin, "build"], {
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
    return { status, output: stdout + stderr }
  }
  const trace = (run: string) =>
    fs
      .readFileSync(path.join(site, "trace.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.run === run)
  const dbDir = () => path.join(site, ".cache/caches-db")
  const snapshot = () =>
    new Map(
      fs.readdirSync(dbDir()).map((f) => {
        const stat = fs.statSync(path.join(dbDir(), f))
        const hash = crypto
          .createHash("sha1")
          .update(fs.readFileSync(path.join(dbDir(), f)))
          .digest("hex")
        return [f, `${stat.ino} ${stat.size} ${stat.mtimeMs} ${hash}`]
      }),
    )

  it("reverts the query workers' writes of a failed build, writes only the partitions of the keys written", () => {
    const first = build("1")
    expect(first.status, first.output).toBe(0)
    expect(fs.existsSync(path.join(site, ".cache/caches.sqlite"))).toBe(false)
    // (closed at the end of the build: nothing but the databases)
    expect(fs.readdirSync(dbDir()).filter((f) => !f.endsWith(".sqlite"))).toEqual([])

    const failed = build("2", { CACHE_PROBE_FAIL: "1" })
    expect(failed.status, failed.output).not.toBe(0)
    expect(
      trace("2")
        .filter((e) => e.api === "resolver")
        .map((e) => e.mainThread),
    ).toEqual([false, false, false, false])
    const next = build("3")
    expect(next.status, next.output).toBe(0)
    expect(trace("3").find((e) => e.api === "onPluginInit")).toEqual({
      run: "3",
      api: "onPluginInit",
      pages: "2",
      resolved: "1",
    })
    expect(next.output).toContain(
      "Reverted 4 plugin cache entries written after the last run that saved its nodes",
    )

    const before = snapshot()
    const again = build("4")
    expect(again.status, again.output).toBe(0)
    const after = snapshot()
    const written = new Set(
      ["pages", "resolved-1", "resolved-2", "resolved-3", "resolved-4"].map(
        (key) => `part-${String(partitionOf("cache-writer", key)).padStart(2, "0")}.sqlite`,
      ),
    )
    const changed = [...after.keys()].filter((f) => before.get(f) !== after.get(f))
    expect(changed.filter((f) => f !== "meta.sqlite" && !written.has(f))).toEqual([])
    expect(changed).toContain("meta.sqlite")
    expect([...after.keys()].filter((f) => !f.endsWith(".sqlite"))).toEqual([])
  })
})
