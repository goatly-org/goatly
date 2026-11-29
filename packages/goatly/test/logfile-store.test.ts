import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Worker } from "node:worker_threads"
import { Packr } from "msgpackr"
import { afterAll, describe, expect, it, vi } from "vitest"
import { LogFileDataStore, logFileDataStore } from "../src/node/datastore/logfile"
import type { Node } from "../src/node/types"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-logfile-store-"))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
let n = 0
const tmpDir = () => path.join(root, `store-${++n}`)
const dataFiles = (dir: string) => fs.readdirSync(dir).filter((f) => f.startsWith("data-"))

/** the directory's listing, and each file's size, times and sha256 (and the directory's times) */
function snapshot(dir: string) {
  const stat = fs.statSync(dir)
  return {
    dir: [stat.mtimeMs, stat.ctimeMs],
    files: fs
      .readdirSync(dir)
      .sort()
      .map((name) => {
        const file = path.join(dir, name)
        const s = fs.statSync(file)
        const sha256 = createHash("sha256").update(fs.readFileSync(file)).digest("hex")
        return [name, s.size, s.mtimeMs, s.ctimeMs, sha256]
      }),
  }
}

function node(id: string, type: string, data: Record<string, unknown> = {}): Node {
  return { id, parent: null, children: [], internal: { type, contentDigest: id }, ...data }
}

/** a persisted store of these nodes */
async function persisted(...nodes: Node[]) {
  const dir = tmpDir()
  const ds = new LogFileDataStore({ dir })
  await ds.load()
  for (const n of nodes) ds.setNode(n)
  await ds.persist()
  ds.close()
  return dir
}

/** rewrites the main section of a store's index (MAGIC, version, then length-prefixed sections) */
function rewriteIndex(dir: string, change: (main: any) => unknown) {
  const file = path.join(dir, "index")
  const raw = fs.readFileSync(file)
  const codec = new Packr({ useRecords: false, moreTypes: true })
  // (the magic, 9 bytes, the version and the main section's length)
  const end = 17 + raw.readUInt32LE(13)
  const main = Buffer.from(codec.pack(change(codec.unpack(raw.subarray(17, end)))))
  const length = Buffer.alloc(4)
  length.writeUInt32LE(main.length)
  fs.writeFileSync(file, Buffer.concat([raw.subarray(0, 13), length, main, raw.subarray(end)]))
}

/** runs `code` in a worker thread with `ds` (a LogFileDataStore of the built package) */
async function inWorker(code: string, data: Record<string, unknown>) {
  // (the built package – run `pnpm build` first)
  const entry = path.resolve(import.meta.dirname, "../dist/node/datastore/logfile/index.js")
  const worker = new Worker(
    `
    const { parentPort, workerData } = require("node:worker_threads")
    import(workerData.entry).then(async ({ LogFileDataStore }) => {
      const ds = new LogFileDataStore({ dir: workerData.dir })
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

describe("LogFileDataStore (the default datastore)", () => {
  it("stores, updates and deletes nodes with a type index", async () => {
    const ds = new LogFileDataStore({ dir: tmpDir() })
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
    ds.close()
  })

  it("keeps the structured clone values of the nodes' codec, decoded Buffers are copies", async () => {
    const dir = tmpDir()
    const ds = new LogFileDataStore({ dir })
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
    const cyclic = node("cyclic", "T", { value, buf: Buffer.from("abc") })
    cyclic.self = cyclic
    ds.setNode(cyclic)
    ds.setNode(node("other", "T"))
    await ds.persist()
    ds.close()
    const restored = new LogFileDataStore({ dir, cacheSize: 1 })
    expect(await restored.load()).toBe(true)
    const read = restored.getNode("cyclic")!
    expect(read.value).toEqual(value)
    expect(read.self).toBe(read)
    // a plugin writing into a decoded Buffer does not change what the next read returns
    ;(read.buf as Buffer)[0] = 120
    restored.getNode("other") // evicts "cyclic"
    expect((restored.getNode("cyclic")!.buf as Buffer).toString()).toBe("abc")
    restored.close()
  })

  it("persists nodes and restores them in a new instance", async () => {
    const dir = tmpDir()
    const ds = new LogFileDataStore({ dir })
    expect(await ds.load()).toBe(false)
    for (let i = 0; i < 2500; i++)
      ds.setNode({
        ...node(`n${i}`, i % 2 ? "Odd" : "Even", { i }),
        parent: i > 0 ? `n${i - 1}` : null,
        internal: { type: i % 2 ? "Odd" : "Even", contentDigest: `d${i}`, counter: i },
      })
    await ds.persist()
    ds.close()
    const restored = new LogFileDataStore({ dir })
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
    // the type index, parents, digests and the counter are restored without reading nodes
    expect(restored.getNodeType("n7")).toBe("Odd")
    expect(restored.getNodeParent("n7")).toBe("n6")
    expect(restored.getNodeParent("n0")).toBe(null)
    expect(restored.getNodeParent("missing")).toBeUndefined()
    expect(restored.getNodeDigest("n7")).toBe("d7")
    expect(restored.getMaxNodeCounter()).toBe(2499)
    restored.deleteNode(node("n7", "Odd"))
    expect(restored.getNodeParent("n7")).toBeUndefined()
    expect(restored.getNodeDigest("n7")).toBeUndefined()
    restored.close()
  })

  it("keeps memory bounded: evicted nodes are read again, writes are not lost", async () => {
    const ds = new LogFileDataStore({ dir: tmpDir(), cacheSize: 100 })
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
    const ds = new LogFileDataStore({ dir: tmpDir() })
    await ds.load()
    const created = node("a", "T", { title: "A" })
    ds.setNode(created)
    await ds.ready()
    // e.g. a plugin mutating a node after createNode: the main thread sees what workers see
    created.title = "mutated"
    expect(ds.getNode("a")!.title).toBe("A")
    ds.close()
  })

  it("looks up nodes without filling the cache", async () => {
    const ds = new LogFileDataStore({ dir: tmpDir(), cacheSize: 100 })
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
    ds.close()
  })

  it("keeps each scan's position when scans interleave and nodes change", async () => {
    const ds = new LogFileDataStore({ dir: tmpDir(), cacheSize: 1 })
    await ds.load()
    for (let i = 0; i < 600; i++)
      ds.setNode(node(`n${i}`, "T", { i, pad: "x".repeat(i % 7 ? 50 : 3000) }))
    await ds.ready()
    // e.g. a query waiting for async resolvers in the middle of its scan while another query scans
    const first = ds.iterateNodesByType("T")[Symbol.iterator]()
    const seen: number[] = []
    for (let i = 0; i < 300; i++) seen.push((first.next().value as Node).i as number)
    expect([...ds.iterateNodesByType("T")]).toHaveLength(600)
    // an update in the middle of the scan is seen (also once written), a deleted node is skipped
    ds.setNode(node("n400", "T", { i: -400 }))
    ds.deleteNode(node("n401", "T"))
    await ds.ready()
    for (let r = first.next(); !r.done; r = first.next()) seen.push(r.value.i as number)
    expect(seen).toEqual(
      Array.from({ length: 600 }, (_, i) => (i === 400 ? -400 : i)).filter((i) => i !== 401),
    )
    ds.close()
  })

  it("reads records larger than the read-ahead and the scan window", async () => {
    const dir = tmpDir()
    const ds = new LogFileDataStore({ dir, cacheSize: 1 })
    await ds.load()
    const sizes = [10, 9000, 20, 300_000, 5, 2_000_000, 7]
    sizes.forEach((size, i) => ds.setNode(node(`n${i}`, "T", { body: String(i).repeat(size) })))
    await ds.persist()
    ds.close()
    const restored = new LogFileDataStore({ dir, cacheSize: 1 })
    await restored.load()
    sizes.forEach((size, i) =>
      expect((restored.getNode(`n${i}`)!.body as string).length).toBe(String(i).length * size),
    )
    expect([...restored.iterateNodes()].map((x) => (x.body as string).length)).toEqual(
      sizes.map((size, i) => String(i).length * size),
    )
    restored.close()
  })

  it("writes batches larger than the write buffer as single-node flushes would", async () => {
    // (the write buffer has 1 MB: records larger than it, a batch of several buffers, then one of
    // many small records after the buffer grew)
    const sizes = [700_000, 400_000, 5, 1_500_000, 2_500_000, 3_000_000, 10, 900_000, 300_000]
    for (let i = 0; i < 400; i++) sizes.push(10_000 + i)
    const write = async (dir: string, flushEach: boolean) => {
      const ds = new LogFileDataStore({ dir, cacheSize: 1 })
      await ds.load()
      for (const [i, size] of sizes.entries()) {
        ds.setNode(node(`n${i}`, "T", { body: String(i % 10).repeat(size), rev: 0 }))
        // (a changed working copy: encoded during the flush, its record starts a new piece)
        if (i === 1) ds.getNodeForUpdate("n1")!.rev = 1
        if (flushEach || i === 8) await ds.ready()
      }
      await ds.persist()
      // (read back at the offset the batch gave it)
      expect(ds.getNode("n5")!.body).toHaveLength(3_000_000)
      ds.close()
    }
    const batched = tmpDir()
    const single = tmpDir()
    await write(batched, false)
    await write(single, true)
    const bytes = (dir: string) => fs.readFileSync(path.join(dir, dataFiles(dir)[0]!))
    expect(bytes(batched).equals(bytes(single))).toBe(true)
    const restored = new LogFileDataStore({ dir: batched, cacheSize: 1 })
    await restored.load()
    sizes.forEach((size, i) =>
      expect(restored.getNode(`n${i}`)!.body).toBe(String(i % 10).repeat(size)),
    )
    expect(restored.getNode("n1")!.rev).toBe(1)
    expect([...restored.iterateNodes()]).toHaveLength(sizes.length)
    restored.close()
  })

  it.each([false, true])(
    "counts the pieces of a flush that failed as garbage (segmented: %s)",
    async (segmented) => {
      const dir = tmpDir()
      const ds = new LogFileDataStore({ dir, segmented, cacheSize: 1 })
      await ds.load()
      for (let i = 0; i < 4; i++) ds.setNode(node(`n${i}`, "T", { body: "x".repeat(600_000) }))
      // (can't be encoded: the flush fails after it appended the first pieces)
      ds.getNodeForUpdate("n3")!.bad = Symbol("bad")
      await expect(ds.persist()).rejects.toThrow(/could not serialize node "n3"/)
      const store = ds as any
      const live = segmented
        ? store.segments.reduce((sum: number, s: { live: number }) => sum + s.live, 0)
        : store.fileEnd - store.garbage
      expect([store.fileEnd > 0, live]).toEqual([true, 0])
      delete ds.getNodeForUpdate("n3")!.bad
      await ds.persist()
      ds.close()
      const restored = new LogFileDataStore({ dir, segmented, cacheSize: 1 })
      expect(await restored.load()).toBe(true)
      expect(
        [...restored.iterateNodes()].map((x) => [x.id, (x.body as string).length, "bad" in x]),
      ).toEqual([0, 1, 2, 3].map((i) => [`n${i}`, 600_000, false]))
      restored.close()
    },
  )

  it("starts empty when opened without load() and replaces the persisted nodes", async () => {
    const dir = tmpDir()
    const first = new LogFileDataStore({ dir })
    first.setNode(node("old", "T"))
    await first.persist()
    first.close()
    // e.g. a fresh build: the core does not restore nodes
    const fresh = new LogFileDataStore({ dir })
    fresh.setNode(node("new", "T"))
    await fresh.persist()
    expect(fresh.getNodes().map((x) => x.id)).toEqual(["new"])
    fresh.close()
    const next = new LogFileDataStore({ dir })
    expect(await next.load()).toBe(true)
    expect(next.getNodeIdsByType("T")).toEqual(["new"])
    // (one data file: the previous one was removed)
    expect(dataFiles(dir)).toHaveLength(1)
    next.close()
  })

  it("restores the last persisted nodes after a run that did not persist", async () => {
    const dir = tmpDir()
    const ds = new LogFileDataStore({ dir })
    await ds.load()
    for (let i = 0; i < 10; i++) ds.setNode(node(`n${i}`, "T", { i }))
    await ds.persist()
    // the next run writes (more than one flush) and is killed before it persists
    for (let i = 10; i < 2500; i++) ds.setNode(node(`n${i}`, "T", { i }))
    ds.setNode(node("n3", "T", { i: -3 }))
    ds.deleteNode(node("n0", "T"))
    await ds.ready()
    const file = path.join(dir, dataFiles(dir)[0]!)
    const grown = fs.statSync(file).size
    const next = new LogFileDataStore({ dir })
    expect(await next.load()).toBe(true)
    expect(next.getNodeIdsByType("T")).toEqual(Array.from({ length: 10 }, (_, i) => `n${i}`))
    expect(next.getNode("n3")!.i).toBe(3)
    // the bytes of the unfinished run are dropped, and the file continues from there
    expect(fs.statSync(file).size).toBeLessThan(grown)
    next.setNode(node("n10", "T", { i: 10 }))
    await next.persist()
    next.close()
    ds.close()
    const last = new LogFileDataStore({ dir })
    await last.load()
    expect(last.getNodeIdsByType("T")).toHaveLength(11)
    expect(last.getNode("n10")!.i).toBe(10)
    expect(last.getNode("n9")!.i).toBe(9)
    last.close()
  })

  it("appends small changes to the index log and replays them in the same order", async () => {
    const dir = tmpDir()
    const state = (ds: LogFileDataStore) => ({
      T: ds.getNodeIdsByType("T"),
      U: ds.getNodeIdsByType("U"),
      all: ds.getNodes().map((x) => [x.id, x.v]),
      parents: ["a", "b", "c", "n", "m"].map((id) => ds.getNodeParent(id)),
      digests: ["a", "b", "c", "n", "m"].map((id) => ds.getNodeDigest(id)),
      counter: ds.getMaxNodeCounter(),
    })
    const ds = new LogFileDataStore({ dir })
    await ds.load()
    for (const id of ["a", "b", "c", "d", "e"]) ds.setNode(node(id, "T", { v: 0 }))
    await ds.persist()
    const index = path.join(dir, "index")
    const snapshot = fs.statSync(index).mtimeMs
    // build 2: an update in place, a new node, a delete, a recreated node, a type change
    ds.setNode({ ...node("c", "T", { v: 2 }), parent: "a" })
    ds.setNode(node("n", "T", { v: 2 }))
    ds.deleteNode(node("d", "T"))
    ds.deleteNode(node("b", "T"))
    ds.setNode(node("b", "T", { v: 2 }))
    ds.setNode(node("a", "U", { v: 2 }), node("a", "T"))
    await ds.persist()
    // build 3: more of the same, including a node appended in build 2 and changed again
    ds.setNode({ ...node("n", "T", { v: 3 }), parent: "c" })
    ds.setNode({
      ...node("m", "U", { v: 3 }),
      internal: { type: "U", contentDigest: "m!", counter: 42 },
    })
    ds.deleteNode(node("e", "T"))
    ds.setNode(node("e", "T", { v: 3 }))
    await ds.persist()
    expect(fs.statSync(index).mtimeMs).toBe(snapshot)
    expect(fs.existsSync(path.join(dir, "index-log"))).toBe(true)
    const expected = state(ds)
    expect(expected.T).toEqual(["c", "n", "b", "e"])
    expect(expected.U).toEqual(["a", "m"])
    ds.close()
    const restored = new LogFileDataStore({ dir })
    expect(await restored.load()).toBe(true)
    expect(state(restored)).toEqual(expected)
    // query workers replay the log too
    const result = await inWorker(
      `parentPort.postMessage({ T: ds.getNodeIdsByType("T"), U: ds.getNodeIdsByType("U"), n: ds.getNode("n"), parent: ds.getNodeParent("n") })`,
      { dir },
    )
    expect(result).toMatchObject({ T: expected.T, U: expected.U, n: { v: 3 }, parent: "c" })
    restored.close()
  })

  it("knows the nodes' owners without reading them, also after a restore", async () => {
    const dir = tmpDir()
    const owned = (id: string, owner?: string) => {
      const n = node(id, "T")
      if (owner !== undefined) n.internal.owner = owner
      return n
    }
    const owners = (ds: LogFileDataStore) =>
      ["a", "b", "c", "d", "x"].map((id) => ds.getNodeOwner(id))
    const ds = new LogFileDataStore({ dir })
    await ds.load()
    ds.setNode(owned("a", "source-a"))
    ds.setNode(owned("b", "source-a"))
    ds.setNode(owned("c", "source-b"))
    ds.setNode(owned("d"))
    expect(owners(ds)).toEqual(["source-a", "source-a", "source-b", "", undefined])
    await ds.persist()
    ds.close()
    const restored = new LogFileDataStore({ dir })
    expect(await restored.load()).toBe(true)
    const decode = vi.spyOn(restored as any, "decode")
    expect(owners(restored)).toEqual(["source-a", "source-a", "source-b", "", undefined])
    expect(decode).not.toHaveBeenCalled()
    // changes in the index log: another owner, a delete
    restored.setNode(owned("c", "source-a"))
    restored.deleteNode(node("b", "T"))
    await restored.persist()
    restored.close()
    const again = new LogFileDataStore({ dir })
    await again.load()
    expect(owners(again)).toEqual(["source-a", undefined, "source-a", "", undefined])
    again.close()
    // (query workers read nodes: they don't keep owners)
    const result = await inWorker(
      `parentPort.postMessage({ owner: ds.getNodeOwner("a") ?? null })`,
      {
        dir,
      },
    )
    expect(result.owner).toBeNull()
  })

  it("learns the owners of an index written without them and writes them once", async () => {
    const dir = tmpDir()
    const ds = new LogFileDataStore({ dir })
    await ds.load()
    for (const id of ["a", "b"]) {
      const n = node(id, "T")
      n.internal.owner = "source"
      ds.setNode(n)
    }
    await ds.persist()
    ds.close()
    // the index as an earlier version wrote it: no owners in the writer section
    const file = path.join(dir, "index")
    const raw = fs.readFileSync(file)
    const codec = new Packr({ useRecords: false, moreTypes: true })
    const head = "GOATLYLOG".length + 4
    const mainLength = raw.readUInt32LE(head)
    const writerAt = head + 4 + mainLength
    const writer = codec.unpack(raw.subarray(writerAt + 4)) as any
    expect(writer.ownerNames).toEqual(["source"])
    delete writer.owners
    delete writer.ownerNames
    const writerBytes = Buffer.from(codec.pack(writer))
    const length = Buffer.alloc(4)
    length.writeUInt32LE(writerBytes.length)
    fs.writeFileSync(file, Buffer.concat([raw.subarray(0, writerAt), length, writerBytes]))

    const old = new LogFileDataStore({ dir })
    expect(await old.load()).toBe(true)
    expect(old.getNodeOwner("a")).toBeUndefined()
    expect(old.getNode("a")?.id).toBe("a")
    expect(old.getNodeOwner("a")).toBe("source")
    const mtime = fs.statSync(file).mtimeMs
    await new Promise((r) => setTimeout(r, 20))
    // (nothing changed: a snapshot all the same, with the owners known now)
    await old.persist()
    expect(fs.statSync(file).mtimeMs).not.toBe(mtime)
    old.close()
    const upgraded = new LogFileDataStore({ dir })
    await upgraded.load()
    expect(upgraded.getNodeOwner("a")).toBe("source")
    expect(upgraded.getNodeOwner("b")).toBeUndefined()
    const after = fs.statSync(file).mtimeMs
    await new Promise((r) => setTimeout(r, 20))
    await upgraded.persist()
    expect(fs.statSync(file).mtimeMs).toBe(after)
    upgraded.close()
  })

  it("writes a new index snapshot when the index log gets long", async () => {
    const dir = tmpDir()
    const ds = new LogFileDataStore({ dir })
    await ds.load()
    for (let i = 0; i < 1000; i++) ds.setNode(node(`n${i}`, "T", { i, r: 0 }))
    await ds.persist()
    const logFile = path.join(dir, "index-log")
    for (let r = 1; r <= 3; r++) {
      for (let k = 0; k < 4000; k++) ds.setNode(node(`x${k}`, "T", { i: k, r }))
      await ds.persist()
      // 4,000 and 8,000 entries are logged, the third persist would make 12,000: a new snapshot
      expect(fs.existsSync(logFile)).toBe(r < 3)
    }
    ds.close()
    const restored = new LogFileDataStore({ dir })
    await restored.load()
    expect(restored.countNodes("T")).toBe(5000)
    expect(restored.getNode("x3999")).toMatchObject({ r: 3 })
    restored.close()
  })

  it("ignores an index log frame that was not completely written", async () => {
    const dir = tmpDir()
    const ds = new LogFileDataStore({ dir })
    await ds.load()
    for (let i = 0; i < 10; i++) ds.setNode(node(`n${i}`, "T", { i }))
    await ds.persist()
    ds.setNode(node("n1", "T", { i: -1 }))
    await ds.persist()
    const logFile = path.join(dir, "index-log")
    const complete = fs.statSync(logFile).size
    // the next run is killed in the middle of appending its frame
    ds.setNode(node("n2", "T", { i: -2 }))
    await ds.persist()
    fs.truncateSync(logFile, complete + 7)
    ds.close()
    const next = new LogFileDataStore({ dir })
    expect(await next.load()).toBe(true)
    expect(next.getNode("n1")!.i).toBe(-1)
    expect(next.getNode("n2")!.i).toBe(2)
    // … and continues from that state
    next.setNode(node("n3", "T", { i: -3 }))
    await next.persist()
    next.close()
    const last = new LogFileDataStore({ dir })
    await last.load()
    expect([1, 2, 3].map((i) => last.getNode(`n${i}`)!.i)).toEqual([-1, 2, -3])
    last.close()
  })

  it("never appends to the index log of another snapshot", async () => {
    const dir = tmpDir()
    const ds = new LogFileDataStore({ dir })
    await ds.load()
    for (let i = 0; i < 10; i++) ds.setNode(node(`n${i}`, "T", { i }))
    await ds.persist()
    ds.setNode(node("n1", "T", { i: -1 }))
    await ds.persist()
    const logFile = path.join(dir, "index-log")
    const stale = fs.readFileSync(logFile)
    ds.close()
    // a fresh run (not restored) writes a new snapshot; its old log could not be removed
    const fresh = new LogFileDataStore({ dir })
    for (let i = 0; i < 10; i++) fresh.setNode(node(`n${i}`, "T", { i: i * 10 }))
    await fresh.persist()
    fs.writeFileSync(logFile, stale)
    fresh.setNode(node("n5", "T", { i: -5 }))
    await fresh.persist()
    fresh.close()
    const restored = new LogFileDataStore({ dir })
    await restored.load()
    expect(restored.getNode("n5")!.i).toBe(-5)
    expect(restored.getNode("n1")!.i).toBe(10)
    restored.close()
  })

  it("persists only the index when nothing was written", async () => {
    const dir = tmpDir()
    const ds = new LogFileDataStore({ dir })
    await ds.load()
    for (let i = 0; i < 100; i++) ds.setNode(node(`n${i}`, "T", { i }))
    await ds.persist()
    const index = path.join(dir, "index")
    const mtime = fs.statSync(index).mtimeMs
    await new Promise((r) => setTimeout(r, 20))
    await ds.persist()
    expect(fs.statSync(index).mtimeMs).toBe(mtime)
    ds.close()
  })

  it("starts over when the index is missing, corrupt, or the data file is short", async () => {
    const dir = tmpDir()
    const ds = new LogFileDataStore({ dir })
    ds.setNode(node("a", "T", { body: "x".repeat(1000) }))
    await ds.persist()
    ds.close()
    const file = path.join(dir, dataFiles(dir)[0]!)
    const index = fs.readFileSync(path.join(dir, "index"))
    fs.writeFileSync(path.join(dir, "index"), "garbage")
    expect(await new LogFileDataStore({ dir }).load()).toBe(false)
    fs.rmSync(path.join(dir, "index"))
    expect(await new LogFileDataStore({ dir }).load()).toBe(false)
    fs.writeFileSync(path.join(dir, "index"), index)
    fs.truncateSync(file, 10)
    const next = new LogFileDataStore({ dir })
    expect(await next.load()).toBe(false)
    expect(next.countNodes()).toBe(0)
  })

  it("writes recreated nodes in the order of the type index", async () => {
    const dir = tmpDir()
    const ds = new LogFileDataStore({ dir })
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
    ds.close()
    const restored = new LogFileDataStore({ dir })
    await restored.load()
    expect(restored.getNodeIdsByType("T")).toEqual(["c", "x", "b"])
    expect(restored.getNodeIdsByType("U")).toEqual(["z", "a"])
    expect(restored.getNodes().map((x) => x.id)).toEqual(["c", "x", "b", "z", "a"])
    expect(restored.getNode("a")).toMatchObject({ retyped: true })
    restored.close()
  })

  it("compacts superseded records into a new file and keeps the order", async () => {
    const dir = tmpDir()
    const ds = new LogFileDataStore({ dir, cacheSize: 1 })
    await ds.load()
    const body = "x".repeat(10_000)
    for (let i = 0; i < 100; i++) ds.setNode(node(`n${i}`, "T", { i, body }))
    await ds.persist()
    const before = dataFiles(dir)
    // rewrite every node many times, each round written (buffered writes of the same node replace
    // each other): about 100 MB of superseded records
    for (let r = 0; r < 100; r++) {
      for (let i = 0; i < 100; i++) ds.setNode(node(`n${i}`, "T", { i, r, body }))
      await ds.ready()
    }
    expect((ds as any).garbage).toBeGreaterThan(64 * 1024 * 1024)
    await ds.persist()
    expect((ds as any).garbage).toBe(0)
    const after = dataFiles(dir)
    expect(after).toHaveLength(1)
    expect(after).not.toEqual(before)
    expect(fs.statSync(path.join(dir, after[0]!)).size).toBeLessThan(2 * 1024 * 1024)
    expect(ds.getNodeIdsByType("T")).toEqual(Array.from({ length: 100 }, (_, i) => `n${i}`))
    expect(ds.getNode("n42")).toMatchObject({ i: 42, r: 99 })
    expect([...ds.iterateNodes()].map((x) => x.i)).toEqual(Array.from({ length: 100 }, (_, i) => i))
    // writes continue in the new file
    ds.setNode(node("n100", "T", { i: 100 }))
    await ds.persist()
    ds.close()
    const restored = new LogFileDataStore({ dir })
    await restored.load()
    expect(restored.getNode("n42")).toMatchObject({ i: 42, r: 99 })
    expect(restored.getNode("n100")).toMatchObject({ i: 100 })
    expect(restored.getNodeIdsByType("T")).toHaveLength(101)
    restored.close()
  })

  it("keeps the shared record structures across persists and restores", async () => {
    const dir = tmpDir()
    const ds = new LogFileDataStore({ dir, cacheSize: 1 })
    await ds.load()
    for (let i = 0; i < 50; i++) ds.setNode(node(`a${i}`, "A", { [`shape${i % 5}`]: { x: i } }))
    await ds.persist()
    ds.close()
    // a later run adds new object shapes after restoring the structures of the first one
    const second = new LogFileDataStore({ dir, cacheSize: 1 })
    await second.load()
    for (let i = 0; i < 50; i++) second.setNode(node(`b${i}`, "B", { [`other${i % 7}`]: { y: i } }))
    await second.persist()
    second.close()
    const third = new LogFileDataStore({ dir, cacheSize: 1 })
    await third.load()
    for (let i = 0; i < 50; i++) {
      expect(third.getNode(`a${i}`)![`shape${i % 5}`]).toEqual({ x: i })
      expect(third.getNode(`b${i}`)![`other${i % 7}`]).toEqual({ y: i })
    }
    third.close()
  })

  it("writes a snapshot after an index write that failed, with the writes made meanwhile", async () => {
    const dir = tmpDir()
    const ds = new LogFileDataStore({ dir })
    await ds.load()
    for (let i = 0; i < 10; i++) ds.setNode(node(`n${i}`, "T", { v: 0 }))
    await ds.persist()
    ds.setNode(node("a", "T", { v: 1 }))
    // (the index log's first frame: a new file)
    const write = vi.spyOn(fs.promises, "writeFile").mockRejectedValueOnce(new Error("disk full"))
    const writing = ds.persist()
    ds.setNode(node("late", "T", { v: 1 }))
    await expect(writing).rejects.toThrow("disk full")
    write.mockRestore()
    ds.deleteNode(ds.getNode("n3")!)
    await ds.persist()
    ds.close()
    const next = new LogFileDataStore({ dir })
    expect(await next.load()).toBe(true)
    expect([next.getNode("a")?.v, next.getNode("late")?.v, next.getNode("n3")]).toEqual([
      1,
      1,
      undefined,
    ])
    expect(next.countNodes()).toBe(11)
    next.close()
  })

  it("is read by worker threads (read-only, the persisted state)", async () => {
    const dir = tmpDir()
    const ds = logFileDataStore({ dir })({ cacheDir: root })
    await ds.load()
    for (let i = 0; i < 1000; i++)
      ds.setNode({ ...node(`n${i}`, "T", { i }), parent: i ? `n${i - 1}` : null })
    await ds.persist()
    // written after the persist: not in the workers' snapshot
    ds.setNode(node("late", "T"))
    await ds.ready()
    const result = await inWorker(
      `
      let writeError = ""
      try { ds.setNode({ id: "x", parent: null, children: [], internal: { type: "T", contentDigest: "x" } }) }
      catch (e) { writeError = e.message }
      parentPort.postMessage({
        loaded, count: ds.countNodes(), node: ds.getNode("n999"), late: ds.getNode("late") ?? null,
        writeError, ids: ds.getNodeIdsByType("T").slice(0, 2), parent: ds.getNodeParent("n999"),
        digest: ds.getNodeDigest("n999"), scanned: [...ds.iterateNodesByType("T")].length,
        cacheSize: ds.cache.half * 2, digests: ds.digests.size, readonly: ds.inspect().readonly,
      })`,
      { dir },
    )
    expect(result).toMatchObject({
      loaded: true,
      count: 1000,
      node: { i: 999 },
      late: null,
      ids: ["n0", "n1"],
      // (read from the record: workers keep no parent or digest index)
      parent: "n998",
      digest: "n999",
      scanned: 1000,
      // (query workers read most nodes once per page: a smaller cache)
      cacheSize: 2000,
      // (the index digests are not loaded: read from the record header)
      digests: 0,
      readonly: true,
    })
    expect(result.writeError).toMatch(/read-only/)
    ds.close()
  })

  it("opens read-only on the main thread without changing a byte", async () => {
    const dir = tmpDir()
    const ds = new LogFileDataStore({ dir })
    await ds.load()
    for (let i = 0; i < 3000; i++)
      ds.setNode({ ...node(`n${i}`, "T", { i }), parent: i ? `n${i - 1}` : null })
    await ds.persist()
    // a log frame with a new type and new record structures
    ds.setNode(node("logged", "U", { title: "x", tags: ["a"], nested: { deep: true } }))
    await ds.persist()
    // a run that wrote and did not persist
    for (let i = 0; i < 50; i++) ds.setNode(node(`u${i}`, "T", { i }))
    await ds.ready()
    ds.close()
    // a torn index-log frame, and files of runs that did not finish
    fs.appendFileSync(path.join(dir, "index-log"), Buffer.from("torn!!!"))
    fs.writeFileSync(path.join(dir, "data-old-deadbeef"), "old")
    fs.writeFileSync(path.join(dir, "index.123.tmp"), "tmp")
    const before = snapshot(dir)
    await new Promise((r) => setTimeout(r, 20))

    const writes = [
      ...(
        [
          "writeSync",
          "writeFileSync",
          "appendFileSync",
          "truncateSync",
          "ftruncateSync",
          "mkdirSync",
          "rmSync",
          "renameSync",
          "unlinkSync",
        ] as const
      ).map((name) => [name, vi.spyOn(fs, name)] as const),
      ...(["writeFile", "appendFile", "rename", "rm"] as const).map(
        (name) => [`promises.${name}`, vi.spyOn(fs.promises, name)] as const,
      ),
    ]
    const opens = vi.spyOn(fs, "openSync")
    let loaded = false
    let ro!: LogFileDataStore
    let writeError = ""
    const read: Array<[string, string | undefined, string | undefined, number | null]> = []
    // (taken before mockRestore(), which clears them)
    let written: string[] = []
    let openFlags: unknown[] = []
    try {
      ro = new LogFileDataStore({ dir, readonly: true })
      loaded = await ro.load()
      const view = ro.inspect()
      for (const id of view.ids())
        read.push([
          id,
          view.value(id)?.internal.contentDigest,
          ro.getNodeDigest(id),
          view.record(id)!.typeIndex,
        ])
      expect([...ro.iterateNodes()]).toHaveLength(3001)
      try {
        ro.setNode(node("x", "T"))
      } catch (e) {
        writeError = (e as Error).message
      }
      await ro.persist()
      await ro.ready()
    } finally {
      written = writes.filter(([, spy]) => spy.mock.calls.length).map(([name]) => name)
      openFlags = opens.mock.calls.map(([, flags]) => flags)
      for (const [, spy] of writes) spy.mockRestore()
      opens.mockRestore()
    }
    expect(written).toEqual([])
    expect(openFlags.length).toBeGreaterThan(0)
    expect(openFlags.every((flags) => flags === "r")).toBe(true)
    expect(writeError).toMatch(/read-only/)
    expect(loaded).toBe(true)
    const view = ro.inspect()
    expect(view.readonly).toBe(true)
    // the persisted state: the logged node, not the unpersisted ones
    expect(read).toHaveLength(3001)
    expect(ro.getNode("logged")).toMatchObject({ title: "x", nested: { deep: true } })
    expect(ro.getNode("u0")).toBeUndefined()
    expect(ro.getNodeParent("n2999")).toBe("n2998")
    // digests and record types agree with the values and the index
    for (const [id, contentDigest, digest, typeIndex] of read) {
      expect(digest).toBe(contentDigest)
      expect(view.types[typeIndex!]).toBe(id === "logged" ? "U" : "T")
    }
    const dataFile = path.join(dir, `data-${view.dataId}`)
    expect(view.fileEnd).toBeLessThan(fs.statSync(dataFile).size)
    ro.close()
    expect(snapshot(dir)).toEqual(before)

    // negative control: a writer's load() on a copy changes it (the snapshot sees it)
    const copy = tmpDir()
    fs.cpSync(dir, copy, { recursive: true })
    const copied = snapshot(copy)
    const writer = new LogFileDataStore({ dir: copy })
    expect(await writer.load()).toBe(true)
    writer.close()
    expect(snapshot(copy)).not.toEqual(copied)
  })

  it("keeps the index digests in read-only main-thread stores", async () => {
    const dir = tmpDir()
    const ds = new LogFileDataStore({ dir })
    await ds.load()
    ds.setNode(node("a", "T", { v: 1 }))
    ds.setNode({
      id: "plain",
      parent: null,
      children: [],
      internal: { type: "T" },
    } as unknown as Node)
    await ds.persist()
    // the new digest is only in the index log
    ds.setNode({ ...node("a", "T", { v: 2 }), internal: { type: "T", contentDigest: "a2" } })
    await ds.persist()
    ds.close()
    const ro = new LogFileDataStore({ dir, readonly: true })
    expect(await ro.load()).toBe(true)
    expect((ro as any).digests.get("a")).toBe("a2")
    expect(ro.getNodeDigest("a")).toBe("a2")
    expect(ro.getNodeDigest("plain")).toBeUndefined()
    expect(ro.getNodeDigest("missing")).toBeUndefined()
    ro.close()
  })

  it("does not create a missing directory when read-only", async () => {
    const dir = tmpDir()
    const ro = new LogFileDataStore({ dir, readonly: true })
    expect(await ro.load()).toBe(false)
    expect(() => ro.setNode(node("a", "T"))).toThrow(/read-only/)
    await ro.persist()
    await ro.ready()
    ro.close()
    expect(fs.existsSync(dir)).toBe(false)
    expect(ro.inspect()).toMatchObject({ readonly: true, dataId: null, fileEnd: 0 })
  })

  it("ignores an index of another format version when read-only", async () => {
    const dir = tmpDir()
    const ds = new LogFileDataStore({ dir })
    await ds.load()
    for (let i = 0; i < 10; i++) ds.setNode(node(`n${i}`, "T", { i }))
    await ds.persist()
    ds.close()
    const index = path.join(dir, "index")
    const raw = fs.readFileSync(index)
    // (after the magic "GOATLYLOG")
    raw.writeUInt32LE(2, "GOATLYLOG".length)
    fs.writeFileSync(index, raw)
    const before = snapshot(dir)
    const ro = new LogFileDataStore({ dir, readonly: true })
    expect(await ro.load()).toBe(false)
    expect(ro.inspect()).toMatchObject({ formatVersion: 3, dataId: null })
    expect(ro.countNodes()).toBe(0)
    ro.close()
    expect(snapshot(dir)).toEqual(before)
  })

  it("defaults to the main thread's cache size when read-only", () => {
    const ro = new LogFileDataStore({ dir: tmpDir(), readonly: true })
    expect((ro as any).cache.half * 2).toBe(10_000)
    ro.close()
  })

  it("ends the index log at a frame that does not decode to a frame", async () => {
    const dir = await persisted(node("a", "T"))
    const ds = new LogFileDataStore({ dir })
    await ds.load()
    ds.setNode(node("b", "T"))
    await ds.persist()
    ds.close()
    const log = path.join(dir, "index-log")
    const end = fs.statSync(log).size
    const frame = new Packr({ useRecords: false }).pack({ length: 1 })
    const length = Buffer.alloc(4)
    length.writeUInt32LE(frame.length)
    fs.appendFileSync(log, Buffer.concat([length, frame]))
    const ro = new LogFileDataStore({ dir, readonly: true })
    expect(await ro.load()).toBe(true)
    expect(ro.getNodeIdsByType("T")).toEqual(["a", "b"])
    ro.close()
    // (a writer cuts the log after the last frame, as after a torn frame)
    const writer = new LogFileDataStore({ dir })
    await writer.load()
    writer.close()
    expect(fs.statSync(log).size).toBe(end)
  })

  it("restores nothing from an index section of the wrong shape", async () => {
    const dir = await persisted(node("a", "T"))
    rewriteIndex(dir, ({ ids: _, ...main }) => main)
    const ro = new LogFileDataStore({ dir, readonly: true })
    expect(await ro.load()).toBe(false)
    expect(ro.countNodes()).toBe(0)
    ro.close()
  })

  it("throws on an index address past the persisted length (scans too)", async () => {
    const dir = await persisted(node("a", "T"), node("b", "T"), node("c", "T"))
    // (b at the persisted length, c's header across it)
    rewriteIndex(dir, (main) => {
      for (const [id, offset] of [
        ["b", main.length],
        ["c", main.length - 3],
      ]) {
        const i = main.ids.indexOf(id)
        main.addresses[i] = offset * 65536 + (main.addresses[i] % 65536)
      }
      return main
    })
    const ro = new LogFileDataStore({ dir, readonly: true })
    expect(await ro.load()).toBe(true)
    expect(() => [...ro.iterateNodes()]).toThrow(/past the persisted length/)
    expect(() => ro.getNode("b")).toThrow(/past the persisted length/)
    expect(() => ro.getNode("c")).toThrow(/past the persisted length/)
    ro.close()
  })
})
