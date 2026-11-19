import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { Worker } from "node:worker_threads"
import { afterAll, describe, expect, it } from "vitest"
import { createMemoryNodeCodec } from "../src/node/datastore/codec"
import { LogFileDataStore } from "../src/node/datastore/logfile"
import { MemoryDataStore } from "../src/node/datastore/memory"
import { getNode, setDataStore } from "../src/node/datastore"
import { actionsFor, freshState } from "./helpers"
import type { Node } from "../src/node/types"
import { SqliteDataStore } from "../../little-gatsby-datastore-sqlite/src/index"
import { LmdbDataStore } from "../../little-gatsby-datastore-lmdb/src/index"
// (plain JS: the query worker below builds the same nodes)
import { shapeNodes, valueNode as valueNodeJs } from "./fixtures/datastore-values/nodes.mjs"

const valueNode = (id: string) => valueNodeJs(id) as Node
const SHAPES = 80

/**
 * Every datastore has to give a node the same values: those of the nodes' codec (msgpackr with
 * structured clone, see src/node/datastore/codec.ts), taken when the node is set. Switching stores
 * must not change what plugins and queries see.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-values-"))
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

/** what every store has to return: the codec's values of the node when it was set */
function expected(node: Node) {
  const codec = createMemoryNodeCodec()
  return codec.unpack(codec.pack(node)) as Node
}

type StoreName = "memory" | "logfile" | "sqlite" | "lmdb"
/** the stores' common methods, and the optional ones the test uses */
type Store = (MemoryDataStore | LogFileDataStore | SqliteDataStore | LmdbDataStore) & {
  getNodesByIds?(ids: readonly string[]): Array<Node | undefined>
  close?(): void | Promise<void>
}

/** the cacheDir, directory or file of a store */
function location(store: StoreName, name: string) {
  const base = path.join(dir, `${store}-${name}`)
  return store === "sqlite" ? `${base}.sqlite` : store === "lmdb" ? `${base}.mdb` : base
}

function create(store: StoreName, name: string): Store {
  const at = location(store, name)
  if (store === "memory") return new MemoryDataStore({ cacheDir: at })
  if (store === "logfile") return new LogFileDataStore({ dir: at })
  if (store === "sqlite") return new SqliteDataStore({ file: at })
  return new LmdbDataStore({ file: at })
}

/** reads the nodes in a worker thread (with the built packages), like a query worker */
function readInWorker(store: StoreName, name: string, shapes = SHAPES, withValueNode = true) {
  return new Promise<{ loaded: boolean; mismatches: string[] }>((resolve, reject) => {
    const worker = new Worker(new URL("./fixtures/datastore-values/worker.mjs", import.meta.url), {
      workerData: {
        store,
        location: location(store, name),
        packages: path.resolve(import.meta.dirname, "../.."),
        shapes,
        withValueNode,
      },
    })
    worker.once("message", resolve)
    worker.once("error", reject)
  })
}

const plain = (id: string, type: string, data: Record<string, unknown> = {}) =>
  ({
    id,
    parent: null,
    children: [],
    internal: { type, contentDigest: `${id}-${type}` },
    ...data,
  }) as Node

describe("the codec's values", () => {
  it("are what the stores have to keep", () => {
    const value = expected(valueNode("n")) as Record<string, any>
    // an object with toJSON() is stored as what toJSON() returns
    expect(value.price).toBe("5 EUR")
    expect(value.nested.money).toBe("1 USD")
    expect(value.url).toBe("https://example.com/a?b=c")
    expect(value.plainToJSON.x).toBe(1)
    expect("toJSON" in value.plainToJSON && value.plainToJSON.toJSON).toBe(undefined)
    // class instances lose their prototype, functions are dropped
    expect(Object.getPrototypeOf(value.point)).toBe(Object.prototype)
    expect(value.point).toEqual({ x: 1, y: 2 })
    expect("fn" in value && value.fn).toBe(undefined)
    // -0 and holes
    expect(Object.is(value.numbers[1], 0)).toBe(true)
    expect(1 in value.holes && value.holes[1]).toBe(undefined)
    // structured clone types, cycles and shared references
    expect(value.date).toBeInstanceOf(Date)
    expect(value.map).toBeInstanceOf(Map)
    expect(value.set).toBeInstanceOf(Set)
    expect(value.regexp).toEqual(/x+y/gi)
    expect(value.error).toBeInstanceOf(Error)
    expect(value.big).toBe(12345678901234n)
    expect(Buffer.isBuffer(value.buffer)).toBe(true)
    expect(value.floats).toBeInstanceOf(Float64Array)
    expect(value.self).toBe(value)
    expect(value.twice[0]).toBe(value.twice[1])
  })
})

describe.each<StoreName>(["memory", "logfile", "sqlite", "lmdb"])("%s store", (store) => {
  it("keeps the codec's values, taken when the node is set", async () => {
    const ds = create(store, "values")
    await ds.load()
    const node = valueNode("n1") as Record<string, any>
    const want = expected(node as Node)
    ds.setNode(node as Node)
    // changing the object after setNode() does not change the stored node
    node.text = "changed"
    node.nested.point.x = 99
    node.added = true
    // object shapes of their own: more than 64 record structures
    const shapes = shapeNodes(SHAPES) as Node[]
    const wantShapes = shapes.map(expected)
    for (const shape of shapes) ds.setNode(shape)
    const pending = ds.getNode("n1")
    expect(isDeepStrictEqual(pending, want)).toBe(true)
    if (ds.getNodesByIds) expect(ds.getNodesByIds(["n1"])[0]).toBe(pending)
    await ds.persist()
    expect(isDeepStrictEqual(ds.getNode("n1"), want)).toBe(true)
    expect(isDeepStrictEqual([...ds.iterateNodesByType("Values")][0], want)).toBe(true)
    await ds.close?.()
    // the next build (or a query worker) reads the stored node
    const next = create(store, "values")
    expect(await next.load()).toBe(true)
    expect(isDeepStrictEqual(next.getNode("n1"), want)).toBe(true)
    expect(shapes.filter((s, i) => !isDeepStrictEqual(next.getNode(s.id), wantShapes[i]))).toEqual(
      [],
    )
    // (a node set after the reload: new record structures after the restored ones)
    const later = { ...plain("later", "Shapes"), extra: { fresh: [1, { deep: true }] } } as Node
    next.setNode(later)
    await next.persist()
    expect(isDeepStrictEqual(next.getNode("later"), expected(later))).toBe(true)
    await next.close?.()
    expect(await readInWorker(store, "values")).toEqual({ loaded: true, mismatches: [] })
  })

  it("a scan sees the writes made while it waits", async () => {
    const ds = create(store, "scan")
    await ds.load()
    for (const id of ["a", "b", "c"]) ds.setNode(plain(id, "T", { v: 1 }))
    await ds.persist()
    const scan = ds.iterateNodesByType("T")[Symbol.iterator]()
    const seen = [`${scan.next().value?.id}`]
    ds.setNode(plain("b", "T", { v: 2 }), ds.getNode("b"))
    ds.deleteNode(ds.getNode("c")!)
    ds.setNode(plain("d", "T", { v: 1 }))
    for (let step = scan.next(); !step.done; step = scan.next())
      seen.push(`${step.value.id}:${step.value.v}`)
    expect(seen).toEqual(["a", "b:2", "d:1"])
    await ds.close?.()
  })

  it("a re-created node keeps its new place when it is set again", async () => {
    const ds = create(store, "recreate")
    await ds.load()
    for (const id of ["a", "x"]) ds.setNode(plain(id, "T", { v: 1 }))
    await ds.persist()
    ds.deleteNode(ds.getNode("x")!)
    ds.setNode(plain("x", "T", { v: 2 }))
    ds.setNode(plain("y", "T", { v: 1 }))
    // (the same type, before the batch is written)
    ds.setNode(plain("x", "T", { v: 3 }), ds.getNode("x"))
    const order = (s: Store) => ({
      ids: s.getNodeIdsByType?.("T") ?? s.getNodesByType("T").map((n) => n.id),
      nodes: s.getNodesByType("T").map((n) => `${n.id}:${n.v}`),
    })
    expect(order(ds)).toEqual({ ids: ["a", "x", "y"], nodes: ["a:1", "x:3", "y:1"] })
    await ds.persist()
    await ds.close?.()
    const next = create(store, "recreate")
    await next.load()
    expect(order(next)).toEqual({ ids: ["a", "x", "y"], nodes: ["a:1", "x:3", "y:1"] })
    await next.close?.()
  })

  // setNode() deletes the node it replaces (another id, or the same id with another type) and stores
  // the new one when the batch is full. "new shapes": the replacing nodes add record structures;
  // "known shapes": an earlier write of the batch added one (the sqlite store writes the structures
  // with the batch, encoded by another codec into msgpackr's shared output buffer)
  it.each(["new shapes", "known shapes"])(
    "keeps a node whose write fills the batch while it replaces another one (%s)",
    async (shapes) => {
      const ds = create(store, `full-batch-${shapes.split(" ")[0]}`)
      await ds.load()
      for (const id of ["old", "retyped"]) ds.setNode(plain(id, "T", { v: 0 }))
      await ds.persist()
      const known = shapes === "known shapes"
      const filler = (from: number, count: number) => {
        for (let i = from; i < from + count; i++)
          ds.setNode(
            plain(`f${i}`, "T", i === from && known ? { v: i, [`new${i}`]: true } : { v: i }),
          )
      }
      // 999 pending writes: deleting "old" is the 1000th
      filler(0, 999)
      const replacing = known
        ? plain("new", "T", { v: 12345 })
        : plain("new", "T", { text: "replacing", list: [1, 2, 3] })
      ds.setNode(replacing, ds.getNode("old"))
      // (+ 998 = 999 pending writes again: deleting "retyped" is the 1000th)
      filler(999, 998)
      const retyped = known
        ? plain("retyped", "U", { v: 54321 })
        : plain("retyped", "U", { text: "retyped", nested: { deep: true } })
      ds.setNode(retyped, ds.getNode("retyped"))
      // (later writes reuse the batch's buffer)
      filler(1997, 1500)
      const check = (s: Store) =>
        [replacing, retyped]
          .filter((n) => {
            try {
              return !isDeepStrictEqual(s.getNode(n.id), expected(n))
            } catch {
              return true
            }
          })
          .map((n) => n.id)
      expect(check(ds)).toEqual([])
      await ds.persist()
      expect(check(ds)).toEqual([])
      await ds.close?.()
      const next = create(store, `full-batch-${shapes.split(" ")[0]}`)
      expect(await next.load()).toBe(true)
      expect(check(next)).toEqual([])
      expect(next.getNode("old")).toBeUndefined()
      expect(next.countNodes()).toBe(3499)
      await next.close?.()
    },
  )

  // (the logfile store writes its index snapshot or log asynchronously: nodes set meanwhile, e.g. by
  // a file watcher in develop, are written by the next persist())
  it.each(["first", "second"])("keeps nodes set while the %s persist() writes", async (which) => {
    const ds = create(store, `persist-race-${which}`)
    await ds.load()
    for (let i = 0; i < 10; i++) ds.setNode(plain(`n${i}`, "T", { v: 0 }))
    if (which === "second") await ds.persist()
    ds.setNode(plain("a", "T", { v: 1 }))
    const writing = ds.persist()
    ds.setNode(plain("a", "T", { v: 2 }), ds.getNode("a"))
    ds.setNode(plain("late", "T", { v: 1 }))
    ds.deleteNode(ds.getNode("n3")!)
    await writing
    await ds.persist()
    await ds.close?.()
    const next = create(store, `persist-race-${which}`)
    expect(await next.load()).toBe(true)
    expect([next.getNode("a")?.v, next.getNode("late")?.v, next.getNode("n3")]).toEqual([
      2,
      1,
      undefined,
    ])
    expect(next.countNodes()).toBe(11)
    await next.close?.()
  })

  it("writes the batch when updates of a few nodes add up to many bytes", async () => {
    const ds = create(store, "updates")
    await ds.load()
    const text = "x".repeat(100_000)
    for (let i = 0; i < 500; i++) ds.setNode(plain("n", "T", { i, text }), ds.getNode("n"))
    // (50 MB of updates of one node: the pending bytes stay below 32 MB and one node)
    const pendingBytes = (ds as any).pendingBytes
    if (pendingBytes) expect(pendingBytes.added).toBeLessThan(32 * 1024 * 1024 + 200_000)
    expect(isDeepStrictEqual(ds.getNode("n"), expected(plain("n", "T", { i: 499, text })))).toBe(
      true,
    )
    await ds.persist()
    await ds.close?.()
    const next = create(store, "updates")
    await next.load()
    expect(isDeepStrictEqual(next.getNode("n"), expected(plain("n", "T", { i: 499, text })))).toBe(
      true,
    )
    await next.close?.()
  })

  it("keeps more object shapes than msgpackr shares (8160)", async () => {
    const ds = create(store, "own-shapes")
    await ds.load()
    const count = 8200
    const shapes = shapeNodes(count) as Node[]
    for (const shape of shapes) ds.setNode(shape)
    // (decoding a node with structures of its own adds them to msgpackr's list)
    expect(isDeepStrictEqual(ds.getNode(shapes[count - 1]!.id), expected(shapes[count - 1]!))).toBe(
      true,
    )
    await ds.persist()
    await ds.close?.()
    const next = create(store, "own-shapes")
    expect(await next.load()).toBe(true)
    const wrong = shapes.filter((s) => !isDeepStrictEqual(next.getNode(s.id), expected(s)))
    expect(wrong.map((s) => s.id)).toEqual([])
    await next.close?.()
    expect(await readInWorker(store, "own-shapes", count, false)).toEqual({
      loaded: true,
      mismatches: [],
    })
  }, 60_000)

  it("createNode and createNodeField drop what the codec can't encode, like Gatsby", async () => {
    freshState()
    const ds = create(store, "actions")
    await ds.load()
    setDataStore(ds as any)
    const { createNode, createNodeField } = actionsFor("p", "onCreateNode") as any
    await createNode(plain("s1", "T", { fn: () => 1, sym: Symbol("s"), ok: 1 }))
    createNodeField({ node: getNode("s1"), name: "slug", value: "/s1/" })
    createNodeField({ node: getNode("s1"), name: "symbol", value: Symbol("x") })
    const stored = getNode("s1") as Record<string, any>
    expect(stored.ok).toBe(1)
    expect("fn" in stored || "sym" in stored).toBe(false)
    expect(stored.fields).toEqual({ slug: "/s1/" })
    await ds.close?.()
    freshState()
  })

  it("a node with another type moves to the end of the insertion order", async () => {
    const ds = create(store, "retype")
    await ds.load()
    for (const id of ["x", "y", "z"]) ds.setNode(plain(id, "T"))
    ds.setNode(plain("x", "U"), ds.getNode("x"))
    const order = () => ds.getNodes().map((n) => n.id)
    expect(order()).toEqual(["y", "z", "x"])
    await ds.persist()
    ds.setNode(plain("y", "U"), ds.getNode("y"))
    expect(order()).toEqual(["z", "x", "y"])
    await ds.persist()
    await ds.close?.()
    const next = create(store, "retype")
    await next.load()
    expect(next.getNodes().map((n) => n.id)).toEqual(["z", "x", "y"])
    expect(next.getNodesByType("U").map((n) => n.id)).toEqual(["x", "y"])
    await next.close?.()
  })

  it("rejects a node the codec can't encode, without changing the store", async () => {
    const ds = create(store, "reject")
    await ds.load()
    ds.setNode(valueNode("ok"))
    const bad = { ...valueNode("bad"), symbol: Symbol("not encodable") } as Node
    expect(() => ds.setNode(bad)).toThrow()
    expect(ds.getNode("bad")).toBeUndefined()
    expect(ds.countNodes()).toBe(1)
    await ds.close?.()
  })
})

describe("memory store snapshot", () => {
  it("is complete when nodes are set while persist() writes it", async () => {
    const at = location("memory", "snapshot-race")
    const ds = new MemoryDataStore({ cacheDir: at })
    await ds.load()
    const text = "y".repeat(2000)
    const nodes = Array.from({ length: 10_000 }, (_, i) => plain(`s${i}`, "T", { i, text }))
    for (const node of nodes) ds.setNode(node)
    // (other code encodes while the snapshot's chunks are written: msgpackr's reused output buffer
    // is shared by all its codecs)
    const state = { writing: true }
    const writing = ds.persist().finally(() => (state.writing = false))
    for (let i = 0; state.writing; i++) {
      await new Promise((resolve) => setImmediate(resolve))
      ds.setNode(plain(`late${i}`, "Late", { i, text }))
    }
    await writing
    const next = new MemoryDataStore({ cacheDir: at })
    expect(await next.load()).toBe(true)
    expect(nodes.filter((n) => !isDeepStrictEqual(next.getNode(n.id), expected(n))).length).toBe(0)
  })
})
