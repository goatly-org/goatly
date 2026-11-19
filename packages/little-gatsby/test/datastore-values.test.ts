import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { afterAll, describe, expect, it } from "vitest"
import { createMemoryNodeCodec } from "../src/node/datastore/codec"
import { LogFileDataStore } from "../src/node/datastore/logfile"
import { MemoryDataStore } from "../src/node/datastore/memory"
import type { Node } from "../src/node/types"
import { SqliteDataStore } from "../../little-gatsby-datastore-sqlite/src/index"
import { LmdbDataStore } from "../../little-gatsby-datastore-lmdb/src/index"

/**
 * Every datastore has to give a node the same values: those of the nodes' codec (msgpackr with
 * structured clone, see src/node/datastore/codec.ts), taken when the node is set. Switching stores
 * must not change what plugins and queries see.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-values-"))
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

class Money {
  constructor(
    public amount: number,
    public currency: string,
  ) {}
  toJSON() {
    return `${this.amount} ${this.currency}`
  }
}
class Point {
  constructor(
    public x: number,
    public y: number,
  ) {}
  length() {
    return Math.hypot(this.x, this.y)
  }
}

function valueNode(id: string) {
  const shared = { tag: "shared" }
  // a sparse array: index 1 is a hole
  const holes: number[] = []
  holes[0] = 1
  holes[2] = 3
  const node: Record<string, any> = {
    id,
    parent: null,
    children: [],
    internal: { type: "Values", contentDigest: `digest-${id}`, counter: 1 },
    text: "ünïcödé ✓",
    numbers: [0, -0, 1.5, Number.MAX_SAFE_INTEGER, Number.NaN, Number.POSITIVE_INFINITY],
    holes,
    nothing: null,
    missing: undefined,
    price: new Money(5, "EUR"),
    nested: { money: new Money(1, "USD"), point: new Point(3, 4) },
    point: new Point(1, 2),
    url: new URL("https://example.com/a?b=c"),
    date: new Date("2026-01-02T03:04:05.678Z"),
    map: new Map<unknown, unknown>([
      ["a", 1],
      [2, { b: true }],
    ]),
    set: new Set([1, "two"]),
    regexp: /x+y/gi,
    error: new Error("boom"),
    big: 12345678901234n,
    bytes: new Uint8Array([1, 2, 3]),
    buffer: Buffer.from("hi"),
    floats: new Float64Array([1.25, -2]),
    fn: () => 1,
    twice: [shared, shared],
  }
  node.self = node
  return node as Node
}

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

function create(store: StoreName, name: string): Store {
  const base = path.join(dir, `${store}-${name}`)
  if (store === "memory") return new MemoryDataStore({ cacheDir: base })
  if (store === "logfile") return new LogFileDataStore({ dir: base })
  if (store === "sqlite") return new SqliteDataStore({ file: `${base}.sqlite` })
  return new LmdbDataStore({ file: `${base}.mdb` })
}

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
