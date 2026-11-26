import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { persistState } from "../src/node/bootstrap"
import * as cache from "../src/node/cache"
import { LogFileDataStore, setDataStore } from "../src/node/datastore"
import { store } from "../src/node/redux"
import { reporter } from "../src/node/reporter"
import type { Node } from "../src/node/types"

const require = createRequire(import.meta.url)

type CacheModule = typeof import("../src/node/cache")

/**
 * A run's plugin cache writes become permanent when the run commits (after its nodes were
 * persisted); the next run's start reverts the writes of a run that did not. With
 * `setPermanentCacheWrites` (gatsby build after sourcing), a thread's writes are permanent once
 * written, until the build creates a job (in any thread).
 */
describe("plugin cache runs", () => {
  let dir: string
  /** other connections opened by a test (other processes, query workers) */
  let others: CacheModule[]
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-cache-runs-"))
    others = []
    cache.setCacheRoot(dir)
  })
  afterEach(() => {
    for (const other of others) other.closeCaches()
    cache.closeCaches()
    vi.restoreAllMocks()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  /** the process ends (its buffered writes are written, as by the write-behind) */
  const exit = () => cache.closeCaches()
  /** the next process: reads the cache as it is on disk */
  const next = () => {
    exit()
    cache.setCacheRoot(dir)
  }
  const get = (name: string, key: string) => cache.getCache(name).get(key)

  /** another process or a query worker: a connection of its own (a fresh module) */
  const otherConnection = async (): Promise<CacheModule> => {
    vi.resetModules()
    const other = await import("../src/node/cache")
    other.setCacheRoot(dir)
    others.push(other)
    return other
  }

  const raw = () => {
    const { DatabaseSync } = require("node:sqlite")
    return new DatabaseSync(path.join(dir, "caches.sqlite"))
  }
  const undoRecords = () => {
    const db = raw()
    const { n } = db.prepare("SELECT count(*) AS n FROM cache_undo").get()
    db.close()
    return n
  }
  const runIds = () => {
    const db = raw()
    const ids = db.prepare("SELECT id FROM cache_runs").all()
    db.close()
    return ids.map((row: { id: number }) => row.id)
  }

  it("reverts what a run that did not commit wrote: overwritten values, deletes and new keys", async () => {
    expect(cache.startCacheRun()).toBe(0)
    expect(cache.getCacheRun()).toBeTypeOf("number")
    const a = cache.getCache("plugin-a")
    await a.set("token", 1)
    await a.set("deleted", "old")
    await a.set("kept", { n: 1 })
    await cache.commitCacheRun()
    next()

    expect(cache.startCacheRun()).toBe(0)
    const b = cache.getCache("plugin-a")
    await b.set("token", 2)
    cache.persistCaches()
    await b.set("token", 3)
    await b.del("deleted")
    await b.set("added", ["x"])
    await cache.getCache("plugin-b").set("added", 1)
    // (the write-behind committed the writes, then the run failed before its nodes were persisted)
    next()
    expect(await get("plugin-a", "token")).toBe(3)
    expect(await get("plugin-a", "deleted")).toBeUndefined()
    next()

    expect(cache.startCacheRun()).toBe(4)
    expect(await get("plugin-a", "token")).toBe(1)
    expect(await get("plugin-a", "deleted")).toBe("old")
    expect(await get("plugin-a", "added")).toBeUndefined()
    expect(await get("plugin-b", "added")).toBeUndefined()
    expect(await get("plugin-a", "kept")).toEqual({ n: 1 })
    expect(undoRecords()).toBe(0)
    // (reverted once: the next start finds nothing to revert)
    next()
    expect(cache.startCacheRun()).toBe(0)
    expect(await get("plugin-a", "token")).toBe(1)
  })

  it("commit makes the writes permanent, later writes are logged under the next run", async () => {
    cache.startCacheRun()
    const a = cache.getCache("plugin-a")
    // (still buffered: the commit writes it)
    await a.set("before", 1)
    await cache.commitCacheRun()
    expect(undoRecords()).toBe(0)
    // e.g. what the query workers write after build/index.ts committed, before the final commit
    await a.set("before", 2)
    await a.set("after", 1)
    next()

    expect(cache.startCacheRun()).toBe(2)
    expect(await get("plugin-a", "before")).toBe(1)
    expect(await get("plugin-a", "after")).toBeUndefined()
    await cache.getCache("plugin-a").set("after", 2)
    await cache.commitCacheRun()
    next()

    expect(cache.startCacheRun()).toBe(0)
    expect(await get("plugin-a", "before")).toBe(1)
    expect(await get("plugin-a", "after")).toBe(2)
  })

  it("commits only the writes made before the nodes were persisted", async () => {
    cache.startCacheRun()
    await cache.getCache("plugin-a").set("key", "committed")
    await cache.commitCacheRun()
    next()

    cache.startCacheRun()
    const run = cache.getCacheRun()!
    const a = cache.getCache("plugin-a")
    await a.set("key", "before")
    await a.set("new", "before")
    await cache.commitCacheRun(async () => {
      // written while the nodes are persisted (not in them): logged under the next run, which the
      // query workers get too
      expect(cache.getCacheRun()).toBeGreaterThan(run)
      await a.set("key", "during")
      await a.set("during", 1)
      cache.persistCaches()
    })
    expect(await get("plugin-a", "key")).toBe("during")
    // (cache_runs keeps the latest id only)
    expect(runIds()).toEqual([cache.getCacheRun()])
    next()

    expect(cache.startCacheRun()).toBe(2)
    expect(await get("plugin-a", "key")).toBe("before")
    expect(await get("plugin-a", "new")).toBe("before")
    expect(await get("plugin-a", "during")).toBeUndefined()
    expect(undoRecords()).toBe(0)
  })

  it("a persist() that fails commits nothing: the next start reverts both runs", async () => {
    cache.startCacheRun()
    const a = cache.getCache("plugin-a")
    await a.set("key", "committed")
    await cache.commitCacheRun()
    await a.set("key", "before")
    await a.set("new", "before")
    const failing = cache.commitCacheRun(async () => {
      await a.set("key", "during")
      await a.set("new", "during")
      await a.set("during", 1)
      cache.persistCaches()
      throw new Error("disk full")
    })
    await expect(failing).rejects.toThrow("disk full")
    next()

    // (each key gets the state before the earlier of the two runs)
    expect(cache.startCacheRun()).toBe(3)
    expect(await get("plugin-a", "key")).toBe("committed")
    expect(await get("plugin-a", "new")).toBeUndefined()
    expect(await get("plugin-a", "during")).toBeUndefined()
  })

  it("a commit that can't start a new run commits nothing: a later commit commits all writes", async () => {
    const warn = vi.spyOn(reporter, "warn").mockImplementation(() => {})
    cache.startCacheRun()
    const run = cache.getCacheRun()
    const a = cache.getCache("plugin-a")
    await a.set("key", "before")
    // (allocating a run id fails, as with a lock held past the busy timeout)
    const db = raw()
    db.exec(
      "CREATE TRIGGER fail BEFORE INSERT ON cache_runs BEGIN SELECT RAISE(ABORT, 'locked'); END",
    )
    await cache.commitCacheRun(async () => {
      await a.set("key", "during")
    })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not start a new run: locked"))
    expect(cache.getCacheRun()).toBe(run)
    expect(undoRecords()).toBe(1)
    db.exec("DROP TRIGGER fail")
    db.close()
    await a.set("after", 1)
    await cache.commitCacheRun()
    next()

    expect(cache.startCacheRun()).toBe(0)
    expect(await get("plugin-a", "key")).toBe("during")
    expect(await get("plugin-a", "after")).toBe(1)
  })

  it("persistState() does not commit what is written while it persists the nodes", async () => {
    // (a source plugin's refetch, e.g. in develop, that creates a node and stores its sync token
    // while the logfile store writes the nodes: the store took its snapshot when persist() began)
    store.dispatch({ type: "SET_PROGRAM", payload: { directory: dir, cacheDir: dir } })
    const item = (n: number): Node => ({
      id: `item-${n}`,
      parent: null,
      children: [],
      internal: { type: "Item", contentDigest: String(n), owner: "source" },
    })
    const openStore = async () => {
      const ds = new LogFileDataStore({ cacheDir: dir })
      setDataStore(ds)
      await ds.load()
      return ds
    }
    cache.startCacheRun()
    const ds = await openStore()
    const source = cache.getCache("source")
    ds.setNode(item(1))
    await source.set("since", 1)
    const persist = ds.persist.bind(ds)
    ds.persist = async () => {
      const writing = persist()
      ds.setNode(item(2))
      await source.set("since", 2)
      await writing
    }
    await persistState()
    // the process ends (develop's close(), the end of a build)
    ds.close()
    next()

    cache.startCacheRun()
    const restored = await openStore()
    expect([...restored.iterateNodes()].map((node) => node.id)).toEqual(["item-1"])
    expect(await get("source", "since")).toBe(1)
    restored.close()
  })

  it("reverts two runs that did not commit in the right order", async () => {
    cache.startCacheRun()
    await cache.getCache("plugin-a").set("key", "committed")
    await cache.commitCacheRun()
    next()

    cache.startCacheRun()
    const run2 = cache.getCacheRun()!
    await cache.getCache("plugin-a").set("key", "run 2")
    await cache.getCache("plugin-a").set("new", "run 2")
    next()
    // a second run that has not committed either (as when a run starts next to a live one;
    // allocated by hand here)
    const db = raw()
    const run3 = db.prepare("INSERT INTO cache_runs DEFAULT VALUES RETURNING id").get().id
    db.close()
    expect(run3).toBeGreaterThan(run2)
    cache.setCacheRun(run3)
    expect(cache.getCacheRun()).toBe(run3)
    await cache.getCache("plugin-a").set("key", "run 3")
    await cache.getCache("plugin-a").set("new", "run 3")
    await cache.getCache("plugin-a").set("newer", "run 3")
    next()

    expect(cache.startCacheRun()).toBe(3)
    // (run 3's records hold what run 2 wrote: applied last, they would bring it back)
    expect(await get("plugin-a", "key")).toBe("committed")
    expect(await get("plugin-a", "new")).toBeUndefined()
    expect(await get("plugin-a", "newer")).toBeUndefined()
  })

  it("a run started next to another one reverts its writes to older values", async () => {
    cache.startCacheRun()
    await cache.getCache("plugin-a").set("key", "committed")
    await cache.commitCacheRun()
    next()

    // process A (e.g. develop) is running …
    const a = await otherConnection()
    a.startCacheRun()
    await a.getCache("plugin-a").set("key", "A 1")
    a.persistCaches()
    // … when process B starts: A's writes so far are reverted
    cache.startCacheRun()
    expect(await get("plugin-a", "key")).toBe("committed")
    await cache.getCache("plugin-a").set("key", "B")
    cache.persistCaches()
    // (A's log records B's value now)
    await a.getCache("plugin-a").set("key", "A 2")
    a.persistCaches()
    // neither commits
    a.closeCaches()
    next()

    cache.startCacheRun()
    expect(await get("plugin-a", "key")).toBe("committed")
  })

  it("reverts a reset()", async () => {
    cache.startCacheRun()
    await cache.getCache("plugin-a").set("key", 1)
    await cache.getCache("plugin-a").set("other", { n: 1 })
    await cache.getCache("plugin-b").set("key", "b")
    await cache.commitCacheRun()
    next()

    cache.startCacheRun()
    const a = cache.getCache("plugin-a")
    await a.set("key", 2)
    await a.set("added", 1)
    await a.reset()
    await a.set("key", 3)
    next()
    expect(await get("plugin-a", "key")).toBe(3)
    expect(await get("plugin-a", "other")).toBeUndefined()
    next()

    cache.startCacheRun()
    expect(await get("plugin-a", "key")).toBe(1)
    expect(await get("plugin-a", "other")).toEqual({ n: 1 })
    expect(await get("plugin-a", "added")).toBeUndefined()
    expect(await get("plugin-b", "key")).toBe("b")
  })

  it("the writes of query workers are reverted and committed with the main thread's run", async () => {
    cache.startCacheRun()
    const run = cache.getCacheRun()
    await cache.getCache("plugin-a").set("main", 1)
    // a query worker: logs under the run the main thread passed it
    const worker = await otherConnection()
    worker.setCacheRun(run)
    expect(worker.getCacheRun()).toBe(run)
    await worker.getCache("plugin-a").set("worker", 1)
    worker.persistCaches()
    worker.closeCaches()
    // the build fails before its final commit
    next()
    expect(await get("plugin-a", "worker")).toBe(1)
    next()

    expect(cache.startCacheRun()).toBe(2)
    const run2 = cache.getCacheRun()
    expect(await get("plugin-a", "main")).toBeUndefined()
    expect(await get("plugin-a", "worker")).toBeUndefined()
    const worker2 = await otherConnection()
    worker2.setCacheRun(run2)
    await worker2.getCache("plugin-a").set("worker", 2)
    // (the worker's "finish")
    worker2.persistCaches()
    // the main thread's final persistState
    await cache.commitCacheRun()
    worker2.closeCaches()
    next()

    expect(cache.startCacheRun()).toBe(0)
    expect(await get("plugin-a", "worker")).toBe(2)
  })

  it("setPermanentCacheWrites: what is written meanwhile is permanent, the writes before and after are logged", async () => {
    cache.startCacheRun()
    await cache.getCache("plugin-a").set("key", "committed")
    await cache.getCache("plugin-a").set("deleted", "committed")
    await cache.getCache("plugin-b").set("key", "committed")
    await cache.commitCacheRun()
    next()

    cache.startCacheRun()
    const a = cache.getCache("plugin-a")
    // e.g. sourceNodes and createPages (still buffered when the queries start)
    await a.set("token", "sourced")
    await a.set("key", "sourced")
    cache.setPermanentCacheWrites(true)
    // (the writes before were written, logged)
    expect(undoRecords()).toBe(2)
    await a.set("memo", 1)
    // (a key the run wrote before: goes back to its state before the run)
    await a.set("key", "queried")
    await a.del("deleted")
    await cache.getCache("plugin-b").reset()
    // (also what the write-behind writes meanwhile: 500 entries)
    for (let i = 0; i < 600; i++) await a.set(`memo-${i}`, i)
    cache.setPermanentCacheWrites(false)
    // written when it was turned off (another connection sees it), not logged
    expect(await (await otherConnection()).getCache("plugin-a").get("memo")).toBe(1)
    expect(undoRecords()).toBe(2)
    // e.g. onPostBuild
    await a.set("memo", 2)
    await a.set("after", 1)
    // the build fails before its final commit
    next()

    expect(cache.startCacheRun()).toBe(4)
    expect(await get("plugin-a", "token")).toBeUndefined()
    expect(await get("plugin-a", "key")).toBe("committed")
    expect(await get("plugin-a", "after")).toBeUndefined()
    expect(await get("plugin-a", "memo")).toBe(1)
    expect(await get("plugin-a", "memo-599")).toBe(599)
    expect(await get("plugin-a", "deleted")).toBeUndefined()
    expect(await get("plugin-b", "key")).toBeUndefined()
  })

  it("setPermanentCacheWrites: what any thread writes once the build created a job is logged", async () => {
    cache.startCacheRun()
    const a = cache.getCache("plugin-a")
    cache.setPermanentCacheWrites(true)
    // the persist before the query workers start
    await cache.commitCacheRun()
    await a.set("memo", 1)
    cache.persistCaches()
    // a query worker, as bootstrapWorker starts it (the job mark is cloned like its workerData)
    const queryWorker = async () => {
      const worker = await otherConnection()
      worker.setCacheRun(cache.getCacheRun())
      worker.setJobMark(structuredClone(cache.getJobMark()))
      worker.setPermanentCacheWrites(true)
      return worker
    }
    const [w1, w2] = [await queryWorker(), await queryWorker()]
    await w1.getCache("plugin-a").set("worker memo", 1)
    w1.persistCaches()
    // e.g. gatsby-plugin-sharp's createJobV2, then remark's AST that names the job's output
    w1.noteJobCreated()
    await w1.getCache("plugin-a").set("ast", 1)
    w1.closeCaches()
    // the HTML derived from that AST in another query worker, and in the main thread
    await w2.getCache("plugin-a").set("worker html", 1)
    w2.closeCaches()
    await a.set("html", 1)
    // the build fails before its final commit (its job never ended)
    next()

    expect(cache.startCacheRun()).toBe(3)
    expect(await get("plugin-a", "memo")).toBe(1)
    expect(await get("plugin-a", "worker memo")).toBe(1)
    expect(await get("plugin-a", "ast")).toBeUndefined()
    expect(await get("plugin-a", "worker html")).toBeUndefined()
    expect(await get("plugin-a", "html")).toBeUndefined()
    // the next build's writes are logged again, and permanent once turned on (no job yet)
    await cache.getCache("plugin-a").set("token", 1)
    cache.setPermanentCacheWrites(true)
    await cache.getCache("plugin-a").set("html", 2)
    cache.persistCaches()
    // a job in the main thread: a query worker logs from then on too
    cache.noteJobCreated()
    const w3 = await queryWorker()
    await w3.getCache("plugin-a").set("worker html", 2)
    w3.closeCaches()
    next()

    expect(cache.startCacheRun()).toBe(2)
    expect(await get("plugin-a", "token")).toBeUndefined()
    expect(await get("plugin-a", "html")).toBe(2)
    expect(await get("plugin-a", "worker html")).toBeUndefined()
  })

  it("without a database (entries kept in memory), runs are not logged", async () => {
    vi.spyOn(reporter, "warn").mockImplementation(() => {})
    exit()
    fs.mkdirSync(path.join(dir, "caches.sqlite"))
    cache.setCacheRoot(dir)
    expect(cache.startCacheRun()).toBe(0)
    expect(cache.getCacheRun()).toBeUndefined()
    await cache.getCache("plugin-a").set("key", 1)
    await cache.commitCacheRun()
    expect(await get("plugin-a", "key")).toBe(1)
    expect(cache.startCacheRun()).toBe(0)
    expect(await get("plugin-a", "key")).toBe(1)
  })
})
