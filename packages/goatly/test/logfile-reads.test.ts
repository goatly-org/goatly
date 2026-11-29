import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, afterEach, describe, expect, it, vi } from "vitest"
import { LogFileDataStore } from "../src/node/datastore/logfile"
import type { Node } from "../src/node/types"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-logfile-reads-"))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
afterEach(() => vi.restoreAllMocks())
let n = 0
const tmpDir = () => path.join(root, `store-${++n}`)

function node(id: string, type: string, data: Record<string, unknown> = {}): Node {
  return { id, parent: null, children: [], internal: { type, contentDigest: id }, ...data }
}
/** about `bytes` of a node's own data (the record adds the header, id and digest) */
const post = (i: number, bytes = 2000, type = "Post") =>
  node(`p${i}`, type, { i, body: String(i % 10).repeat(bytes), tags: [`t${i % 7}`] })

/** a persisted store of these nodes (written in this order: one record after another) */
async function persisted(nodes: Node[], options: { segmented?: boolean } = {}) {
  const dir = tmpDir()
  const ds = new LogFileDataStore({ dir, ...options })
  await ds.load()
  for (const x of nodes) ds.setNode(x)
  await ds.persist()
  ds.close()
  return dir
}
/** a store reading `dir` as a query worker does (read-only, a small cache) */
async function reader(dir: string, options: { segmented?: boolean; cacheSize?: number } = {}) {
  const ds = new LogFileDataStore({ dir, readonly: true, cacheSize: 1, ...options })
  expect(await ds.load()).toBe(true)
  return ds
}
/** counts the store's file reads during `f` */
function reads<T>(f: () => T): { result: T; reads: number } {
  const spy = vi.spyOn(fs, "readSync")
  try {
    const result = f()
    return { result, reads: spy.mock.calls.length }
  } finally {
    spy.mockRestore()
  }
}
/** records of one size (a record moved by a compaction lands where another one was) */
const id = (i: number) => `f${String(i).padStart(4, "0")}`
const fixed = (i: number, v = 0) =>
  node(id(i), "F", { n: String(i).padStart(4, "0"), v, body: "x".repeat(600) })
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, k) => from + k)
/** an order without runs: no node within a few records after one of the 8 read before it */
const scattered = (count: number) => Array.from({ length: count }, (_, k) => (k * 41) % count)

describe("LogFileDataStore reads", () => {
  it("reads a run of records written one after another a window at a time", async () => {
    const nodes = Array.from({ length: 300 }, (_, i) => post(i))
    const ds = await reader(await persisted(nodes))
    const { result, reads: count } = reads(() => nodes.map((x) => ds.getNode(x.id)))
    expect(result).toEqual(nodes)
    // (2 KB records, 32 KB windows: one read for the first record, then about one per 14)
    expect(count).toBeLessThan(300 / 8)
    // a run read again (e.g. the next query) from the start
    expect(reads(() => nodes.slice(0, 50).map((x) => ds.getNode(x.id))).result).toEqual(
      nodes.slice(0, 50),
    )
    ds.close()
  })

  it("reads records in no particular order one at a time, without windows", async () => {
    const nodes = Array.from({ length: 300 }, (_, i) => post(i))
    const ds = await reader(await persisted(nodes))
    const order = scattered(300)
    const { result, reads: count } = reads(() => order.map((i) => ds.getNode(`p${i}`)))
    expect(result).toEqual(order.map((i) => nodes[i]))
    expect(count).toBe(300)
    expect((ds as any).readWindows).toHaveLength(0)
    ds.close()
  })

  it("follows runs that interleave (e.g. a page's node and its linked nodes)", async () => {
    const nodes = Array.from({ length: 600 }, (_, i) => post(i, 1000))
    const ds = await reader(await persisted(nodes))
    const order: number[] = []
    for (let i = 0; i < 150; i++) order.push(i, 200 + i, 400 + i, (i * 7919) % 600)
    const { result, reads: count } = reads(() => order.map((i) => ds.getNode(`p${i}`)))
    expect(result).toEqual(order.map((i) => nodes[i]))
    // (three runs of 1 KB records and one random read per step)
    expect(count).toBeLessThan(150 + 3 * 20)
    ds.close()
  })

  it("reads records of any size in runs: across a window's end, larger than one", async () => {
    const sizes = [10, 9000, 20, 15_000, 17_000, 5, 40_000, 31_000, 33_000, 7, 70_000, 2, 300_000]
    for (let k = 0; k < 40; k++) sizes.push(500 + ((k * 3571) % 9000))
    const nodes = sizes.map((size, i) => post(i, size))
    for (const segmented of [false, true]) {
      const ds = await reader(await persisted(nodes, { segmented }), { segmented })
      expect(nodes.map((x) => ds.getNode(x.id))).toEqual(nodes)
      // (and backwards, and from the windows of the first pass)
      expect([...nodes].reverse().map((x) => ds.getNode(x.id))).toEqual([...nodes].reverse())
      expect(nodes.map((x) => ds.getNode(x.id))).toEqual(nodes)
      ds.close()
    }
  })

  it("scans decode records around the read buffer's size like single reads", async () => {
    // (records of about 64 KB: the read buffer's size)
    const sizes = [100, 65_300, 65_440, 65_446, 65_460, 66_000, 140_000, 300]
    const nodes = sizes.map((size, i) => post(i, size))
    const ds = await reader(await persisted(nodes))
    expect([...ds.iterateNodesByType("Post")]).toEqual(nodes)
    // (a large single read grows the read buffer: scans copy more records into it then)
    expect(ds.getNode("p6")).toEqual(nodes[6])
    expect([...ds.iterateNodesByType("Post")]).toEqual(nodes)
    expect(nodes.map((x) => ds.getNode(x.id))).toEqual(nodes)
    ds.close()
  })

  it("never reads a window's bytes for records written after it was filled", async () => {
    const ds = new LogFileDataStore({ dir: tmpDir(), cacheSize: 1 })
    await ds.load()
    for (let i = 0; i < 30; i++) ds.setNode(post(i, 500))
    await ds.ready()
    // a run up to the end of the file: its window ends there
    for (let i = 20; i < 30; i++) expect(ds.getNode(`p${i}`)).toEqual(post(i, 500))
    for (let i = 30; i < 60; i++) ds.setNode(post(i, 500))
    // updated nodes get new records at the end
    for (let i = 20; i < 25; i++) ds.setNode({ ...post(i, 500), updated: true })
    await ds.ready()
    for (let i = 20; i < 60; i++)
      expect(ds.getNode(`p${i}`)).toEqual(
        i < 25 ? { ...post(i, 500), updated: true } : post(i, 500),
      )
    await ds.persist()
    ds.close()
  })

  it("drops the windows when records move (compaction) and when the store loads again", async () => {
    const dir = tmpDir()
    const ds = new LogFileDataStore({ dir, cacheSize: 1 })
    await ds.load()
    for (let i = 0; i < 200; i++) ds.setNode(fixed(i))
    await ds.ready()
    // runs of the first and of the last records (each run's window stays where it ended)
    expect(range(0, 100).map((i) => ds.getNode(id(i)))).toEqual(range(0, 100).map((i) => fixed(i)))
    expect(range(150, 200).map((i) => ds.getNode(id(i)))).toEqual(
      range(150, 200).map((i) => fixed(i)),
    )
    for (let i = 0; i < 100; i++) ds.deleteNode(fixed(i))
    // (the other records move to the start of a new file, where the deleted ones were)
    ;(ds as any).compact()
    expect(range(100, 200).map((i) => ds.getNode(id(i)))).toEqual(
      range(100, 200).map((i) => fixed(i)),
    )
    await ds.persist()
    ds.close()
    // a reader that loads again after the writer changed the store
    const ro = await reader(dir)
    expect(range(100, 200).map((i) => ro.getNode(id(i)))).toEqual(
      range(100, 200).map((i) => fixed(i)),
    )
    const writer = new LogFileDataStore({ dir, cacheSize: 1 })
    await writer.load()
    for (let i = 100; i < 200; i++) writer.setNode(fixed(i, 2))
    await writer.persist()
    writer.close()
    // (before loading again: the persisted state it loaded; after: the new one)
    expect(ro.getNode(id(150))).toEqual(fixed(150))
    await ro.load()
    expect(range(100, 200).map((i) => ro.getNode(id(i)))).toEqual(
      range(100, 200).map((i) => fixed(i, 2)),
    )
    ro.close()
  })

  it("drops the windows when segments are compacted or rebased", async () => {
    const dir = tmpDir()
    const first = new LogFileDataStore({ dir, segmented: true })
    await first.load()
    for (let i = 0; i < 300; i++) first.setNode(fixed(i))
    await first.persist()
    first.close()
    const ds = new LogFileDataStore({ dir, segmented: true, cacheSize: 1 })
    await ds.load()
    const runs = range(0, 100).flatMap((k) => [k, 100 + k, 200 + k])
    expect(runs.map((i) => ds.getNode(id(i)))).toEqual(runs.map((i) => fixed(i)))
    // the first segment mostly superseded: its other records are copied after the new ones and it
    // is dropped; the bases are packed again: the records are at the offsets the old ones had
    for (let i = 0; i < 200; i++) ds.setNode(fixed(i, 1))
    ;(ds as any).rebaseAt = 1
    const before = ((ds as any).segments as Array<{ id: string }>).map((s) => s.id)
    await ds.persist()
    const after = (ds as any).segments as Array<{ id: string; base: number }>
    expect(after.map((s) => [before.includes(s.id), s.base])).toEqual([[false, 0]])
    const expected = range(0, 300).map((i) => fixed(i, i < 200 ? 1 : 0))
    expect(runs.map((i) => ds.getNode(id(i)))).toEqual(runs.map((i) => expected[i]))
    ds.close()
    const ro = await reader(dir, { segmented: true })
    expect(range(0, 300).map((i) => ro.getNode(id(i)))).toEqual(expected)
    ro.close()
  })

  it("throws for an address past the persisted length after reads of a run", async () => {
    const ro = await reader(await persisted([post(0, 100), post(1, 100), post(2, 100)]))
    // (a run: p1 from a window that ends at the persisted length)
    expect([ro.getNode("p0"), ro.getNode("p1")]).toEqual([post(0, 100), post(1, 100)])
    const length = (ro as any).fileEnd as number
    const addresses = (ro as any).addresses as Map<string, number>
    const move = (id: string, offset: number) =>
      addresses.set(id, offset * 65536 + (addresses.get(id)! % 65536))
    // a header across the persisted length (in the window), one at it (right after the window)
    move("p2", length - 3)
    expect(() => ro.getNode("p2")).toThrow(/past the persisted length/)
    move("p2", length)
    expect(() => ro.getNode("p2")).toThrow(/past the persisted length/)
    expect(ro.getNode("p1")).toEqual(post(1, 100))
    ro.close()
  })
})
