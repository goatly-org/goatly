import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Worker, setEnvironmentData } from "node:worker_threads"
import { afterAll, describe, expect, it } from "vitest"
import { SEGMENT_BYTES } from "../src/arena"
import { SharedMemoryDataStore, sharedMemoryDataStore, type Node } from "../src/index"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-shm-store-"))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
let n = 0
const tmpDir = () => path.join(root, `store-${++n}`)

function node(id: string, type: string, data: Record<string, unknown> = {}): Node {
  return { id, parent: null, children: [], internal: { type, contentDigest: id }, ...data }
}

/** what a persisted store looks like to a new process (no shared memory of the previous one) */
function reopen(dir: string, options: { cacheSize?: number } = {}) {
  setEnvironmentData(`little-gatsby-datastore-shared-memory:${dir}`, undefined as never)
  return new SharedMemoryDataStore({ dir, ...options })
}

/** runs `code` in a worker thread with `ds` (a SharedMemoryDataStore of the built package) */
async function inWorker(code: string, data: Record<string, unknown>) {
  // (the built package – run `pnpm build` first)
  const entry = path.resolve(import.meta.dirname, "../dist/index.js")
  const worker = new Worker(
    `
    const { parentPort, workerData } = require("node:worker_threads")
    import(workerData.entry).then(async ({ SharedMemoryDataStore }) => {
      const ds = new SharedMemoryDataStore({ dir: workerData.dir })
      const loaded = await ds.load()
      ${code}
    }).catch((e) => parentPort.postMessage({ error: e.stack }))`,
    { eval: true, workerData: { ...data, entry } },
  )
  try {
    const result = await new Promise<any>((resolve, reject) => {
      worker.once("message", resolve)
      worker.once("error", reject)
    })
    if (result.error) throw new Error(result.error)
    return result
  } finally {
    await worker.terminate()
  }
}

describe("SharedMemoryDataStore", () => {
  it("stores, updates and deletes nodes with a type index", async () => {
    const ds = new SharedMemoryDataStore({ dir: tmpDir() })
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
    expect(ds.getNodeType("b")).toBe("Author")
    ds.deleteNode(node("c", "Author"))
    expect(ds.getNode("c")).toBeUndefined()
    expect(ds.getNodeType("c")).toBeUndefined()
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
  })

  it("keeps values that v8.serialize keeps", async () => {
    const dir = tmpDir()
    const ds = new SharedMemoryDataStore({ dir })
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
    const restored = reopen(dir, { cacheSize: 1 })
    expect(await restored.load()).toBe(true)
    const read = restored.getNode("cyclic")!
    expect(read.value).toEqual(value)
    expect(read.self).toBe(read)
  })

  it("decodes Buffers as copies, not views of the shared memory", async () => {
    const ds = new SharedMemoryDataStore({ dir: tmpDir(), cacheSize: 1 })
    await ds.load()
    ds.setNode(node("a", "T", { buf: Buffer.from("abc"), bytes: new Uint8Array([1, 2, 3]) }))
    ds.setNode(node("b", "T"))
    await ds.ready()
    const first = ds.getNode("a")!
    // a plugin writing into a decoded value without setting the node again
    ;(first.buf as Buffer)[0] = 120
    ;(first.bytes as Uint8Array)[0] = 99
    ds.getNode("b") // evicts "a"
    const again = ds.getNode("a")!
    expect((again.buf as Buffer).toString()).toBe("abc")
    expect([...(again.bytes as Uint8Array)]).toEqual([1, 2, 3])
  })

  it("persists nodes and restores them in a new instance", async () => {
    const dir = tmpDir()
    const ds = new SharedMemoryDataStore({ dir })
    expect(await ds.load()).toBe(false)
    for (let i = 0; i < 2500; i++)
      ds.setNode({
        ...node(`n${i}`, i % 2 ? "Odd" : "Even", { i }),
        internal: { type: i % 2 ? "Odd" : "Even", contentDigest: `d${i}`, counter: i },
      })
    await ds.persist()
    const restored = reopen(dir)
    expect(await restored.load()).toBe(true)
    expect(restored.countNodes()).toBe(2500)
    expect(restored.countNodes("Odd")).toBe(1250)
    expect(restored.getNode("n1234")).toMatchObject({ i: 1234 })
    // insertion order is kept (like the memory store)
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
    // the type index, digests and the counter are restored without decoding nodes
    expect(restored.getNodeType("n7")).toBe("Odd")
    expect(restored.getNodeParent("n7")).toBe(null)
    expect(restored.getNodeParent("missing")).toBeUndefined()
    expect(restored.getNodeDigest("n7")).toBe("d7")
    expect(restored.getMaxNodeCounter()).toBe(2499)
  })

  it("indexes parents and digests of pending and written nodes", async () => {
    const dir = tmpDir()
    const ds = new SharedMemoryDataStore({ dir })
    await ds.load()
    ds.setNode(node("file", "File"))
    ds.setNode({ ...node("md", "MarkdownRemark"), parent: "file" })
    expect(ds.getNodeParent("md")).toBe("file")
    expect(ds.getNodeDigest("md")).toBe("md")
    await ds.ready()
    expect(ds.getNodeParent("md")).toBe("file")
    expect(ds.getNodeDigest("md")).toBe("md")
    await ds.persist()
    const restored = reopen(dir)
    await restored.load()
    expect(restored.getNodeParent("md")).toBe("file")
    restored.deleteNode(node("md", "MarkdownRemark"))
    expect(restored.getNodeParent("md")).toBeUndefined()
    expect(restored.getNodeDigest("md")).toBeUndefined()
  })

  it("keeps memory bounded: evicted nodes are decoded again, writes are not lost", async () => {
    const ds = new SharedMemoryDataStore({ dir: tmpDir(), cacheSize: 100 })
    await ds.load()
    for (let i = 0; i < 5000; i++) ds.setNode(node(`n${i}`, "T", { i, fields: {} }))
    // a mutated node that is set again (as createNodeField does) survives eviction
    const first = ds.getNode("n0")!
    ;(first.fields as any).slug = "/zero/"
    ds.setNode(first)
    await ds.ready()
    for (let i = 1; i < 5000; i++) ds.getNode(`n${i}`)
    const again = ds.getNode("n0")!
    expect(again).not.toBe(first) // evicted and decoded again
    expect((again.fields as any).slug).toBe("/zero/")
    expect((ds as any).cache.size).toBeLessThanOrEqual(100)
    // scans don't fill the cache
    const before = (ds as any).cache.size
    let count = 0
    for (const _ of ds.iterateNodes()) count++
    expect(count).toBe(5000)
    expect((ds as any).cache.size).toBe(before)
  })

  it("looks up nodes without filling the cache", async () => {
    const ds = new SharedMemoryDataStore({ dir: tmpDir(), cacheSize: 100 })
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
    expect((ds as any).cache.size).toBe(1)
  })

  it("reads written nodes back as stored (mutations without setNode are not kept)", async () => {
    const ds = new SharedMemoryDataStore({ dir: tmpDir() })
    await ds.load()
    const created = node("a", "T", { title: "A" })
    ds.setNode(created)
    await ds.ready()
    // e.g. a plugin mutating a node after createNode: the main thread sees what workers see
    created.title = "mutated"
    expect(ds.getNode("a")!.title).toBe("A")
  })

  it("keeps each scan's position when scans interleave and nodes change", async () => {
    const ds = new SharedMemoryDataStore({ dir: tmpDir(), cacheSize: 1 })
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
  })

  it("starts empty when opened without load() and replaces the persisted nodes", async () => {
    const dir = tmpDir()
    const first = new SharedMemoryDataStore({ dir })
    first.setNode(node("old", "T"))
    await first.persist()
    // e.g. a fresh build: the core does not restore nodes
    const fresh = reopen(dir)
    fresh.setNode(node("new", "T"))
    await fresh.persist()
    expect(fresh.getNodes().map((x) => x.id)).toEqual(["new"])
    const next = reopen(dir)
    expect(await next.load()).toBe(true)
    expect(next.getNodeIdsByType("T")).toEqual(["new"])
    // (one data file: the previous one was removed)
    expect(fs.readdirSync(dir).filter((f) => f.startsWith("data-"))).toHaveLength(1)
  })

  it("does not restore the nodes of a run that did not persist", async () => {
    const dir = tmpDir()
    const ds = new SharedMemoryDataStore({ dir })
    await ds.load()
    for (let i = 0; i < 10; i++) ds.setNode(node(`n${i}`, "T"))
    await ds.persist()
    // the next run writes and is killed before it persists: the files are those of the last persist
    for (let i = 10; i < 2500; i++) ds.setNode(node(`n${i}`, "T"))
    ds.deleteNode(node("n0", "T"))
    await ds.ready()
    const next = reopen(dir)
    expect(await next.load()).toBe(true)
    expect(next.getNodeIdsByType("T")).toEqual(Array.from({ length: 10 }, (_, i) => `n${i}`))
  })

  it("persists incrementally: only appended bytes are written", async () => {
    const dir = tmpDir()
    const ds = new SharedMemoryDataStore({ dir })
    await ds.load()
    for (let i = 0; i < 1000; i++) ds.setNode(node(`n${i}`, "T", { i, body: "x".repeat(500) }))
    await ds.persist()
    const dataFile = () => fs.readdirSync(dir).find((f) => f.startsWith("data-"))!
    const file = dataFile()
    const size = fs.statSync(path.join(dir, file)).size
    // nothing changed: no write at all
    const mtime = fs.statSync(path.join(dir, "index")).mtimeMs
    await new Promise((r) => setTimeout(r, 20))
    await ds.persist()
    expect(fs.statSync(path.join(dir, "index")).mtimeMs).toBe(mtime)
    // one changed node: the same data file grows by about one record
    ds.setNode(node("n5", "T", { i: 5, body: "y".repeat(500) }))
    await ds.persist()
    expect(dataFile()).toBe(file)
    const grown = fs.statSync(path.join(dir, file)).size - size
    expect(grown).toBeGreaterThan(500)
    expect(grown).toBeLessThan(1000)
    const restored = reopen(dir)
    await restored.load()
    expect(restored.getNode("n5")!.body).toBe("y".repeat(500))
    expect(restored.getNode("n6")!.body).toBe("x".repeat(500))
    // … and continues from there after a restore
    restored.setNode(node("n7", "T", { i: 7, body: "z" }))
    await restored.persist()
    expect(dataFile()).toBe(file)
    const last = reopen(dir)
    await last.load()
    expect(last.getNode("n7")!.body).toBe("z")
    expect(last.getNodeIdsByType("T")).toHaveLength(1000)
  })

  it("ignores bytes a run appended without writing its index", async () => {
    const dir = tmpDir()
    const ds = new SharedMemoryDataStore({ dir })
    await ds.load()
    for (let i = 0; i < 100; i++) ds.setNode(node(`n${i}`, "T", { i }))
    await ds.persist()
    const file = path.join(
      dir,
      fs.readdirSync(dir).find((f) => f.startsWith("data-"))!,
    )
    // e.g. killed between appending data and renaming the new index
    fs.appendFileSync(file, Buffer.alloc(4096, 7))
    const next = reopen(dir)
    expect(await next.load()).toBe(true)
    next.setNode(node("n100", "T", { i: 100 }))
    await next.persist()
    const last = reopen(dir)
    await last.load()
    expect(last.getNode("n100")!.i).toBe(100)
    expect(last.getNode("n99")!.i).toBe(99)
    expect(last.countNodes()).toBe(101)
  })

  it("starts over when the index is missing, corrupt or of another version", async () => {
    const dir = tmpDir()
    const ds = new SharedMemoryDataStore({ dir })
    ds.setNode(node("a", "T"))
    await ds.persist()
    fs.writeFileSync(path.join(dir, "index"), "garbage")
    expect(await reopen(dir).load()).toBe(false)
    fs.rmSync(path.join(dir, "index"))
    expect(await reopen(dir).load()).toBe(false)
    // a data file shorter than the index says
    const other = new SharedMemoryDataStore({ dir })
    other.setNode(node("b", "T", { body: "x".repeat(1000) }))
    await other.persist()
    const file = path.join(
      dir,
      fs.readdirSync(dir).find((f) => f.startsWith("data-"))!,
    )
    fs.truncateSync(file, 10)
    const next = reopen(dir)
    expect(await next.load()).toBe(false)
    expect(next.countNodes()).toBe(0)
  })

  it("writes recreated nodes in the order of the type index", async () => {
    const dir = tmpDir()
    const ds = new SharedMemoryDataStore({ dir })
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
    const restored = reopen(dir)
    await restored.load()
    expect(restored.getNodeIdsByType("T")).toEqual(["c", "x", "b"])
    expect(restored.getNodeIdsByType("U")).toEqual(["z", "a"])
    expect(restored.getNodes().map((x) => x.id)).toEqual(["c", "x", "b", "z", "a"])
    expect(restored.getNode("a")).toMatchObject({ retyped: true })
  })

  it("stores nodes larger than a segment", async () => {
    const dir = tmpDir()
    const ds = new SharedMemoryDataStore({ dir, cacheSize: 1 })
    await ds.load()
    const big = "b".repeat(SEGMENT_BYTES + 1000)
    ds.setNode(node("small1", "T", { v: 1 }))
    ds.setNode(node("big", "T", { big }))
    ds.setNode(node("small2", "T", { v: 2 }))
    await ds.persist()
    expect(ds.getNode("big")!.big).toBe(big)
    const restored = reopen(dir, { cacheSize: 1 })
    await restored.load()
    expect(restored.getNode("big")!.big).toBe(big)
    expect(restored.getNode("small2")!.v).toBe(2)
    expect(restored.getNode("small1")!.v).toBe(1)
  })

  it("compacts superseded records and keeps the order", async () => {
    const dir = tmpDir()
    const ds = new SharedMemoryDataStore({ dir, cacheSize: 1 })
    await ds.load()
    const body = "x".repeat(10_000)
    for (let i = 0; i < 100; i++) ds.setNode(node(`n${i}`, "T", { i, body }))
    await ds.persist()
    // rewrite every node many times, each round written (buffered writes of the same node replace
    // each other): about 100 MB of superseded records, compacted while writing
    let compactions = 0
    const compact = (ds as any).compact.bind(ds)
    ;(ds as any).compact = () => (compactions++, compact())
    for (let r = 0; r < 100; r++) {
      for (let i = 0; i < 100; i++) ds.setNode(node(`n${i}`, "T", { i, r, body }))
      await ds.ready()
    }
    await ds.persist()
    expect(compactions).toBeGreaterThan(0)
    expect((ds as any).arena.bytes).toBeLessThan(64 * 1024 * 1024)
    expect((ds as any).garbage).toBeLessThan(64 * 1024 * 1024)
    expect(ds.getNodeIdsByType("T")).toEqual(Array.from({ length: 100 }, (_, i) => `n${i}`))
    expect(ds.getNode("n42")).toMatchObject({ i: 42, r: 99 })
    const restored = reopen(dir)
    await restored.load()
    expect(restored.getNode("n42")).toMatchObject({ i: 42, r: 99 })
    expect(restored.getNodeIdsByType("T")).toEqual(Array.from({ length: 100 }, (_, i) => `n${i}`))
  })

  it("keeps the shared record structures across persists and restores", async () => {
    const dir = tmpDir()
    const ds = new SharedMemoryDataStore({ dir, cacheSize: 1 })
    await ds.load()
    for (let i = 0; i < 50; i++) ds.setNode(node(`a${i}`, "A", { [`shape${i % 5}`]: { x: i } }))
    await ds.persist()
    // a later run adds new object shapes after restoring the structures of the first one
    const second = reopen(dir, { cacheSize: 1 })
    await second.load()
    for (let i = 0; i < 50; i++) second.setNode(node(`b${i}`, "B", { [`other${i % 7}`]: { y: i } }))
    await second.persist()
    const third = reopen(dir, { cacheSize: 1 })
    await third.load()
    for (let i = 0; i < 50; i++) {
      expect(third.getNode(`a${i}`)![`shape${i % 5}`]).toEqual({ x: i })
      expect(third.getNode(`b${i}`)![`other${i % 7}`]).toEqual({ y: i })
    }
  })

  it("is shared with worker threads without a copy (read-only)", async () => {
    const dir = tmpDir()
    const ds = sharedMemoryDataStore({ dir })({ cacheDir: root })
    await ds.load()
    for (let i = 0; i < 1000; i++) ds.setNode(node(`n${i}`, "T", { i }))
    await ds.persist()
    // written after the persist: not in the workers' snapshot
    ds.setNode(node("late", "T"))
    await ds.ready()
    const result = await inWorker(
      `
      let writeError = ""
      try { ds.setNode({ id: "x", parent: null, children: [], internal: { type: "T", contentDigest: "x" } }) }
      catch (e) { writeError = e.message }
      const shared = ds.arena.segments.every((s) => s instanceof SharedArrayBuffer)
      // (writes of the main thread into the shared segment)
      parentPort.postMessage({ loaded, count: ds.countNodes(), node: ds.getNode("n999"), late: ds.getNode("late") ?? null, writeError, shared, ids: ds.getNodeIdsByType("T").slice(0, 2), cacheSize: ds.cache.half * 2 })`,
      { dir },
    )
    expect(result).toMatchObject({
      loaded: true,
      count: 1000,
      node: { i: 999 },
      late: null,
      shared: true,
      ids: ["n0", "n1"],
      // (query workers read most nodes once per page: a smaller cache)
      cacheSize: 2000,
    })
    expect(result.writeError).toMatch(/read-only/)
    // the worker really uses the main thread's memory: a byte changed here is seen there
    const arena = (ds as any).arena
    const segment = new Uint8Array(arena.segments[0])
    const marker = segment.length - 1
    segment[marker] = 42
    const seen = await inWorker(
      `parentPort.postMessage({ byte: new Uint8Array(ds.arena.segments[0])[workerData.marker] })`,
      { dir, marker },
    )
    expect(seen.byte).toBe(42)
  })

  it("lets workers read the persisted files when the memory was not shared with them", async () => {
    const dir = tmpDir()
    const ds = new SharedMemoryDataStore({ dir })
    await ds.load()
    for (let i = 0; i < 100; i++) ds.setNode(node(`n${i}`, "T", { i }))
    await ds.persist()
    // e.g. a worker of another process / a worker started by a worker that did not persist
    setEnvironmentData(`little-gatsby-datastore-shared-memory:${dir}`, undefined as never)
    const result = await inWorker(
      `parentPort.postMessage({ loaded, count: ds.countNodes(), node: ds.getNode("n42") })`,
      { dir },
    )
    expect(result).toMatchObject({ loaded: true, count: 100, node: { i: 42 } })
  })
})
