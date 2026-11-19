import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { Worker } from "node:worker_threads"
import { afterAll, describe, expect, it } from "vitest"
import { createMemoryNodeCodec } from "../src/node/datastore/codec"
import { LogFileDataStore } from "../src/node/datastore/logfile"
import { MemoryDataStore } from "../src/node/datastore/memory"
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
function readInWorker(store: StoreName, name: string) {
  return new Promise<{ loaded: boolean; mismatches: string[] }>((resolve, reject) => {
    const worker = new Worker(new URL("./fixtures/datastore-values/worker.mjs", import.meta.url), {
      workerData: {
        store,
        location: location(store, name),
        packages: path.resolve(import.meta.dirname, "../.."),
        shapes: SHAPES,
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
    for (let step = scan.next(); !step.done; step = scan.next())
      seen.push(`${step.value.id}:${step.value.v}`)
    expect(seen).toEqual(["a", "b:2"])
    await ds.close?.()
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
