import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { Worker } from "node:worker_threads"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  closeCaches,
  getCache,
  getCacheRun,
  persistCaches,
  setCacheRoot,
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
})
