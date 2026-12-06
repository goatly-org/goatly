import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { Worker } from "node:worker_threads"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  closeCaches,
  commitCacheRun,
  getCache,
  getCacheRun,
  persistCaches,
  setCacheRoot,
  setCacheRun,
  startCacheRun,
} from "../src/node/cache"
import { createSelfContainedNodeCodec } from "../src/node/datastore/codec"

const require = createRequire(import.meta.url)
// (the cache's codec: how a query worker's GatsbyCache encodes values)
const codec = createSelfContainedNodeCodec()
const encode = (value: unknown) => new Uint8Array(codec.pack(value))

describe("plugin cache between threads", () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-cache-threads-"))
    setCacheRoot(dir)
    startCacheRun()
  })
  afterEach(() => {
    closeCaches()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  /** the file of the run (written by every thread of the build) */
  const runFile = () => path.join(dir, "caches-lsm", `run-${getCacheRun()}.sqlite`)

  /**
   * another connection to the run's file commits the writes, like a query worker's flush (a value
   * of undefined: deleted)
   */
  const commit = (writes: [name: string, key: string, value: unknown][]) => {
    const { DatabaseSync } = require("node:sqlite")
    const db = new DatabaseSync(runFile())
    db.exec("BEGIN IMMEDIATE")
    for (const [name, key, value] of writes) {
      if (value === undefined)
        db.prepare(
          "INSERT OR REPLACE INTO cache (name, key, value, tombstone) VALUES (?, ?, NULL, 1)",
        ).run(name, key)
      else
        db.prepare(
          "INSERT OR REPLACE INTO cache (name, key, value, tombstone) VALUES (?, ?, ?, 0)",
        ).run(name, key, encode(value))
    }
    db.exec("COMMIT")
    db.close()
  }

  /** a worker thread with a connection of its own commits a value, like a query worker's flush */
  const commitInWorker = (name: string, key: string, value: unknown) =>
    new Promise<void>((resolve, reject) => {
      const worker = new Worker(
        `
        process.emitWarning = () => {}
        const { workerData } = require("node:worker_threads")
        const { DatabaseSync } = require("node:sqlite")
        const db = new DatabaseSync(workerData.file)
        db.exec("PRAGMA busy_timeout = 60000")
        db.prepare("INSERT OR REPLACE INTO cache (name, key, value, tombstone) VALUES (?, ?, ?, 0)")
          .run(workerData.name, workerData.key, workerData.value)
        db.close()
        `,
        {
          eval: true,
          workerData: { file: runFile(), name, key, value: encode(value) },
        },
      )
      worker.on("error", reject)
      worker.on("exit", (code) =>
        code === 0 ? resolve() : reject(new Error(`the worker exited with code ${code}`)),
      )
    })

  it("drops the values every cache read once another connection committed", async () => {
    const a = getCache("plugin-a")
    const b = getCache("plugin-b")
    await a.set("collected", [])
    await a.set("removed", "yes")
    await b.set("key", { n: 1 })
    persistCaches()
    const collected = await a.get("collected")
    // (decoded once: a hit)
    expect(await a.get("collected")).toBe(collected)
    expect(await a.get("removed")).toBe("yes")
    expect(await b.get("key")).toEqual({ n: 1 })
    commit([
      ["plugin-a", "collected", ["/a", "/b"]],
      ["plugin-a", "removed", undefined],
      ["plugin-b", "key", { n: 2 }],
    ])
    expect(await a.get("collected")).toEqual(["/a", "/b"])
    expect(await a.get("removed")).toBeUndefined()
    // (another cache noticed the commit)
    expect(await b.get("key")).toEqual({ n: 2 })
  })

  it("the main thread reads what a query worker committed", async () => {
    const a = getCache("plugin-a")
    // before the workers start (build/index.ts persists the caches then)
    await a.set("collected", [])
    persistCaches()
    expect(await a.get("collected")).toEqual([])
    await commitInWorker("plugin-a", "collected", ["/a"])
    // e.g. in onPostBuild
    expect(await a.get("collected")).toEqual(["/a"])
  })

  it("keeps the decoded values when the thread itself commits", async () => {
    const a = getCache("plugin-a")
    await a.set("key", { n: 1 })
    await a.set("other", 1)
    persistCaches()
    const read = await a.get("key")
    // committed by a full write buffer and by persistCaches
    for (let i = 0; i < 600; i++) await getCache("plugin-b").set(`key-${i}`, i)
    await a.set("other", 2)
    await a.del("missing")
    persistCaches()
    // (not decoded again)
    expect(await a.get("key")).toBe(read)
    expect(await a.get("other")).toBe(2)
    // another connection's commit drops them
    commit([["plugin-c", "key", 1]])
    const again = await a.get("key")
    expect(again).toEqual({ n: 1 })
    expect(again).not.toBe(read)
    // decoded once per foreign commit: a hit again until the next one
    expect(await a.get("key")).toBe(again)
    commit([["plugin-c", "key", 2]])
    const third = await a.get("key")
    expect(third).not.toBe(again)
    expect(await a.get("key")).toBe(third)
  })

  it("does not keep the values read before the plugin cache was closed", async () => {
    // (e.g. a cache a plugin got in onPreInit, before bootstrap deletes the caches)
    const a = getCache("plugin-a")
    await a.set("key", "old")
    persistCaches()
    expect(await a.get("key")).toBe("old")
    closeCaches()
    fs.rmSync(path.join(dir, "caches-lsm"), { recursive: true, force: true })
    setCacheRoot(dir)
    startCacheRun()
    expect(await a.get("key")).toBeUndefined()
  })

  /**
   * The main process as the bundler's process sees it, with connections of its own: commits the
   * run it handed out (`run`), starts the next one, and reads the committed file – its readers
   * keep a shared lock on it (`RunFile`), so a write to it waits the busy timeout (60 s) and
   * fails. Returns the next run and what closes the reader.
   */
  const commitElsewhere = (run: number) => {
    const { DatabaseSync } = require("node:sqlite")
    const lsm = path.join(dir, "caches-lsm")
    const meta = new DatabaseSync(path.join(lsm, "meta.sqlite"))
    const next = Number(meta.prepare("INSERT INTO cache_runs DEFAULT VALUES RETURNING id").get().id)
    meta
      .prepare("INSERT INTO files (run, file, committed) VALUES (?, ?, 0)")
      .run(next, `run-${next}.sqlite`)
    meta.prepare("UPDATE files SET committed = 1, bytes = 1 WHERE run = ?").run(run)
    meta.close()
    const reader = new DatabaseSync(path.join(lsm, `run-${run}.sqlite`), { readOnly: true })
    reader.exec("PRAGMA locking_mode = EXCLUSIVE")
    reader.prepare("SELECT count(*) FROM cache").get()
    return { next, close: () => reader.close() }
  }

  const keysOf = (run: number) => {
    const { DatabaseSync } = require("node:sqlite")
    const db = new DatabaseSync(path.join(dir, "caches-lsm", `run-${run}.sqlite`))
    try {
      return db
        .prepare("SELECT key FROM cache ORDER BY key")
        .all()
        .map((row: any) => row.key)
    } finally {
      db.close()
    }
  }

  it("writes under the next run once the main process committed the adopted one", async () => {
    const cache = getCache("plugin")
    await cache.set("before", 1)
    persistCaches()
    // this thread as the bundler's process: it writes under the run the main process handed out
    const run = getCacheRun()!
    closeCaches()
    setCacheRun(run)
    const main = commitElsewhere(run)
    try {
      const started = performance.now()
      await getCache("plugin").set("after", 2)
      persistCaches()
      // (not after the busy timeout)
      expect(performance.now() - started).toBeLessThan(10_000)
      expect(keysOf(run)).toEqual(["before"])
      expect(keysOf(main.next)).toEqual(["after"])
      expect(getCacheRun()).toBe(main.next)
      expect(await getCache("plugin").get("before")).toBe(1)
      expect(await getCache("plugin").get("after")).toBe(2)
    } finally {
      main.close()
    }
  }, 90_000)

  it("a commit waits for the batch another thread is writing under the run", async () => {
    const cache = getCache("plugin")
    await cache.set("mine", 1)
    persistCaches()
    const run = getCacheRun()!
    // a query worker in the middle of a batch: the commit takes the file's write lock after it
    const worker = new Worker(
      `
      process.emitWarning = () => {}
      const { workerData, parentPort } = require("node:worker_threads")
      const { DatabaseSync } = require("node:sqlite")
      const db = new DatabaseSync(workerData.file)
      db.exec("PRAGMA busy_timeout = 60000")
      db.exec("BEGIN IMMEDIATE")
      db.prepare("INSERT OR REPLACE INTO cache (name, key, value, tombstone) VALUES (?, ?, ?, 0)")
        .run("plugin", "theirs", workerData.value)
      parentPort.postMessage("writing")
      setTimeout(() => {
        db.exec("COMMIT")
        db.close()
      }, 300)
      `,
      { eval: true, workerData: { file: runFile(), value: encode(2) } },
    )
    await new Promise((resolve, reject) => {
      worker.once("message", resolve)
      worker.once("error", reject)
    })
    await commitCacheRun()
    // (the size the manifest lists is the file's with the batch)
    expect(keysOf(run)).toEqual(["mine", "theirs"])
    expect(await getCache("plugin").get("theirs")).toBe(2)
    await new Promise((resolve) => worker.once("exit", resolve))
  })
})
