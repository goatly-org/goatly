import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Worker } from "node:worker_threads"
import { afterAll, describe, expect, it } from "vitest"
import { LmdbDataStore, lmdbDataStore, type Node } from "../src/index"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-lmdb-store-"))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
let n = 0
const tmpFile = () => path.join(root, `nodes-${++n}.mdb`)

function node(id: string, type: string, data: Record<string, unknown> = {}): Node {
  return { id, parent: null, children: [], internal: { type, contentDigest: id }, ...data }
}

describe("LmdbDataStore", () => {
  it("stores, updates and deletes nodes with a type index", async () => {
    const ds = new LmdbDataStore({ file: tmpFile() })
    await ds.load()
    ds.setNode(node("a", "Post", { title: "A", date: new Date("2020-01-01") }))
    ds.setNode(node("b", "Post"))
    ds.setNode(node("c", "Author"))
    expect(ds.getNode("a")).toMatchObject({ title: "A" })
    expect(ds.countNodes()).toBe(3)
    expect(ds.countNodes("Post")).toBe(2)
    expect(ds.getTypes().sort()).toEqual(["Author", "Post"])
    expect(ds.getNodeIdsByType("Post")).toEqual(["a", "b"])
    // type change
    ds.setNode(node("b", "Author"), node("b", "Post"))
    expect(ds.getNodeIdsByType("Post")).toEqual(["a"])
    expect(ds.getNodeIdsByType("Author")).toEqual(["c", "b"])
    ds.deleteNode(node("c", "Author"))
    expect(ds.getNode("c")).toBeUndefined()
    expect(ds.countNodes()).toBe(2)
    await ds.ready()
    // scans see written data incl. non-JSON values
    const scanned = [...ds.iterateNodesByType("Post")]
    expect(scanned).toHaveLength(1)
    expect((scanned[0] as any).date).toEqual(new Date("2020-01-01"))
    expect(
      ds
        .getNodes()
        .map((x) => x.id)
        .sort(),
    ).toEqual(["a", "b"])
    await ds.close()
  })

  it("keeps the writes and their record structures when a write fails", async () => {
    const file = tmpFile()
    const ds = new LmdbDataStore({ file })
    await ds.load()
    ds.setNode(node("a", "T", { first: { x: 1 } }))
    ds.setNode(node("b", "T", { second: { y: 2 } }))
    // the second node fails once: the transaction is rolled back, the writes stay buffered
    const nodes = (ds as any).nodes
    const putSync = nodes.putSync.bind(nodes)
    let fail = true
    nodes.putSync = (key: unknown, value: unknown) => {
      if (fail && String(key).startsWith("b")) {
        fail = false
        throw new Error("map full")
      }
      return putSync(key, value)
    }
    await expect(ds.persist()).rejects.toThrow("map full")
    await ds.persist()
    await ds.close()
    const next = new LmdbDataStore({ file })
    expect(await next.load()).toBe(true)
    expect(next.getNode("a")?.first).toEqual({ x: 1 })
    expect(next.getNode("b")?.second).toEqual({ y: 2 })
    await next.close()
  })

  it("keeps the structured clone values of the nodes' codec", async () => {
    const file = tmpFile()
    const ds = new LmdbDataStore({ file })
    await ds.load()
    const value: Record<string, unknown> = {
      date: new Date("2020-01-01T00:00:00Z"),
      map: new Map([["k", { v: 1 }]]),
      set: new Set([1, "two"]),
      undef: undefined,
      big: 2n ** 70n,
      bytes: new Uint8Array([1, 2, 3]),
      floats: new Float64Array([1.5]),
      regexp: /a+b/gi,
      nested: [[1, [2, [3]]], { deep: { deeper: "x" } }],
      unicode: "🙂 ü",
    }
    const cyclic = node("cyclic", "T", { value })
    cyclic.self = cyclic
    ds.setNode(cyclic)
    await ds.persist()
    await ds.close()
    const restored = new LmdbDataStore({ file, cacheSize: 1 })
    expect(await restored.load()).toBe(true)
    const read = restored.getNode("cyclic")!
    expect(read.value).toEqual(value)
    expect(read.self).toBe(read)
    await restored.close()
  })

  it("persists nodes and restores them in a new instance", async () => {
    const file = tmpFile()
    const ds = new LmdbDataStore({ file })
    expect(await ds.load()).toBe(false)
    for (let i = 0; i < 2500; i++)
      ds.setNode({
        ...node(`n${i}`, i % 2 ? "Odd" : "Even", { i }),
        internal: { type: i % 2 ? "Odd" : "Even", contentDigest: `d${i}`, counter: i },
      })
    await ds.persist()
    await ds.close()
    const restored = new LmdbDataStore({ file })
    expect(await restored.load()).toBe(true)
    expect(restored.countNodes()).toBe(2500)
    expect(restored.countNodes("Odd")).toBe(1250)
    expect(restored.getNode("n1234")).toMatchObject({ i: 1234 })
    // insertion order is kept (like every datastore)
    expect(restored.getNodeIdsByType("Even").slice(0, 3)).toEqual(["n0", "n2", "n4"])
    expect([...restored.iterateNodesByType("Even")].slice(0, 2).map((x) => x.id)).toEqual([
      "n0",
      "n2",
    ])
    // batched lookups keep the order and report missing nodes
    expect(restored.getNodesByIds(["n3", "missing", "n1"]).map((x) => x?.id)).toEqual([
      "n3",
      undefined,
      "n1",
    ])
    // the type index, digests and the counter are restored without loading nodes
    expect(restored.getNodeType("n7")).toBe("Odd")
    expect(restored.getNodeParent("n7")).toBe(null)
    expect(restored.getNodeParent("missing")).toBeUndefined()
    expect(restored.getNodeDigest("n7")).toBe("d7")
    expect(restored.getMaxNodeCounter()).toBe(2499)
    await restored.close()
  })

  it("indexes parents", async () => {
    const file = tmpFile()
    const ds = new LmdbDataStore({ file })
    await ds.load()
    ds.setNode(node("file", "File"))
    ds.setNode({ ...node("md", "MarkdownRemark"), parent: "file" })
    expect(ds.getNodeParent("md")).toBe("file")
    await ds.persist()
    await ds.close()
    const restored = new LmdbDataStore({ file })
    await restored.load()
    expect(restored.getNodeParent("md")).toBe("file")
    restored.deleteNode(node("md", "MarkdownRemark"))
    expect(restored.getNodeParent("md")).toBeUndefined()
    expect(restored.getNodeDigest("md")).toBeUndefined()
    await restored.close()
  })

  it("keeps memory bounded: evicted nodes are read again, writes are not lost", async () => {
    const ds = new LmdbDataStore({ file: tmpFile(), cacheSize: 100 })
    await ds.load()
    for (let i = 0; i < 5000; i++) ds.setNode(node(`n${i}`, "T", { i, fields: {} }))
    // a mutated node that is set again (as createNodeField does) survives eviction
    const first = ds.getNode("n0")!
    ;(first.fields as any).slug = "/zero/"
    ds.setNode(first)
    await ds.ready()
    for (let i = 1; i < 5000; i++) ds.getNode(`n${i}`)
    const again = ds.getNode("n0")!
    expect(again).not.toBe(first) // evicted and read again
    expect((again.fields as any).slug).toBe("/zero/")
    expect((ds as any).cache.size).toBeLessThanOrEqual(100)
    // scans don't fill the cache
    const before = (ds as any).cache.size
    let count = 0
    for (const _ of ds.iterateNodes()) count++
    expect(count).toBe(5000)
    expect((ds as any).cache.size).toBe(before)
    // trimCache drops the decoded nodes, reads are unchanged
    ds.trimCache()
    expect((ds as any).cache.size).toBe(0)
    expect((ds.getNode("n0")!.fields as any).slug).toBe("/zero/")
    expect(ds.getNode("n4999")).toMatchObject({ i: 4999 })
    await ds.close()
  })

  it("looks up nodes without filling the cache", async () => {
    const ds = new LmdbDataStore({ file: tmpFile(), cacheSize: 100 })
    await ds.load()
    for (let i = 0; i < 500; i++) ds.setNode(node(`n${i}`, "T", { i }))
    await ds.ready()
    ;(ds as any).cache.clear()
    // e.g. a lazy node list a plugin keeps
    const nodes = ds.getNodesByIds(["n1", "missing", "n2"], { cache: false })
    expect(nodes.map((x) => x?.i)).toEqual([1, undefined, 2])
    expect((ds as any).cache.size).toBe(0)
    // cached nodes and buffered writes are returned as they are
    const cached = ds.getNode("n3")
    expect(ds.getNodesByIds(["n3"], { cache: false })[0]).toBe(cached)
    ds.setNode(node("n4", "T", { i: -4 }))
    expect(ds.getNodesByIds(["n4"], { cache: false })[0]).toMatchObject({ i: -4 })
    ds.deleteNode(node("n5", "T"))
    expect(ds.getNodesByIds(["n5"], { cache: false })[0]).toBeUndefined()
    expect((ds as any).cache.size).toBe(1)
    await ds.close()
  })

  it("reads written nodes back as stored (mutations without setNode are not kept)", async () => {
    const ds = new LmdbDataStore({ file: tmpFile() })
    await ds.load()
    const created = node("a", "T", { title: "A" })
    ds.setNode(created)
    await ds.ready()
    // e.g. a plugin mutating a node after createNode: the main thread sees what workers see
    created.title = "mutated"
    expect(ds.getNode("a")!.title).toBe("A")
    await ds.close()
  })

  it("stores nodes with very long ids", async () => {
    const file = tmpFile()
    const ds = new LmdbDataStore({ file, cacheSize: 1 })
    await ds.load()
    const long = `SitePage /${"a-very-long-path/".repeat(400)}`
    const unicode = `SitePage /${"ü".repeat(1500)}/`
    ds.setNode(node(long, "SitePage", { v: 1 }))
    ds.setNode(node(unicode, "SitePage", { v: 2 }))
    ds.setNode(node("short", "SitePage", { v: 3 }))
    await ds.persist()
    await ds.close()
    const restored = new LmdbDataStore({ file, cacheSize: 1 })
    await restored.load()
    expect(restored.getNode(long)).toMatchObject({ id: long, v: 1 })
    expect(restored.getNode(unicode)).toMatchObject({ id: unicode, v: 2 })
    expect(restored.getNodeIdsByType("SitePage")).toEqual([long, unicode, "short"])
    restored.deleteNode(node(long, "SitePage"))
    await restored.persist()
    expect(restored.getNode(long)).toBeUndefined()
    expect([...restored.iterateNodes()].map((x) => x.v)).toEqual([2, 3])
    await restored.close()
  })

  it("looks up many nodes in one call", async () => {
    const ds = new LmdbDataStore({ file: tmpFile(), cacheSize: 1 })
    await ds.load()
    for (let i = 0; i < 1234; i++) ds.setNode(node(`n${i}`, "T", { i }))
    await ds.ready()
    const ids = Array.from({ length: 1234 }, (_, i) => `n${1233 - i}`)
    expect(ds.getNodesByIds(ids).map((x) => x?.i)).toEqual(ids.map((id) => Number(id.slice(1))))
    await ds.close()
  })

  it("starts empty when opened without load() and writes its metadata for workers", async () => {
    const file = tmpFile()
    const first = new LmdbDataStore({ file })
    first.setNode(node("old", "T"))
    await first.persist()
    await first.close()
    // e.g. a fresh build: the core does not restore nodes
    const fresh = new LmdbDataStore({ file })
    fresh.setNode(node("new", "T"))
    await fresh.persist()
    expect(fresh.getNodes().map((x) => x.id)).toEqual(["new"])
    // a worker (read-only) accepts the database
    const reader = new LmdbDataStore({ file })
    ;(reader as any).readonly = true
    expect(await reader.load()).toBe(true)
    expect(reader.countNodes()).toBe(1)
    expect(reader.getNode("new")).toMatchObject({ id: "new" })
    await fresh.close()
  })

  it("keeps each scan's position when scans interleave and nodes change", async () => {
    const ds = new LmdbDataStore({ file: tmpFile(), cacheSize: 1 })
    await ds.load()
    for (let i = 0; i < 600; i++) ds.setNode(node(`n${i}`, "T", { i }))
    await ds.ready()
    // e.g. a query waiting for async resolvers in the middle of its scan while another query scans
    const first = ds.iterateNodesByType("T")[Symbol.iterator]()
    const seen: number[] = []
    for (let i = 0; i < 300; i++) seen.push((first.next().value as Node).i as number)
    expect([...ds.iterateNodesByType("T")]).toHaveLength(600)
    // an update in the middle of the scan is seen, a deleted node is skipped
    ds.setNode(node("n400", "T", { i: -400 }))
    ds.deleteNode(node("n401", "T"))
    for (let r = first.next(); !r.done; r = first.next()) seen.push(r.value.i as number)
    expect(seen).toEqual(
      Array.from({ length: 600 }, (_, i) => (i === 400 ? -400 : i)).filter((i) => i !== 401),
    )
    await ds.close()
  })

  it("does not restore the nodes of a run that did not finish", async () => {
    const file = tmpFile()
    const ds = new LmdbDataStore({ file })
    await ds.load()
    for (let i = 0; i < 10; i++) ds.setNode(node(`n${i}`, "T"))
    await ds.persist()
    // the next run writes (more than one flush) and is killed before it persists
    for (let i = 10; i < 2500; i++) ds.setNode(node(`n${i}`, "T"))
    await ds.close()
    const next = new LmdbDataStore({ file })
    expect(await next.load()).toBe(false)
    expect(next.countNodes()).toBe(0)
    // ... and starts empty (no leftovers in the database)
    next.setNode(node("fresh", "T"))
    await next.persist()
    await next.close()
    const last = new LmdbDataStore({ file })
    expect(await last.load()).toBe(true)
    expect(last.getNodeIdsByType("T")).toEqual(["fresh"])
    await last.close()
  })

  it("writes recreated nodes in the order of the type index", async () => {
    const file = tmpFile()
    const ds = new LmdbDataStore({ file })
    await ds.load()
    for (const id of ["a", "b", "c"]) ds.setNode(node(id, "T"))
    await ds.ready()
    // a transformer deleting and creating its child again (same id, before the next flush)
    ds.deleteNode(node("b", "T"))
    ds.setNode(node("x", "T"))
    ds.setNode(node("b", "T", { again: true }))
    // a type change moves the node to the end of its new type (set again: keeps its position)
    ds.setNode(node("z", "U"))
    ds.setNode(node("a", "U"), node("a", "T"))
    ds.setNode(node("a", "U", { retyped: true }))
    expect(ds.getNodeIdsByType("T")).toEqual(["c", "x", "b"])
    expect(ds.getNodeIdsByType("U")).toEqual(["z", "a"])
    await ds.persist()
    expect([...ds.iterateNodesByType("T")].map((x) => x.id)).toEqual(["c", "x", "b"])
    expect([...ds.iterateNodesByType("U")].map((x) => x.id)).toEqual(["z", "a"])
    expect(ds.getNodes().map((x) => x.id)).toEqual(["c", "x", "b", "z", "a"])
    await ds.close()
    const restored = new LmdbDataStore({ file })
    await restored.load()
    expect(restored.getNodeIdsByType("T")).toEqual(["c", "x", "b"])
    expect(restored.getNodeIdsByType("U")).toEqual(["z", "a"])
    expect(restored.getNodes().map((x) => x.id)).toEqual(["c", "x", "b", "z", "a"])
    expect(restored.getNode("a")).toMatchObject({ retyped: true })
    // (one index row per node)
    expect([...(restored as any).index.getKeys()]).toHaveLength(5)
    await restored.close()
  })

  it("keeps the shared record structures across reopens", async () => {
    const file = tmpFile()
    const ds = new LmdbDataStore({ file, cacheSize: 1 })
    await ds.load()
    for (let i = 0; i < 50; i++) ds.setNode(node(`a${i}`, "A", { [`shape${i % 5}`]: { x: i } }))
    await ds.persist()
    await ds.close()
    // a later run adds new object shapes after the structures of the first one
    const second = new LmdbDataStore({ file, cacheSize: 1 })
    await second.load()
    for (let i = 0; i < 50; i++) second.setNode(node(`b${i}`, "B", { [`other${i % 7}`]: { y: i } }))
    await second.persist()
    await second.close()
    const third = new LmdbDataStore({ file, cacheSize: 1 })
    await third.load()
    for (let i = 0; i < 50; i++) {
      expect(third.getNode(`a${i}`)![`shape${i % 5}`]).toEqual({ x: i })
      expect(third.getNode(`b${i}`)![`other${i % 7}`]).toEqual({ y: i })
    }
    await third.close()
  })

  it("starts over when the database was written by another version", async () => {
    const file = tmpFile()
    const ds = new LmdbDataStore({ file })
    await ds.load()
    ds.setNode(node("a", "T"))
    await ds.persist()
    ;(ds as any).meta.putSync("version", 0)
    await ds.close()
    const next = new LmdbDataStore({ file })
    expect(await next.load()).toBe(false)
    expect(next.countNodes()).toBe(0)
    expect(next.getNode("a")).toBeUndefined()
    await next.close()
  })

  it("is shared with worker threads (read-only, no copy)", async () => {
    const file = tmpFile()
    const ds = lmdbDataStore({ file })({ cacheDir: root })
    await ds.load()
    for (let i = 0; i < 1000; i++) ds.setNode(node(`n${i}`, "T", { i }))
    await ds.persist()
    // (the built package – run `pnpm build` first)
    const entry = path.resolve(import.meta.dirname, "../dist/index.js")
    const worker = new Worker(
      `
      const { parentPort, workerData } = require("node:worker_threads")
      import(workerData.entry).then(async ({ LmdbDataStore }) => {
        const ds = new LmdbDataStore({ file: workerData.file })
        const loaded = await ds.load()
        let writeError = ""
        try { ds.setNode({ id: "x", parent: null, children: [], internal: { type: "T", contentDigest: "x" } }) }
        catch (e) { writeError = e.message }
        parentPort.postMessage({ loaded, count: ds.countNodes(), node: ds.getNode("n999"), ids: ds.getNodeIdsByType("T").slice(0, 2), writeError, cacheSize: ds.cache.half * 2 })
      }).catch((e) => parentPort.postMessage({ error: e.stack }))`,
      { eval: true, workerData: { file, entry } },
    )
    const result = await new Promise<any>((resolve, reject) => {
      worker.once("message", resolve)
      worker.once("error", reject)
    })
    await worker.terminate()
    expect(result.error).toBeUndefined()
    expect(result).toMatchObject({
      loaded: true,
      count: 1000,
      node: { i: 999 },
      ids: ["n0", "n1"],
      // (query workers read most nodes once per page: a smaller cache)
      cacheSize: 2000,
    })
    expect(result.writeError).toMatch(/read-only/)
    // the main thread keeps working with the database after the worker is gone
    ds.setNode(node("after", "T"))
    await ds.persist()
    expect(ds.getNode("after")).toMatchObject({ id: "after" })
    await ds.close()
  })
})
