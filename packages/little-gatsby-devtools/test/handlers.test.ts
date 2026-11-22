import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { LogFileDataStore } from "../../little-gatsby/src/node/datastore/logfile"
import type { Node } from "../../little-gatsby/src/node/types"
import { SqliteDataStore } from "../../little-gatsby-datastore-sqlite/src/index"
import type { DataStore } from "little-gatsby/node"
import { createHandlers, listStoreFiles, nodeJson, nodeJsonLine, walkValue } from "../src/handlers"
import {
  MAX_CHILDREN,
  MAX_PAGE,
  MAX_STRUCTURES,
  type Shown,
  type SourceInfo,
} from "../src/protocol"

/** the handlers over a store of the sources (typed as the public DataStore) */
const handlers = (store: object) => createHandlers(() => store as DataStore)

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-devtools-handlers-"))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
let n = 0
const tmpDir = () => path.join(root, `store-${++n}`)

function node(
  id: string,
  type: string,
  data: Record<string, unknown> = {},
  links: { parent?: string | null; children?: string[] } = {},
): Node {
  return {
    id,
    parent: links.parent ?? null,
    children: links.children ?? [],
    internal: { type, contentDigest: `digest-${id}`, owner: "test-plugin" },
    ...data,
  }
}

/** a logfile store with a parent, its children (one missing, one with another parent) and Things */
async function fixture() {
  const ds = new LogFileDataStore({ dir: tmpDir() })
  await ds.load()
  ds.setNode(
    node(
      "parent",
      "Parent",
      { title: "P" },
      { children: ["child-1", "child-2", "missing", "stray"] },
    ),
  )
  ds.setNode(node("child-1", "Child", { n: 1 }, { parent: "parent" }))
  ds.setNode(node("child-2", "Child", { n: 2 }, { parent: "parent" }))
  ds.setNode(node("stray", "Child", { n: 3 }, { parent: "other" }))
  for (let i = 0; i < 250; i++)
    ds.setNode(
      node(`thing-${i}`, "Thing", {
        i,
        long: "x".repeat(3000),
        date: new Date(Date.UTC(2020, 0, 1 + i)),
        tags: new Set(["a", "b"]),
        meta: new Map<unknown, unknown>([
          ["k", { deep: [1, 2, 3] }],
          [{ objectKey: true }, "v"],
        ]),
        list: Array.from({ length: 150 }, (_, j) => j),
        big: 12345678901234567890n,
        bytes: new Uint8Array([1, 2, 3]),
      }),
    )
  await ds.ready() // written
  ds.setNode(node("thing-0", "Thing", { i: 0, updated: true })) // pending update
  ds.setNode(node("fresh", "Fresh", { x: 1 })) // pending, never written
  return ds
}

const scalars = (ds: LogFileDataStore) => {
  const { ids: _ids, record: _record, value: _value, ...rest } = ds.inspect()
  return rest
}
const fileSizes = (dir: string) =>
  Object.fromEntries(fs.readdirSync(dir).map((f) => [f, fs.statSync(path.join(dir, f)).size]))

describe("handlers over the logfile store", () => {
  it("summarizes the store", async () => {
    const ds = await fixture()
    const h = handlers(ds)
    const s = h.summary()
    const inspection = ds.inspect()
    expect(s).toMatchObject({
      stamp: { version: inspection.version, nodes: 255, dataId: inspection.dataId },
      store: "logfile",
      inspectable: true,
      nodes: 255,
      canListNodes: true,
      source: { mode: "live" },
    })
    expect(s.types.map((t) => [t.type, t.count])).toEqual([
      ["Child", 3],
      ["Fresh", 1],
      ["Parent", 1],
      ["Thing", 250],
    ])
    // (a type gets its index when a node of it is written)
    for (const row of s.types)
      expect(row.typeIndex === null ? null : inspection.types[row.typeIndex]).toBe(
        row.type === "Fresh" ? null : row.type,
      )
    const logfile = s.logfile!
    expect(logfile).toMatchObject({
      dir: inspection.dir,
      fileEnd: inspection.fileEnd,
      garbage: 0,
      liveBytes: inspection.fileEnd,
      garbageShare: 0,
      pendingWrites: 2,
      dirty: true,
      maxStructures: MAX_STRUCTURES,
      cache: inspection.cache,
    })
    expect(logfile.fileEnd).toBeGreaterThan(0)
    expect(logfile.files).toEqual([
      { name: `data-${inspection.dataId}`, size: inspection.fileEnd, role: "data" },
    ])
    expect(JSON.parse(JSON.stringify(s))).toStrictEqual(s)
    ds.close()
  })

  it("names where the store comes from, asked anew for each summary", async () => {
    const dir = tmpDir()
    const ds = new LogFileDataStore({ dir })
    await ds.load()
    ds.setNode(node("a", "T"))
    await ds.persist()
    ds.close()
    const ro = new LogFileDataStore({ dir, readonly: true })
    await ro.load()
    let notes: string[] = []
    const source = (): SourceInfo => ({
      mode: "offline",
      input: dir,
      archive: null,
      location: dir,
      readonly: true,
      writerVersion: null,
      buildPersisted: null,
      unpersistedBytes: 0,
      notes,
      openedAt: 1,
    })
    const h = createHandlers(() => ro as object as DataStore, { source })
    const s = h.summary()
    expect(s).toMatchObject({ nodes: 1, store: "logfile", source: source() })
    expect(JSON.parse(JSON.stringify(s))).toStrictEqual(s)
    notes = ["a note"]
    expect(h.summary().source).toMatchObject({ mode: "offline", notes: ["a note"] })
    // (the other handlers are the same over a read-only store)
    expect(h.nodes({}).rows.map((r) => r.id)).toEqual(["a"])
    expect(h.node({ id: "a" })).toMatchObject({ digest: "digest-a", contentDigest: "digest-a" })
    ro.close()
  })

  it("names the roles of the store's files", () => {
    const dir = tmpDir()
    fs.mkdirSync(path.join(dir, "sub"), { recursive: true })
    for (const name of ["data-a", "data-b", "index", "index-log", "index.123.tmp", "x"])
      fs.writeFileSync(path.join(dir, name), "12")
    expect(listStoreFiles(dir, "a")).toEqual([
      { name: "data-a", size: 2, role: "data" },
      { name: "data-b", size: 2, role: "stale-data" },
      { name: "index", size: 2, role: "index" },
      { name: "index-log", size: 2, role: "index-log" },
      { name: "index.123.tmp", size: 2, role: "temp" },
      { name: "x", size: 2, role: "other" },
    ])
    expect(listStoreFiles(path.join(dir, "nope"), null)).toEqual([])
  })

  it("pages through nodes of a type and of the store", async () => {
    const ds = await fixture()
    const h = handlers(ds)
    const first = h.nodes({ type: "Thing", limit: 10 })
    expect(first).toMatchObject({ total: 250, offset: 0, limit: 10 })
    expect(first.rows.map((r) => r.id)).toEqual(Array.from({ length: 10 }, (_, i) => `thing-${i}`))
    expect(first.rows[0]).toEqual({
      id: "thing-0",
      type: "Thing",
      parent: null,
      digest: "digest-thing-0",
      offset: ds.inspect().record("thing-0")!.offset,
      size: ds.inspect().record("thing-0")!.size,
      pending: true,
    })
    expect(first.rows[1]).toMatchObject({ pending: false })
    expect(first.rows[1]!.size).toBeGreaterThan(20)
    const last = h.nodes({ type: "Thing", offset: 245, limit: 10 })
    expect(last.rows.map((r) => r.id)).toEqual([245, 246, 247, 248, 249].map((i) => `thing-${i}`))
    // all types: insertion order of the store
    const all = h.nodes({})
    expect(all).toMatchObject({ total: 255, limit: 100 })
    expect(all.rows.slice(0, 3).map((r) => r.id)).toEqual(["parent", "child-1", "child-2"])
    expect(h.nodes({ offset: 254 }).rows).toEqual([
      {
        id: "fresh",
        type: "Fresh",
        parent: null,
        digest: "digest-fresh",
        offset: null,
        size: null,
        pending: true,
      },
    ])
    // clamped limit, offset past the end, unknown type
    expect(h.nodes({ limit: 10_000 }).limit).toBe(MAX_PAGE)
    expect(h.nodes({ limit: 0 }).limit).toBe(1)
    expect(h.nodes({ offset: 1000 })).toMatchObject({ total: 255, rows: [] })
    expect(h.nodes({ type: "Nope" })).toMatchObject({ total: 0, rows: [] })
    expect(h.nodes()).toMatchObject({ total: 255 })
    ds.close()
  })

  it("searches ids case-insensitively, the exact match first", async () => {
    const ds = await fixture()
    const h = handlers(ds)
    const page = h.nodes({ search: "THING-24", limit: 500 })
    expect(page.rows.map((r) => r.id)).toEqual([
      "thing-24",
      ...Array.from({ length: 10 }, (_, i) => `thing-24${i}`),
    ])
    const exact = h.nodes({ search: "thing-24", limit: 500 })
    expect(exact.rows[0]!.id).toBe("thing-24")
    expect(exact.total).toBe(11)
    const later = h.nodes({ search: "thing-249" })
    expect(later.rows.map((r) => r.id)).toEqual(["thing-249"])
    expect(h.nodes({ search: "child", type: "Child" }).total).toBe(2)
    expect(h.nodes({ search: "zzz" }).total).toBe(0)
    ds.close()
  })

  it("filters by status (pending or written)", async () => {
    const ds = await fixture()
    const h = handlers(ds)
    expect(h.nodes({ status: "pending" }).rows.map((r) => r.id)).toEqual(["thing-0", "fresh"])
    expect(h.nodes({ status: "written" }).total).toBe(253)
    expect(h.nodes({ status: "pending", type: "Thing" }).rows.map((r) => r.id)).toEqual(["thing-0"])
    await ds.ready()
    // a new version: the cached id lists are not used
    expect(h.nodes({ status: "pending" }).total).toBe(0)
    expect(h.nodes({ status: "written" }).total).toBe(255)
    ds.close()
  })

  it("sees changes of the store (a new version) while paging", async () => {
    const ds = await fixture()
    const h = handlers(ds)
    const before = h.nodes({ type: "Thing" })
    ds.setNode(node("thing-new", "Thing"))
    const after = h.nodes({ type: "Thing", offset: 250 })
    expect(after.total).toBe(251)
    expect(after.stamp.version).toBeGreaterThan(before.stamp.version!)
    expect(after.rows.map((r) => r.id)).toEqual(["thing-new"])
    ds.close()
  })

  it("describes a node: identity, parent, children integrity, record and value", async () => {
    const ds = await fixture()
    const h = handlers(ds)
    const parent = h.node({ id: "parent" })!
    expect(parent).toMatchObject({
      id: "parent",
      type: "Parent",
      owner: "test-plugin",
      digest: "digest-parent",
      contentDigest: "digest-parent",
      parent: null,
      childrenTotal: 4,
      children: [
        { id: "child-1", exists: true, type: "Child", parentMatches: true },
        { id: "child-2", exists: true, type: "Child", parentMatches: true },
        { id: "missing", exists: false, type: null, parentMatches: false },
        { id: "stray", exists: true, type: "Child", parentMatches: false },
      ],
    })
    const record = ds.inspect().record("parent")!
    expect(parent.record).toEqual({ ...record, header: { ...record.header } })
    expect(parent.record!.header!.typeIndex).toBe(ds.inspect().types.indexOf("Parent"))
    expect(parent.value).toMatchObject({ t: "obj" })
    expect(JSON.parse(JSON.stringify(parent))).toStrictEqual(parent)

    expect(h.node({ id: "child-1" })!.parent).toEqual({
      id: "parent",
      exists: true,
      type: "Parent",
    })
    expect(h.node({ id: "stray" })!.parent).toEqual({ id: "other", exists: false, type: null })
    // a pending update shows the new version
    const updated = h.node({ id: "thing-0" })!
    expect(updated.record).toMatchObject({ pending: true })
    expect(updated.record!.offset).not.toBeNull()
    const entries = Object.fromEntries((updated.value as Extract<Shown, { t: "obj" }>).entries)
    expect(entries.updated).toEqual({ t: "bool", v: true })
    expect(h.node({ id: "fresh" })!.record).toEqual({
      offset: null,
      size: null,
      typeIndex: null,
      header: null,
      pending: true,
    })
    expect(h.node({ id: "nope" })).toBeNull()
    ds.close()
  })

  it("caps the children of a node", async () => {
    const ds = new LogFileDataStore({ dir: tmpDir() })
    await ds.load()
    const ids = Array.from({ length: MAX_CHILDREN + 20 }, (_, i) => `c${i}`)
    ds.setNode(node("p", "P", {}, { children: ids }))
    const detail = handlers(ds).node({ id: "p" })!
    expect(detail.childrenTotal).toBe(MAX_CHILDREN + 20)
    expect(detail.children).toHaveLength(MAX_CHILDREN)
    ds.close()
  })

  it("loads values at paths, paged from an offset", async () => {
    const ds = await fixture()
    const h = handlers(ds)
    const value = (p: Array<string | number>, offset?: number) =>
      h.value({ id: "thing-5", path: p, offset })!.value
    // (in full: the panel's "load full string")
    expect(value(["long"])).toEqual({ t: "str", v: "x".repeat(3000), len: 3000 })
    expect(value(["list"], 100)).toMatchObject({ t: "arr", len: 150, offset: 100, more: 0 })
    expect(value(["list", 149])).toEqual({ t: "num", v: 149 })
    expect(value(["tags", 1])).toEqual({ t: "str", v: "b", len: 1 })
    expect(value(["meta", 0, 1, "deep", 2])).toEqual({ t: "num", v: 3 })
    expect(value(["meta", 1, 0])).toMatchObject({
      t: "obj",
      entries: [["objectKey", { t: "bool", v: true }]],
    })
    expect(value(["meta", 1, 1])).toEqual({ t: "str", v: "v", len: 1 })
    expect(value(["big"])).toEqual({ t: "bigint", v: "12345678901234567890" })
    expect(value(["date"])).toEqual({ t: "date", v: "2020-01-06T00:00:00.000Z" })
    expect(value(["internal", "type"])).toEqual({ t: "str", v: "Thing", len: 5 })
    expect(value([])).toMatchObject({ t: "obj" })
    const result = h.value({ id: "thing-5", path: ["list"] })!
    expect(result.stamp).toEqual({
      version: ds.inspect().version,
      nodes: 255,
      dataId: ds.inspect().dataId,
    })
    expect(h.value({ id: "nope", path: [] })).toBeNull()
    for (const bad of [
      ["nope"],
      ["list", 150],
      ["list", "0"],
      ["tags", 2],
      ["meta", 0],
      ["meta", 0, 2],
      ["long", 0],
      ["date", "x"],
      ["bytes", 0],
    ])
      expect(() => value(bad), JSON.stringify(bad)).toThrow(/^NOT_FOUND: /)
    ds.close()
  })

  it("shows refs of a value at a path relative to the node", async () => {
    const ds = new LogFileDataStore({ dir: tmpDir() })
    await ds.load()
    // (the codec keeps shared references and cycles: structuredClone)
    const shared = { s: 1 }
    const a: Record<string, unknown> = { x: shared, y: shared }
    a.self = a
    ds.setNode(node("r", "R", { a }))
    const h = handlers(ds)
    const entries = (h.value({ id: "r", path: ["a"] })!.value as Extract<Shown, { t: "obj" }>)
      .entries
    expect(entries[0]![1]).toMatchObject({ t: "obj" })
    expect(entries[1]![1]).toEqual({ t: "ref", path: ["a", "x"] })
    expect(entries[2]![1]).toEqual({ t: "ref", path: ["a"] })
    // an ancestor on the path
    expect(h.value({ id: "r", path: ["a", "self", "self"] })!.value).toEqual({
      t: "ref",
      path: ["a"],
    })
    expect(h.value({ id: "r", path: ["a", "self", "x"] })!.value).toMatchObject({ t: "obj" })
    ds.close()
  })

  it("returns a node as JSON", async () => {
    const ds = await fixture()
    const h = handlers(ds)
    const { json, truncated } = h.nodeJson({ id: "thing-5" })!
    expect(truncated).toBe(false)
    const parsed = JSON.parse(json)
    expect(parsed).toMatchObject({
      id: "thing-5",
      big: "12345678901234567890",
      date: "2020-01-06T00:00:00.000Z",
      tags: ["a", "b"],
      meta: { k: { deep: [1, 2, 3] }, '{"objectKey":true}': "v" },
      bytes: Buffer.from([1, 2, 3]).toString("base64"),
    })
    expect(h.nodeJson({ id: "nope" })).toBeNull()
    ds.close()
  })

  it("writes JSON for any value: cycles, special numbers, keys like __proto__, a size cap", () => {
    const value: Record<string, unknown> = {
      nan: NaN,
      list: [undefined, () => {}, 1],
      re: /a/g,
      err: new Error("boom"),
      ab: new Uint8Array([255]).buffer,
    }
    value.self = value
    Object.defineProperty(value, "getter", {
      get: () => {
        throw new Error("invoked")
      },
      enumerable: true,
    })
    Object.defineProperty(value, "__proto__", { value: { p: 1 }, enumerable: true })
    const shared = { s: 1 }
    value.shared = [shared, shared]
    const parsed = JSON.parse(nodeJson(value).json)
    expect(parsed).toEqual({
      nan: null,
      list: [null, null, 1],
      re: "/a/g",
      err: { name: "Error", message: "boom" },
      ab: "/w==",
      self: "[Circular: $]",
      ["__proto__"]: { p: 1 },
      shared: [{ s: 1 }, "[Shared: $.shared[0]]"],
    })
    expect(Object.keys(parsed)).toContain("__proto__")
    const big = nodeJson({ s: "é".repeat(3 * 1024 * 1024) })
    expect(big.truncated).toBe(true)
    expect(Buffer.byteLength(big.json)).toBeLessThanOrEqual(5 * 1024 * 1024)
    expect(big.json).not.toContain("�")
    // (cut at a character boundary also when the characters are within the limit)
    const wide = nodeJson({ s: "€".repeat(2 * 1024 * 1024) })
    expect(wide.truncated).toBe(true)
    expect(Buffer.byteLength(wide.json)).toBeLessThanOrEqual(5 * 1024 * 1024)
    expect(Buffer.byteLength(wide.json)).toBeGreaterThan(5 * 1024 * 1024 - 3)
    expect(wide.json).not.toContain("�")
  })

  it("writes compact JSON cut at a byte limit (nodeJsonLine)", () => {
    const value = {
      a: 1,
      b: [1, "two", { c: null, d: [] }, {}],
      e: { f: { g: true, h: -0, i: 1e21, j: 'q"\n\u2028' } },
      "not an identifier": [[]],
    }
    const full = JSON.stringify(value)
    expect(nodeJsonLine(value, 1024)).toEqual({ json: full, truncated: false })
    // (a limit in bytes: U+2028 is 3)
    const bytes = Buffer.byteLength(full)
    expect(bytes).toBe(full.length + 2)
    expect(nodeJsonLine(value, bytes)).toEqual({ json: full, truncated: false })
    expect(nodeJsonLine(value, bytes - 1)).toMatchObject({ truncated: true })
    const cut = nodeJsonLine(value, 10)
    expect(cut).toEqual({ json: full.slice(0, 10), truncated: true })
    expect(nodeJsonLine(value, 0)).toEqual({ json: "", truncated: true })
    // the same conversion as nodeJson, one line
    const shared = { s: 1n, m: new Map([["k", new Set([1])]]) }
    const line = nodeJsonLine({ x: shared, y: shared }, 1024)
    expect(line.json).not.toContain("\n")
    expect(JSON.parse(line.json)).toEqual(JSON.parse(nodeJson({ x: shared, y: shared }).json))
    expect(JSON.parse(line.json)).toEqual({ x: { s: "1", m: { k: [1] } }, y: "[Shared: $.x]" })
    // cut at a character boundary, in bytes
    const wide = nodeJsonLine({ s: "€".repeat(100) }, 50)
    expect(wide.truncated).toBe(true)
    expect(Buffer.byteLength(wide.json)).toBeLessThanOrEqual(50)
    expect(Buffer.byteLength(wide.json)).toBeGreaterThan(47)
    expect(wide.json).not.toContain("�")
    for (const bad of [-1, 1.5, NaN, Infinity])
      expect(() => nodeJsonLine(value, bad), String(bad)).toThrow(RangeError)
  })

  it("walks a value along a path like value() (walkValue)", async () => {
    const ds = await fixture()
    const value = ds.inspect().value("thing-5")!
    expect(walkValue(value, [])).toEqual({ found: true, value })
    expect(walkValue(value, ["list", 149])).toEqual({ found: true, value: 149 })
    expect(walkValue(value, ["tags", 1])).toEqual({ found: true, value: "b" })
    expect(walkValue(value, ["meta", 0, 1, "deep", 2])).toEqual({ found: true, value: 3 })
    expect(walkValue(value, ["meta", 1, 0])).toEqual({ found: true, value: { objectKey: true } })
    expect(walkValue(value, ["internal", "type"])).toEqual({ found: true, value: "Thing" })
    expect(walkValue({ u: undefined }, ["u"])).toEqual({ found: true, value: undefined })
    for (const bad of [
      ["nope"],
      ["list", 150],
      ["list", "0"],
      ["tags", 2],
      ["meta", 0],
      ["meta", 0, 2],
      ["long", 0],
      ["date", "x"],
      ["bytes", 0],
    ])
      expect(walkValue(value, bad), JSON.stringify(bad)).toEqual({ found: false })
    // own enumerable data properties only: no getters, no inherited keys
    const getter = Object.defineProperty({}, "g", { get: () => 1, enumerable: true })
    expect(walkValue(getter, ["g"])).toEqual({ found: false })
    expect(walkValue({}, ["toString"])).toEqual({ found: false })
    expect(walkValue(null, ["a"])).toEqual({ found: false })
    ds.close()
  })

  it("writes JSON as JSON.stringify(value, null, 2) does for plain data", () => {
    const value = {
      a: 1,
      b: [1, "two", { c: null, d: [] }, {}],
      e: { f: { g: true, h: -0, i: 1e21, j: 'q"\n\u2028' } },
      "not an identifier": [[]],
    }
    expect(nodeJson(value).json).toBe(JSON.stringify(value, null, 2))
    expect(nodeJson([]).json).toBe("[]")
    expect(nodeJson(undefined).json).toBe("null")
    expect(nodeJson({ u: undefined, f: () => {} }).json).toBe("{}")
  })

  it("writes a shared object once and names the path of cycles", () => {
    const leaf = { leaf: 1 }
    const value: Record<string, unknown> = {
      list: [leaf, { inner: leaf }],
      m: new Map([["k", leaf]]),
    }
    const loop: Record<string, unknown> = { name: "loop" }
    loop.again = { back: loop }
    value["odd key"] = loop
    expect(JSON.parse(nodeJson(value).json)).toEqual({
      list: [{ leaf: 1 }, { inner: "[Shared: $.list[0]]" }],
      m: { k: "[Shared: $.list[0]]" },
      "odd key": { name: "loop", again: { back: '[Circular: $["odd key"]]' } },
    })
    // a Map whose key holds the Map (keys in a key are described)
    const map = new Map<unknown, unknown>()
    map.set({ map }, 1)
    expect(JSON.parse(nodeJson(map).json)).toEqual({ '{"map":{"{1}":1}}': 1 })
  })

  it("bounds the work by the output: shared references, many large values", () => {
    // 24 levels of [x, x]: 2^24 paths to the leaf
    let tree: unknown = { leaf: "x".repeat(10) }
    for (let i = 0; i < 24; i++) tree = [tree, tree]
    let start = performance.now()
    const dag = nodeJson({ tree })
    expect(performance.now() - start).toBeLessThan(1000)
    expect(dag.truncated).toBe(false)
    expect(dag.json.length).toBeLessThan(10_000)
    expect(JSON.parse(dag.json).tree[1]).toBe("[Shared: $.tree[0]]")

    // 1,000 references to an object with a 1 MB string: written once
    const shared = { text: "y".repeat(1024 * 1024) }
    start = performance.now()
    const refs = nodeJson({ items: Array.from({ length: 1000 }, () => shared) })
    expect(performance.now() - start).toBeLessThan(1000)
    expect(refs.truncated).toBe(false)
    expect(refs.json.length).toBeLessThan(1024 * 1024 + 50_000)
    expect(JSON.parse(refs.json).items[999]).toBe("[Shared: $.items[0]]")

    // 1,000 distinct 1 MB strings: stops at the limit
    const strings = Array.from({ length: 1000 }, (_, i) => String(i).padEnd(1024 * 1024, "z"))
    start = performance.now()
    const many = nodeJson({
      strings,
      bytes: Array.from({ length: 100 }, () => new Uint8Array(1e6)),
    })
    expect(performance.now() - start).toBeLessThan(1000)
    expect(many.truncated).toBe(true)
    expect(many.json.length).toBe(5 * 1024 * 1024)
    // a huge sparse array
    const holes: unknown[] = []
    holes.length = 1e9
    start = performance.now()
    expect(nodeJson({ holes }).truncated).toBe(true)
    expect(performance.now() - start).toBeLessThan(2000)
  })

  it("names the revision of a node: value() fails with STALE once the node changed", async () => {
    const ds = await fixture()
    const h = handlers(ds)
    const written = h.node({ id: "thing-5" })!
    expect(written.revision).toEqual(expect.any(String))
    const at = (id: string, revision: string, path: Array<string | number> = ["i"]) =>
      h.value({ id, path, revision })
    expect(at("thing-5", written.revision)!.value).toEqual({ t: "num", v: 5 })
    // other nodes change: a written node keeps its revision
    ds.setNode(node("other", "Thing"))
    expect(h.node({ id: "thing-5" })!.revision).toBe(written.revision)
    expect(at("thing-5", written.revision)!.value).toEqual({ t: "num", v: 5 })
    // the node changes (pending), then is written
    ds.setNode(node("thing-5", "Thing", { i: 55 }))
    expect(() => at("thing-5", written.revision)).toThrow(/^STALE: /)
    const pending = h.node({ id: "thing-5" })!
    expect(pending.revision).not.toBe(written.revision)
    expect(at("thing-5", pending.revision)!.value).toEqual({ t: "num", v: 55 })
    // (pending: any write may have changed it in place, e.g. a working copy)
    const work = ds.getNodeForUpdate("thing-5")!
    work.i = 56
    ds.setNode(work)
    expect(() => at("thing-5", pending.revision)).toThrow(/^STALE: /)
    const changed = h.node({ id: "thing-5" })!
    expect(at("thing-5", changed.revision)!.value).toEqual({ t: "num", v: 56 })
    await ds.ready()
    expect(() => at("thing-5", changed.revision)).toThrow(/^STALE: /)
    const flushed = h.node({ id: "thing-5" })!
    expect(at("thing-5", flushed.revision)!.value).toEqual({ t: "num", v: 56 })
    // without a revision: the current version
    expect(h.value({ id: "thing-5", path: ["i"] })!.value).toEqual({ t: "num", v: 56 })
    expect(at("nope", flushed.revision)).toBeNull()
    expect(() => h.value({ id: "thing-5", path: [], revision: 1 as unknown as string })).toThrow(
      /^BAD_INPUT: /,
    )
    ds.close()
  })

  it("rejects bad input", async () => {
    const ds = await fixture()
    const h = handlers(ds)
    const bad = [
      () => h.nodes({ limit: -1 }),
      () => h.nodes({ offset: Number.NaN }),
      () => h.nodes({ offset: "1" as unknown as number }),
      () => h.nodes({ type: 1 as unknown as string }),
      () => h.nodes({ search: [] as unknown as string }),
      () => h.nodes({ status: "done" as "all" }),
      () => h.nodes(null as unknown as object),
      () => h.node({ id: "" }),
      () => h.node(undefined as unknown as { id: string }),
      () => h.node({ id: 1 as unknown as string }),
      () => h.value({ id: "parent", path: "title" as unknown as string[] }),
      () => h.value({ id: "parent", path: [-1] }),
      () => h.value({ id: "parent", path: [1.5] }),
      () => h.value({ id: "parent", path: [], offset: -2 }),
      () => h.nodeJson({} as { id: string }),
    ]
    for (const call of bad) expect(call).toThrow(/^BAD_INPUT: /)
    ds.close()
  })

  it("changes nothing in the store: a sweep of every handler", async () => {
    const ds = await fixture()
    // a working copy (createParentChildLink): a pushed child, a shape the codec has not seen
    const work = ds.getNodeForUpdate("parent")!
    work.children.push("child-3")
    work.linked = { by: { action: "createParentChildLink" } }
    ds.setNode(work)
    // pending writes with encoded bytes only (thing-0, fresh) and one read once (decoded)
    ds.setNode(node("thing-1", "Thing", { i: 1, again: true }))
    const decoded = ds.getNode("thing-1")
    const internals = ds as unknown as {
      pending: Map<string, { data?: Buffer; node?: Node; work?: Node }>
      pendingBytes: { added: number }
    }
    const pendingState = () =>
      [...internals.pending].map(([id, p]) => ({ id, data: p.data, node: p.node, work: p.work }))
    const dir = ds.inspect().dir
    const ids = [...ds.inspect().ids()]
    const peeks = () => ids.map((id) => ds.peekNode(id))
    const before = {
      scalars: scalars(ds),
      files: fileSizes(dir),
      peeks: peeks(),
      pending: pendingState(),
      added: internals.pendingBytes.added,
    }
    expect(before.pending.map((p) => p.id)).toEqual(["thing-0", "fresh", "parent", "thing-1"])
    const h = handlers(ds)
    h.summary()
    for (const status of ["all", "pending", "written"] as const)
      for (const type of ["", "Thing", "Child"])
        for (const search of ["", "thing-1", "child"])
          h.nodes({ type, search, status, limit: MAX_PAGE })
    for (const id of ids) {
      const detail = h.node({ id })!
      h.value({ id, path: [] })
      h.value({ id, path: [], revision: detail.revision })
      h.nodeJson({ id })
    }
    h.value({ id: "thing-7", path: ["meta", 0, 1] })
    h.value({ id: "thing-7", path: ["list"], offset: 100 })
    h.value({ id: "parent", path: ["linked", "by"] })
    expect({
      scalars: scalars(ds),
      files: fileSizes(dir),
      peeks: peeks(),
      pending: pendingState(),
      added: internals.pendingBytes.added,
    }).toEqual(before)
    // the same objects, not equal copies
    pendingState().forEach((p, i) => {
      for (const key of ["data", "node", "work"] as const)
        expect(p[key], `${p.id}.${key}`).toBe(before.pending[i]![key])
    })
    expect(ds.peekNode("parent")).toBeUndefined()
    expect(ds.peekNode("thing-1")).toBe(decoded)
    // the panel showed the working copy as it is
    expect(h.node({ id: "parent" })!.childrenTotal).toBe(5)
    ds.close()
  })
})

describe("handlers over other stores", () => {
  it("shows the sqlite store through the DataStore interface", async () => {
    const ds = new SqliteDataStore({ file: path.join(tmpDir(), "nodes.sqlite") })
    await ds.load()
    ds.setNode(node("p", "Parent", { m: new Map([["a", 1]]) }, { children: ["c", "gone"] }))
    ds.setNode(node("c", "Child", {}, { parent: "p" }))
    ds.setNode(node("d", "Child"))
    const h = handlers(ds)
    const s = h.summary()
    expect(s).toMatchObject({
      stamp: { version: null, nodes: 3, dataId: null },
      store: "sqlite",
      inspectable: false,
      nodes: 3,
      logfile: null,
      canListNodes: true,
      source: { mode: "live" },
    })
    expect(s.types).toEqual([
      { type: "Child", count: 2, typeIndex: null },
      { type: "Parent", count: 1, typeIndex: null },
    ])
    const all = h.nodes({ status: "pending" })
    expect(all.total).toBe(3)
    expect(all.rows[0]).toEqual({
      id: all.rows[0]!.id,
      type: all.rows[0]!.type,
      parent: null,
      digest: `digest-${all.rows[0]!.id}`,
      offset: null,
      size: null,
      pending: false,
    })
    expect(h.nodes({ type: "Child" }).rows.map((r) => r.id)).toEqual(["c", "d"])
    expect(h.nodes({ search: "C" }).rows.map((r) => r.id)).toEqual(["c"])
    const detail = h.node({ id: "p" })!
    expect(detail).toMatchObject({
      type: "Parent",
      record: null,
      children: [
        { id: "c", exists: true, type: "Child", parentMatches: true },
        { id: "gone", exists: false, type: null, parentMatches: false },
      ],
    })
    expect(h.value({ id: "p", path: ["m", 0, 1] })!.value).toEqual({ t: "num", v: 1 })
    expect(JSON.parse(h.nodeJson({ id: "p" })!.json).m).toEqual({ a: 1 })
    ds.close()
  })

  it("shows a custom store without the optional methods", () => {
    const nodes = new Map([["a", node("a", "T", {}, { parent: "b", children: ["b"] })]])
    nodes.set("b", node("b", "T", {}, { parent: "a" }))
    const store = {
      getNode: (id: string) => nodes.get(id),
      getTypes: () => ["T"],
      countNodes: () => nodes.size,
    } as unknown as DataStore
    const h = handlers(store)
    expect(h.summary()).toMatchObject({
      store: "custom",
      inspectable: false,
      maxCounter: null,
      canListNodes: false,
      source: { mode: "live" },
      types: [{ type: "T", count: 2, typeIndex: null }],
    })
    expect(() => h.nodes({})).toThrow(/^UNSUPPORTED: /)
    expect(h.node({ id: "a" })).toMatchObject({
      type: "T",
      digest: null,
      parent: { id: "b", exists: true, type: "T" },
      children: [{ id: "b", exists: true, type: "T", parentMatches: true }],
    })
    expect(h.value({ id: "a", path: ["id"] })!.value).toEqual({ t: "str", v: "a", len: 1 })
  })
})
