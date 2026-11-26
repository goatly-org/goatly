import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Worker } from "node:worker_threads"
import { afterAll, describe, expect, it } from "vitest"
import { SqliteDataStore, sqliteDataStore, type Node } from "../src/index"
import { openDatabase } from "../src/sqlite"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-sqlite-store-"))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
let n = 0
const tmpFile = () => path.join(root, `nodes-${++n}.sqlite`)

function node(id: string, type: string, data: Record<string, unknown> = {}): Node {
  return { id, parent: null, children: [], internal: { type, contentDigest: id }, ...data }
}

describe("SqliteDataStore", () => {
  it("stores, updates and deletes nodes with a type index", async () => {
    const ds = new SqliteDataStore({ file: tmpFile() })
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
    // scans see flushed data incl. non-JSON values
    const scanned = [...ds.iterateNodesByType("Post")]
    expect(scanned).toHaveLength(1)
    expect((scanned[0] as any).date).toEqual(new Date("2020-01-01"))
    expect(
      ds
        .getNodes()
        .map((x) => x.id)
        .sort(),
    ).toEqual(["a", "b"])
    ds.close()
  })

  it("persists nodes and restores them in a new instance", async () => {
    const file = tmpFile()
    const ds = new SqliteDataStore({ file })
    expect(await ds.load()).toBe(false)
    for (let i = 0; i < 2500; i++) ds.setNode(node(`n${i}`, i % 2 ? "Odd" : "Even", { i }))
    await ds.persist()
    ds.close()
    const restored = new SqliteDataStore({ file })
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
    // the type and parent indexes are restored without loading nodes
    expect(restored.getNodeType("n7")).toBe("Odd")
    expect(restored.getNodeParent("n7")).toBe(null)
    expect(restored.getNodeParent("missing")).toBeUndefined()
    restored.close()
  })

  it("indexes parents", async () => {
    const file = tmpFile()
    const ds = new SqliteDataStore({ file })
    await ds.load()
    ds.setNode(node("file", "File"))
    ds.setNode({ ...node("md", "MarkdownRemark"), parent: "file" })
    expect(ds.getNodeParent("md")).toBe("file")
    await ds.persist()
    ds.close()
    const restored = new SqliteDataStore({ file })
    await restored.load()
    expect(restored.getNodeParent("md")).toBe("file")
    restored.deleteNode(node("md", "MarkdownRemark"))
    expect(restored.getNodeParent("md")).toBeUndefined()
    restored.close()
  })

  it("keeps memory bounded: evicted nodes are read again, writes are not lost", async () => {
    const ds = new SqliteDataStore({ file: tmpFile(), cacheSize: 100 })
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
    ds.close()
  })

  it("reads written nodes back as stored (mutations without setNode are not kept)", async () => {
    const ds = new SqliteDataStore({ file: tmpFile() })
    await ds.load()
    const created = node("a", "T", { title: "A" })
    ds.setNode(created)
    await ds.ready()
    // e.g. a plugin mutating a node after createNode: the main thread sees what workers see
    created.title = "mutated"
    expect(ds.getNode("a")!.title).toBe("A")
    ds.close()
  })

  it("restores the highest node counter and content digests without loading nodes", async () => {
    const file = tmpFile()
    const ds = new SqliteDataStore({ file })
    await ds.load()
    for (const [id, counter] of [
      ["a", 3],
      ["b", 7],
      ["c", 5],
    ] as const)
      ds.setNode({ ...node(id, "T"), internal: { type: "T", contentDigest: id, counter } })
    expect(ds.getMaxNodeCounter()).toBe(7)
    expect(ds.getNodeDigest("b")).toBe("b")
    await ds.persist()
    ds.close()
    const restored = new SqliteDataStore({ file })
    await restored.load()
    expect(restored.getMaxNodeCounter()).toBe(7)
    // content digests too (unchanged nodes are detected without loading them)
    expect(restored.getNodeDigest("b")).toBe("b")
    restored.deleteNode(node("b", "T"))
    expect(restored.getNodeDigest("b")).toBeUndefined()
    restored.close()
  })

  it("looks up more nodes than fit in one statement", async () => {
    const ds = new SqliteDataStore({ file: tmpFile(), cacheSize: 1 })
    await ds.load()
    for (let i = 0; i < 1234; i++) ds.setNode(node(`n${i}`, "T", { i }))
    await ds.ready()
    const ids = Array.from({ length: 1234 }, (_, i) => `n${1233 - i}`)
    expect(ds.getNodesByIds(ids).map((x) => x?.i)).toEqual(ids.map((id) => Number(id.slice(1))))
    ds.close()
  })

  it("starts empty when opened without load() and writes its metadata for workers", async () => {
    const file = tmpFile()
    const first = new SqliteDataStore({ file })
    first.setNode(node("old", "T"))
    await first.persist()
    first.close()
    // e.g. a fresh build: the core does not restore nodes
    const fresh = new SqliteDataStore({ file })
    fresh.setNode(node("new", "T"))
    await fresh.persist()
    expect(fresh.getNodes().map((n) => n.id)).toEqual(["new"])
    // a worker (read-only) accepts the database
    const reader = new SqliteDataStore({ file })
    ;(reader as any).readonly = true
    expect(await reader.load()).toBe(true)
    expect(reader.countNodes()).toBe(1)
    reader.close()
    fresh.close()
  })

  it("keeps each scan's position when scans interleave", async () => {
    const ds = new SqliteDataStore({ file: tmpFile(), cacheSize: 1 })
    await ds.load()
    for (let i = 0; i < 600; i++) ds.setNode(node(`n${i}`, "T", { i }))
    await ds.ready()
    // e.g. a query waiting for async resolvers in the middle of its scan while another query scans
    const first = ds.iterateNodesByType("T")[Symbol.iterator]()
    const seen: number[] = []
    for (let i = 0; i < 300; i++) seen.push((first.next().value as Node).i as number)
    expect([...ds.iterateNodesByType("T")]).toHaveLength(600)
    for (let r = first.next(); !r.done; r = first.next()) seen.push(r.value.i as number)
    expect(seen).toEqual(Array.from({ length: 600 }, (_, i) => i))
    ds.close()
  })

  it("does not restore the nodes of a run that did not finish", async () => {
    const file = tmpFile()
    const ds = new SqliteDataStore({ file })
    await ds.load()
    for (let i = 0; i < 10; i++) ds.setNode(node(`n${i}`, "T"))
    await ds.persist()
    // the next run writes (more than one flush) and is killed before it persists
    for (let i = 10; i < 2500; i++) ds.setNode(node(`n${i}`, "T"))
    ds.close()
    const next = new SqliteDataStore({ file })
    expect(await next.load()).toBe(false)
    expect(next.countNodes()).toBe(0)
    // ... and starts empty (no leftovers in the database)
    next.setNode(node("fresh", "T"))
    await next.persist()
    next.close()
    const last = new SqliteDataStore({ file })
    expect(await last.load()).toBe(true)
    expect(last.getNodeIdsByType("T")).toEqual(["fresh"])
    last.close()
  })

  it("writes what persist() wrote through to the disk with sync(), unless a reader keeps it from that", async () => {
    const file = tmpFile()
    const ds = new SqliteDataStore({ file })
    await ds.load()
    for (let i = 0; i < 2500; i++) ds.setNode(node(`n${i}`, "T", { i }))
    await ds.persist()
    // (e.g. a query worker in the middle of a read)
    const reader = openDatabase(file, { readonly: true })
    const rows = reader.prepare("SELECT id FROM nodes").iterate()
    rows.next()
    expect(() => ds.sync()).toThrow("another connection keeps the checkpoint from completing")
    rows.return?.()
    reader.close()
    // all of it in the database file (the WAL emptied)
    ds.sync()
    expect(fs.statSync(`${file}-wal`).size).toBe(0)
    ds.setNode(node("after", "T"))
    await ds.persist()
    ds.close()
    const restored = new SqliteDataStore({ file })
    expect(await restored.load()).toBe(true)
    expect(restored.countNodes("T")).toBe(2501)
    restored.close()
  })

  it("writes recreated nodes in the order of the type index", async () => {
    const file = tmpFile()
    const ds = new SqliteDataStore({ file })
    await ds.load()
    for (const id of ["a", "b", "c"]) ds.setNode(node(id, "T"))
    await ds.ready()
    // a transformer deleting and creating its child again (same id, before the next flush)
    ds.deleteNode(node("b", "T"))
    ds.setNode(node("b", "T", { again: true }))
    // a type change moves the node to the end of its new type (set again: keeps its position)
    ds.setNode(node("z", "U"))
    ds.setNode(node("a", "U"), node("a", "T"))
    ds.setNode(node("a", "U", { retyped: true }))
    expect(ds.getNodeIdsByType("T")).toEqual(["c", "b"])
    expect(ds.getNodeIdsByType("U")).toEqual(["z", "a"])
    await ds.persist()
    expect([...ds.iterateNodesByType("T")].map((n) => n.id)).toEqual(["c", "b"])
    expect([...ds.iterateNodesByType("U")].map((n) => n.id)).toEqual(["z", "a"])
    ds.close()
    const restored = new SqliteDataStore({ file })
    await restored.load()
    expect(restored.getNodeIdsByType("T")).toEqual(["c", "b"])
    expect(restored.getNodeIdsByType("U")).toEqual(["z", "a"])
    restored.close()
  })

  it("starts over when the nodes table lacks a column of this version", async () => {
    const file = tmpFile()
    const ds = new SqliteDataStore({ file })
    await ds.load()
    ds.setNode(node("a", "T"))
    await ds.persist()
    // e.g. written by an earlier build with the same schema version but without the digest column
    ;(ds as any).open().exec("ALTER TABLE nodes DROP COLUMN digest")
    ds.close()
    const next = new SqliteDataStore({ file })
    expect(await next.load()).toBe(false)
    next.setNode(node("b", "T"))
    expect(next.getNodeDigest("b")).toBe("b")
    await next.persist()
    next.close()
  })

  it("keeps the writes and their record structures when a write fails", async () => {
    const file = tmpFile()
    const ds = new SqliteDataStore({ file })
    await ds.load()
    ds.setNode(node("a", "T", { first: { x: 1 } }))
    ds.setNode(node("b", "T", { second: { y: 2 } }))
    // the second row fails once (e.g. a full disk): the transaction is rolled back
    const upsert = (ds as any).stmt.upsert
    const run = upsert.run.bind(upsert)
    let fail = true
    upsert.run = (...args: unknown[]) => {
      if (fail && args[0] === "b") {
        fail = false
        throw new Error("disk full")
      }
      return run(...args)
    }
    await expect(ds.persist()).rejects.toThrow("disk full")
    await ds.persist()
    ds.close()
    const next = new SqliteDataStore({ file })
    expect(await next.load()).toBe(true)
    expect(next.getNode("a")?.first).toEqual({ x: 1 })
    expect(next.getNode("b")?.second).toEqual({ y: 2 })
    next.close()
  })

  it("starts over when the database was written by another version", async () => {
    const file = tmpFile()
    const ds = new SqliteDataStore({ file })
    await ds.load()
    ds.setNode(node("a", "T"))
    await ds.persist()
    ;(ds as any).open().exec("UPDATE meta SET value = 'other' WHERE key = 'version'")
    ds.close()
    const next = new SqliteDataStore({ file })
    expect(await next.load()).toBe(false)
    expect(next.countNodes()).toBe(0)
    next.close()
  })

  it("is shared with worker threads (read-only, no copy)", async () => {
    const file = tmpFile()
    const ds = sqliteDataStore({ file })({ cacheDir: root })
    await ds.load()
    for (let i = 0; i < 1000; i++) ds.setNode(node(`n${i}`, "T", { i }))
    await ds.persist()
    // (the built package – run `pnpm build` first)
    const entry = path.resolve(import.meta.dirname, "../dist/index.js")
    const worker = new Worker(
      `
      const { parentPort, workerData } = require("node:worker_threads")
      import(workerData.entry).then(async ({ SqliteDataStore }) => {
        const ds = new SqliteDataStore({ file: workerData.file })
        const loaded = await ds.load()
        let writeError = ""
        try { ds.setNode({ id: "x", parent: null, children: [], internal: { type: "T", contentDigest: "x" } }) }
        catch (e) { writeError = e.message }
        parentPort.postMessage({ loaded, count: ds.countNodes(), node: ds.getNode("n999"), writeError })
      })`,
      { eval: true, workerData: { file, entry } },
    )
    const result = await new Promise<any>((resolve, reject) => {
      worker.once("message", resolve)
      worker.once("error", reject)
    })
    await worker.terminate()
    expect(result).toMatchObject({ loaded: true, count: 1000, node: { i: 999 } })
    expect(result.writeError).toMatch(/read-only/)
    ds.close()
  })
})
