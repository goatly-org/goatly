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
 * persisted); the next run's start reverts the writes of a run that did not. Query workers and
 * `withPermanentCacheWrites` (gatsby build's queries in the main thread) don't log: their writes are
 * permanent once written.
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
  const runIds = (): number[] => {
    const db = raw()
    const ids = db.prepare("SELECT id FROM cache_runs").all()
    db.close()
    return ids.map((row: { id: number }) => row.id)
  }
  /** the runs that have log records */
  const undoRuns = (): number[] => {
    const db = raw()
    const runs = db.prepare("SELECT DISTINCT run FROM cache_undo ORDER BY run").all()
    db.close()
    return runs.map((row: { run: number }) => row.run)
  }

  it("reverts what a run that did not commit wrote: overwritten values, deletes and new keys", async () => {
    expect(cache.startCacheRun().reverted).toBe(0)
    expect(runIds()).toHaveLength(1)
    const a = cache.getCache("plugin-a")
    await a.set("token", 1)
    await a.set("deleted", "old")
    await a.set("kept", { n: 1 })
    await cache.commitCacheRun()
    next()

    expect(cache.startCacheRun().reverted).toBe(0)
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

    expect(cache.startCacheRun().reverted).toBe(4)
    expect(await get("plugin-a", "token")).toBe(1)
    expect(await get("plugin-a", "deleted")).toBe("old")
    expect(await get("plugin-a", "added")).toBeUndefined()
    expect(await get("plugin-b", "added")).toBeUndefined()
    expect(await get("plugin-a", "kept")).toEqual({ n: 1 })
    expect(undoRecords()).toBe(0)
    // (reverted once: the next start finds nothing to revert)
    next()
    expect(cache.startCacheRun().reverted).toBe(0)
    expect(await get("plugin-a", "token")).toBe(1)
  })

  it("commit makes the writes permanent, later writes are logged under the next run", async () => {
    cache.startCacheRun()
    const a = cache.getCache("plugin-a")
    // (still buffered: the commit writes it)
    await a.set("before", 1)
    await cache.commitCacheRun()
    expect(undoRecords()).toBe(0)
    // e.g. what onPostBuild writes after build/index.ts committed for the query workers, before
    // the final commit
    await a.set("before", 2)
    await a.set("after", 1)
    next()

    expect(cache.startCacheRun().reverted).toBe(2)
    expect(await get("plugin-a", "before")).toBe(1)
    expect(await get("plugin-a", "after")).toBeUndefined()
    await cache.getCache("plugin-a").set("after", 2)
    await cache.commitCacheRun()
    next()

    expect(cache.startCacheRun().reverted).toBe(0)
    expect(await get("plugin-a", "before")).toBe(1)
    expect(await get("plugin-a", "after")).toBe(2)
  })

  it("commits only the writes made before the nodes were persisted", async () => {
    cache.startCacheRun()
    await cache.getCache("plugin-a").set("key", "committed")
    await cache.commitCacheRun()
    next()

    cache.startCacheRun()
    const [run] = runIds()
    const a = cache.getCache("plugin-a")
    await a.set("key", "before")
    await a.set("new", "before")
    await cache.commitCacheRun(async () => {
      // written while the nodes are persisted (not in them): logged under the next run
      const [next] = runIds()
      expect(next).toBeGreaterThan(run!)
      await a.set("key", "during")
      await a.set("during", 1)
      cache.persistCaches()
      expect(undoRuns()).toEqual([run, next])
    })
    expect(await get("plugin-a", "key")).toBe("during")
    // (cache_runs keeps the latest id only)
    expect(runIds()).toHaveLength(1)
    expect(undoRuns()).toEqual(runIds())
    next()

    expect(cache.startCacheRun().reverted).toBe(2)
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
    expect(cache.startCacheRun().reverted).toBe(3)
    expect(await get("plugin-a", "key")).toBe("committed")
    expect(await get("plugin-a", "new")).toBeUndefined()
    expect(await get("plugin-a", "during")).toBeUndefined()
  })

  it("a commit that can't start a new run commits nothing: a later commit commits all writes", async () => {
    const warn = vi.spyOn(reporter, "warn").mockImplementation(() => {})
    cache.startCacheRun()
    const run = runIds()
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
    // (the write made while the nodes were persisted is logged under the same run)
    expect(runIds()).toEqual(run)
    expect(undoRuns()).toEqual(run)
    expect(undoRecords()).toBe(1)
    db.exec("DROP TRIGGER fail")
    db.close()
    await a.set("after", 1)
    await cache.commitCacheRun()
    next()

    expect(cache.startCacheRun().reverted).toBe(0)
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

    // run 2 (process A) and run 3 (process B, started next to A before A wrote anything); neither
    // commits
    const a = await otherConnection()
    a.startCacheRun()
    const [run2] = runIds()
    cache.startCacheRun()
    const [run3] = runIds()
    expect(run3).toBeGreaterThan(run2!)
    await a.getCache("plugin-a").set("key", "run 2")
    await a.getCache("plugin-a").set("new", "run 2")
    a.persistCaches()
    await cache.getCache("plugin-a").set("key", "run 3")
    await cache.getCache("plugin-a").set("new", "run 3")
    await cache.getCache("plugin-a").set("newer", "run 3")
    cache.persistCaches()
    expect(undoRuns()).toEqual([run2, run3])
    a.closeCaches()
    next()

    expect(cache.startCacheRun().reverted).toBe(3)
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

  // (what this shows: a connection that never started a run doesn't log its set, del and reset.
  // That query workers are such connections, i.e. that bootstrapWorker gives them no run, is
  // pinned end to end by "keeps what the queries of a failed build wrote in query workers" in
  // plugin-cache.e2e.test.ts)
  it("the writes of query workers are permanent once written", async () => {
    cache.startCacheRun()
    const main = cache.getCache("plugin-a")
    await main.set("main", 1)
    await main.set("shared", "main")
    await main.set("deleted", "main")
    await cache.getCache("plugin-b").set("key", "main")
    // the persist before the query workers start
    await cache.commitCacheRun()
    // e.g. Vite plugins while the workers run the page queries
    await main.set("main", 2)
    // a query worker: a connection of its own, which never starts a run
    const worker = await otherConnection()
    const workerCache = worker.getCache("plugin-a")
    await workerCache.set("worker", 1)
    await workerCache.set("shared", "worker")
    await workerCache.del("deleted")
    await worker.getCache("plugin-b").reset()
    // (the worker's "finish")
    worker.persistCaches()
    worker.closeCaches()
    // the build fails before its final commit
    next()

    // (only the main thread's write after the commit)
    expect(cache.startCacheRun().reverted).toBe(1)
    expect(await get("plugin-a", "main")).toBe(1)
    expect(await get("plugin-a", "worker")).toBe(1)
    expect(await get("plugin-a", "shared")).toBe("worker")
    expect(await get("plugin-a", "deleted")).toBeUndefined()
    expect(await get("plugin-b", "key")).toBeUndefined()
  })

  it("withPermanentCacheWrites: what is written meanwhile is permanent, the writes before and after are logged", async () => {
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
    const result = await cache.withPermanentCacheWrites(async () => {
      // (the writes before were written, logged)
      expect(undoRecords()).toBe(2)
      await a.set("memo", 1)
      // (a key the run wrote before: goes back to its state before the run)
      await a.set("key", "queried")
      await a.del("deleted")
      await cache.getCache("plugin-b").reset()
      // (also what the write-behind writes meanwhile: 500 entries)
      for (let i = 0; i < 600; i++) await a.set(`memo-${i}`, i)
      return "result"
    })
    expect(result).toBe("result")
    // written when the scope ended (another connection sees it), not logged
    expect(await (await otherConnection()).getCache("plugin-a").get("memo")).toBe(1)
    expect(undoRecords()).toBe(2)
    // e.g. onPostBuild
    await a.set("memo", 2)
    await a.set("after", 1)
    // the build fails before its final commit
    next()

    expect(cache.startCacheRun().reverted).toBe(4)
    expect(await get("plugin-a", "token")).toBeUndefined()
    expect(await get("plugin-a", "key")).toBe("committed")
    expect(await get("plugin-a", "after")).toBeUndefined()
    expect(await get("plugin-a", "memo")).toBe(1)
    expect(await get("plugin-a", "memo-599")).toBe(599)
    expect(await get("plugin-a", "deleted")).toBeUndefined()
    expect(await get("plugin-b", "key")).toBeUndefined()
  })

  it("withPermanentCacheWrites: logging resumes when the last of overlapping scopes has ended", async () => {
    cache.startCacheRun()
    const a = cache.getCache("plugin-a")
    let release!: () => void
    const outer = cache.withPermanentCacheWrites(
      () => new Promise<void>((resolve) => (release = resolve)),
    )
    await cache.withPermanentCacheWrites(async () => {
      await a.set("inner", 1)
    })
    // (the outer scope is still running)
    await a.set("between", 1)
    cache.persistCaches()
    expect(undoRecords()).toBe(0)
    release()
    await outer
    await a.set("after", 1)
    cache.persistCaches()
    expect(undoRecords()).toBe(1)
    // a scope whose function throws ends too
    const failing = cache.withPermanentCacheWrites(async () => {
      await a.set("thrown", 1)
      throw new Error("query failed")
    })
    await expect(failing).rejects.toThrow("query failed")
    await a.set("after a throw", 1)
    // a commit in a scope: logging resumes under the new run
    await cache.withPermanentCacheWrites(async () => {
      await a.set("committed", 1)
      await cache.commitCacheRun()
      await a.set("committed", 2)
    })
    await a.set("after the commit", 1)
    next()

    expect(cache.startCacheRun().reverted).toBe(1)
    expect(await get("plugin-a", "inner")).toBe(1)
    expect(await get("plugin-a", "between")).toBe(1)
    expect(await get("plugin-a", "thrown")).toBe(1)
    expect(await get("plugin-a", "after")).toBe(1)
    expect(await get("plugin-a", "after a throw")).toBe(1)
    expect(await get("plugin-a", "committed")).toBe(2)
    expect(await get("plugin-a", "after the commit")).toBeUndefined()
  })

  it("without a database (entries kept in memory), runs are not logged", async () => {
    vi.spyOn(reporter, "warn").mockImplementation(() => {})
    exit()
    fs.mkdirSync(path.join(dir, "caches.sqlite"))
    cache.setCacheRoot(dir)
    expect(cache.startCacheRun().reverted).toBe(0)
    await cache.getCache("plugin-a").set("key", 1)
    await cache.commitCacheRun()
    expect(await get("plugin-a", "key")).toBe(1)
    expect(cache.startCacheRun().reverted).toBe(0)
    expect(await get("plugin-a", "key")).toBe(1)
  })
})
