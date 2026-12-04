import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Worker } from "node:worker_threads"
import { afterAll, describe, expect, it } from "vitest"
import { LogFileDataStore } from "../src/node/datastore/logfile"
import type { Node } from "../src/node/types"

/**
 * The logfile store's segments while readers hold its files open, as query workers do during a
 * build: a read-only store (what a query worker opens) reads the segments through the descriptors
 * it opened when it loaded, a worker thread holds descriptors of its own (a segment, the index log,
 * the index) – and the main thread's persist() compacts a segment away, rebases (a new `index`
 * snapshot replaces the old one) and removes the files the index no longer lists.
 *
 * On every OS: the deleted files are gone from the directory at once (POSIX delete semantics, which
 * Windows has on NTFS), the old descriptors still read the old records, and `index` is replaced
 * while a reader has it open (on Windows the rename is retried until the reader closes it).
 */

const root = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-logfile-readers-"))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
const open = (dir: string, cacheSize?: number) => new LogFileDataStore({ dir, cacheSize })
const segmentFiles = (dir: string) =>
  fs
    .readdirSync(dir)
    .filter((f) => f.startsWith("segment-"))
    .sort()
const logFiles = (dir: string) =>
  fs
    .readdirSync(dir)
    .filter((f) => f.startsWith("index-log"))
    .sort()
const sha1 = (bytes: Uint8Array) => createHash("sha1").update(bytes).digest("hex")

function node(id: string, type: string, data: Record<string, unknown> = {}): Node {
  return { id, parent: null, children: [], internal: { type, contentDigest: id }, ...data }
}

/**
 * a worker thread with descriptors of its own: it answers `read` (its descriptors' bytes) and
 * `hold` (opens `index`, reads it, closes it `ms` later)
 */
const WORKER = `
const fs = require("node:fs")
const { createHash } = require("node:crypto")
const { parentPort, workerData } = require("node:worker_threads")
const sha1 = (b) => createHash("sha1").update(b).digest("hex")
const readAll = (fd) => {
  const buf = Buffer.alloc(fs.fstatSync(fd).size)
  for (let done = 0; done < buf.length; ) {
    const k = fs.readSync(fd, buf, done, buf.length - done, done)
    if (k <= 0) break
    done += k
  }
  return buf
}
// (opened now, kept open: the segment the compaction deletes and the index log it removes)
const own = workerData.held.map((file) => fs.openSync(file, "r"))
parentPort.on("message", (m) => {
  try {
    if (m.op === "read") {
      parentPort.postMessage({ held: own.map((fd) => sha1(readAll(fd))) })
    } else if (m.op === "hold") {
      const fd = fs.openSync(m.file, "r")
      const hash = sha1(readAll(fd))
      parentPort.postMessage({ holding: hash })
      setTimeout(() => {
        fs.closeSync(fd)
        parentPort.postMessage({ released: true })
      }, m.ms)
    }
  } catch (e) {
    parentPort.postMessage({ error: e.stack })
  }
})
parentPort.postMessage({ attached: true })`

describe("logfile store: compaction while readers hold the files open", () => {
  it("deletes and replaces files that readers in this thread and a worker have open", async () => {
    const dir = path.join(root, "store")
    const body = "x".repeat(1000)
    // run 1: a segment of 100 records; run 2: a small one (and an index log file)
    const first = open(dir)
    for (let i = 0; i < 100; i++) first.setNode(node(`n${i}`, "T", { i, r: 0, body }))
    await first.persist()
    first.close()
    const [initial] = segmentFiles(dir)
    const second = open(dir)
    await second.load()
    second.setNode(node("s", "S", { body: "small" }))
    await second.persist()
    second.close()
    const oldLogs = logFiles(dir)
    expect(oldLogs.length).toBeGreaterThan(0)
    expect(segmentFiles(dir)).toHaveLength(2)

    // run 3: the readers open the persisted files (as query workers do), then it compacts
    const main = open(dir, 1)
    expect(await main.load()).toBe(true)
    // (a query worker's store: read-only, a cache of one node – every read goes to its descriptors)
    const reader = new LogFileDataStore({ dir, cacheSize: 1, readonly: true })
    expect(await reader.load()).toBe(true)
    const indexFile = path.join(dir, "index")
    const held = [path.join(dir, initial!), ...oldLogs.map((f) => path.join(dir, f))]
    const heldHashes = held.map((f) => sha1(fs.readFileSync(f)))
    const oldIndex = sha1(fs.readFileSync(indexFile))
    const expected = {
      T: Array.from({ length: 100 }, (_, i) => [`n${i}`, i, 0]),
      S: [["s", "small"]],
    }
    const readHere = () => ({
      T: [...reader.iterateNodesByType("T")].map((x) => [x.id, x.i, x.r]),
      S: [...reader.iterateNodesByType("S")].map((x) => [x.id, x.body]),
    })
    expect(readHere()).toEqual(expected)
    const worker = new Worker(WORKER, { eval: true, workerData: { held } })
    try {
      const next = () =>
        new Promise<any>((resolve, reject) => {
          const onError = (e: Error) => reject(e)
          worker.once("message", (m) => {
            worker.off("error", onError)
            if (m.error) reject(new Error(m.error))
            else resolve(m)
          })
          worker.once("error", onError)
        })
      expect(await next()).toEqual({ attached: true })
      const readThere = async () => {
        worker.postMessage({ op: "read" })
        return (await next()).held as string[]
      }
      expect(await readThere()).toEqual(heldHashes)

      // 60 of the first segment's records superseded: it is compacted away; a rebase makes the
      // index a new snapshot (it replaces `index`, the old snapshot's log files are removed)
      for (let i = 0; i < 60; i++) main.setNode(node(`n${i}`, "T", { i, r: 3, body }))
      ;(main as any).rebaseAt = 1
      // (the worker holds `index` open while it is replaced, and closes it a moment later)
      worker.postMessage({ op: "hold", file: indexFile, ms: 200 })
      expect(await next()).toEqual({ holding: oldIndex })
      const released = next()
      await main.persist()

      // the deleted files are gone from the directory right away (not "delete pending")
      const names = fs.readdirSync(dir)
      expect(names).not.toContain(initial)
      for (const log of oldLogs) expect(names).not.toContain(log)
      expect(segmentFiles(dir)).toHaveLength(2)
      expect(names.filter((f) => f.endsWith(".tmp"))).toEqual([])
      expect(sha1(fs.readFileSync(indexFile))).not.toBe(oldIndex)
      // (their names can be taken again at once)
      fs.writeFileSync(path.join(dir, initial!), "x")
      fs.rmSync(path.join(dir, initial!))
      expect(await released).toEqual({ released: true })

      // the readers still read the records they loaded, through their descriptors
      expect(readHere()).toEqual(expected)
      expect(await readThere()).toEqual(heldHashes)

      // the store reads the new state, and so does a new run
      expect(main.getNode("n7")).toMatchObject({ i: 7, r: 3 })
      expect(main.getNode("n70")).toMatchObject({ i: 70, r: 0 })
      const restored = open(dir, 1)
      try {
        expect(await restored.load()).toBe(true)
        expect([...restored.iterateNodesByType("T")].map((x) => [x.i, x.r])).toEqual(
          Array.from({ length: 100 }, (_, i) => [i, i < 60 ? 3 : 0]),
        )
        expect(restored.getNode("s")).toMatchObject({ body: "small" })
      } finally {
        restored.close()
      }
    } finally {
      await worker.terminate()
      reader.close()
      main.close()
    }
  }, 20_000)
})
