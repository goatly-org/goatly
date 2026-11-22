import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { LogFileDataStore } from "../src/node/datastore/logfile"
import { getDataStore, setDataStore } from "../src/node/datastore"
import { littleGatsbyVitePlugin } from "../src/node/vite/plugin"
import type { Node } from "../src/node/types"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-logfile-inspect-"))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
let n = 0
const tmpDir = () => path.join(root, `store-${++n}`)

function node(id: string, type: string, data: Record<string, unknown> = {}): Node {
  return { id, parent: null, children: [], internal: { type, contentDigest: `d-${id}` }, ...data }
}

/** everything inspect() reports, plus what reading must not change */
function observe(ds: LogFileDataStore, dir: string) {
  const view = ds.inspect()
  const files = fs.existsSync(dir)
    ? fs
        .readdirSync(dir)
        .sort()
        .map((f) => [f, fs.statSync(path.join(dir, f)).size])
    : []
  const { ids, record: _record, value: _value, ...scalars } = view
  return { scalars, ids: [...ids()], files }
}

describe("LogFileDataStore.inspect()", () => {
  it("reports pending, written and updated records", async () => {
    const dir = tmpDir()
    const ds = new LogFileDataStore({ dir, cacheSize: 5 })
    await ds.load()
    ds.setNode(node("a", "Post", { title: "A" }))
    ds.setNode(node("b", "Author"))
    let view = ds.inspect()
    expect(view.dir).toBe(path.resolve(dir))
    expect(view.readonly).toBe(false)
    expect(view.formatVersion).toBe(3)
    expect(view.dataId).toBeNull()
    expect(view.pendingWrites).toBe(2)
    expect(view.fileEnd).toBe(0)
    expect(view.cache).toEqual({ size: 0, max: 5 })
    expect([...view.ids()]).toEqual(["a", "b"])
    expect(view.record("a")).toEqual({
      offset: null,
      typeIndex: null,
      size: null,
      header: null,
      pending: true,
    })
    expect(view.record("missing")).toBeUndefined()

    await ds.ready()
    view = ds.inspect()
    expect(view.pendingWrites).toBe(0)
    expect(view.dataId).toMatch(/^[a-z0-9]+-[0-9a-f]{8}$/)
    expect(view.types).toEqual(["Post", "Author"])
    const a = view.record("a")!
    const b = view.record("b")!
    expect(a).toMatchObject({ offset: 0, typeIndex: 0, pending: false })
    expect(a.header).toMatchObject({ typeIndex: 0, idLength: 1, parentLength: 0, digestLength: 3 })
    expect(a.size).toBe(20 + 1 + 3 + a.header!.dataLength)
    expect(b).toMatchObject({ offset: a.size, typeIndex: 1, pending: false })
    expect(view.fileEnd).toBe(a.size! + b.size!)
    expect(view.garbage).toBe(0)

    // an update waits in memory: the record is still the written one
    ds.setNode(node("a", "Post", { title: "A2" }))
    expect(ds.inspect().record("a")).toMatchObject({ offset: 0, typeIndex: 0, pending: true })
    await ds.ready()
    view = ds.inspect()
    expect(view.record("a")).toMatchObject({ offset: a.size! + b.size!, pending: false })
    expect(view.garbage).toBe(a.size)
    ds.deleteNode(node("b", "Author"))
    expect(ds.inspect().record("b")).toBeUndefined()
    expect(ds.inspect().garbage).toBe(a.size! + b.size!)
    ds.close()
  })

  it("reports what the persisted index and a reload give", async () => {
    const dir = tmpDir()
    const ds = new LogFileDataStore({ dir })
    await ds.load()
    for (let i = 0; i < 10; i++) ds.setNode(node(`n${i}`, "Thing"))
    await ds.persist()
    let view = ds.inspect()
    expect(view.snapshotId).toMatch(/^[a-z0-9]+-[0-9a-f]{8}$/)
    expect(view.dirty).toBe(false)
    expect(view.changed).toBe(0)
    expect(view.logEntries).toBe(0)
    ds.setNode(node("n1", "Thing", { more: true }))
    ds.deleteNode(node("n2", "Thing"))
    expect(ds.inspect()).toMatchObject({ dirty: true, changed: 2 })
    await ds.persist()
    view = ds.inspect()
    expect(view.logEntries).toBe(2)
    const records = new Map([...view.ids()].map((id) => [id, view.record(id)]))
    const ids = [...view.ids()]
    ds.close()
    // (closed: records are no longer read)
    expect(view.record("n0")).toMatchObject({ offset: 0, header: null, size: null })

    const again = new LogFileDataStore({ dir })
    expect(await again.load()).toBe(true)
    const reloaded = again.inspect()
    expect(reloaded).toMatchObject({
      dataId: view.dataId,
      snapshotId: view.snapshotId,
      fileEnd: view.fileEnd,
      garbage: view.garbage,
      logEntries: 2,
      dirty: false,
      pendingWrites: 0,
    })
    expect([...reloaded.ids()]).toEqual(ids)
    for (const id of reloaded.ids()) expect(reloaded.record(id)).toEqual(records.get(id))
    again.close()
  })

  it("changes `version` with every change and never when read", async () => {
    const dir = tmpDir()
    const ds = new LogFileDataStore({ dir })
    const versions: number[] = []
    const step = async (change: () => unknown) => {
      await change()
      versions.push(ds.inspect().version)
    }
    await step(() => ds.load())
    await step(() => ds.setNode(node("a", "Post")))
    // (a second update of a node that is already pending changes no counter but `version`)
    await step(() => ds.setNode(node("a", "Post", { x: 1 })))
    await step(() => ds.ready())
    await step(() => ds.getNodeForUpdate("a"))
    const work = ds.getNodeForUpdate("a")!
    work.x = 2
    await step(() => ds.setNode(work))
    await step(() => ds.persist())
    await step(() => ds.setNode(node("b", "Post")))
    await step(() => ds.deleteNode(node("b", "Post")))
    await step(() => ds.clear())
    for (let i = 1; i < versions.length; i++) expect(versions[i]).toBeGreaterThan(versions[i - 1]!)

    const before = ds.inspect().version
    ds.setNode(node("c", "Post"))
    await ds.ready()
    const version = ds.inspect().version
    expect(version).toBeGreaterThan(before)
    ds.getNode("c")
    ds.getNodesByIds(["c"], { cache: false })
    ds.getNodeDigest("c")
    ds.inspect().record("c")
    expect([...ds.inspect().ids()]).toEqual(["c"])
    expect(ds.inspect().version).toBe(version)
    ds.close()
  })

  it("changes nothing when read (no flush, no cache, no file writes)", async () => {
    const dir = tmpDir()
    const ds = new LogFileDataStore({ dir, cacheSize: 4 })
    await ds.load()
    for (let i = 0; i < 20; i++) ds.setNode(node(`n${i}`, i % 2 ? "Odd" : "Even", { i }))
    await ds.persist()
    ds.getNode("n3")
    ds.setNode(node("n4", "Even", { i: 40 }))
    ds.setNode(node("new", "Even"))
    const before = observe(ds, dir)
    const view = ds.inspect()
    for (const id of view.ids()) view.record(id)
    view.record("missing")
    expect(observe(ds, dir)).toEqual(before)
    expect(before.scalars.pendingWrites).toBe(2)
    ds.close()
  })

  it("reads values without changing the store (value())", async () => {
    const dir = tmpDir()
    const ds = new LogFileDataStore({ dir, cacheSize: 4 })
    await ds.load()
    ds.setNode(node("written", "Post", { title: "W" }))
    ds.setNode(node("cached", "Post", { title: "C" }))
    ds.setNode(node("parent", "Post", {}))
    await ds.ready()
    ds.getNode("cached")
    ds.setNode(node("data", "Post", { title: "D" })) // pending: encoded bytes only
    ds.setNode(node("decoded", "Post", { title: "N" }))
    const decoded = ds.getNode("decoded")! // pending: bytes and the decoded node
    // a working copy changed in place, with a shape the codec has not seen
    const work = ds.getNodeForUpdate("parent")!
    work.children.push("child")
    work.extra = { deep: { shape: 1, other: "x" } }
    ds.setNode(work)

    const internals = ds as unknown as {
      pending: Map<string, { data?: Buffer; node?: Node; work?: Node }>
      pendingBytes: { added: number }
    }
    const peeks = () =>
      ["written", "cached", "data", "decoded", "parent"].map((id) => ds.peekNode(id))
    const pending = () =>
      [...internals.pending].map(([id, p]) => [id, p.data, p.node, p.work] as const)
    const before = { ...observe(ds, dir), peeks: peeks(), pending: pending() }
    const added = internals.pendingBytes.added

    const view = ds.inspect()
    expect(view.value("written")).toMatchObject({ id: "written", title: "W" })
    expect(view.value("cached")).toBe(ds.peekNode("cached"))
    expect(view.value("data")).toMatchObject({ id: "data", title: "D" })
    expect(view.value("decoded")).toBe(decoded)
    expect(view.value("parent")).toBe(work)
    expect(view.value("missing")).toBeUndefined()

    expect({ ...observe(ds, dir), peeks: peeks(), pending: pending() }).toEqual(before)
    for (const [i, [id, data, node, w]] of pending().entries()) {
      expect(data, id).toBe(before.pending[i]![1])
      expect(node, id).toBe(before.pending[i]![2])
      expect(w, id).toBe(before.pending[i]![3])
    }
    expect(internals.pendingBytes.added).toBe(added)
    expect(ds.peekNode("parent")).toBeUndefined()
    expect(before.scalars.cache.size).toBe(1)

    // what the store reads and writes is the same
    expect(ds.getNode("parent")).toEqual(work)
    await ds.ready()
    expect(ds.inspect().value("parent")).toEqual(work)
    expect(ds.inspect().value("data")).toEqual(ds.getNode("data"))
    ds.close()
  })

  it("changes `version` when a read encodes new record structures", async () => {
    const ds = new LogFileDataStore({ dir: tmpDir() })
    await ds.load()
    ds.setNode(node("a", "Post"))
    await ds.ready()
    const work = ds.getNodeForUpdate("a")!
    work.extra = { deep: { shape: 1, other: "x" } }
    ds.setNode(work)
    const before = ds.inspect()
    ds.inspect().value("a")
    expect(ds.inspect()).toMatchObject({ version: before.version, structures: before.structures })
    // (getNode encodes the changed working copy: its new shapes are new structures)
    ds.getNode("a")
    const after = ds.inspect()
    expect(after.structures).toBeGreaterThan(before.structures)
    expect(after.version).toBeGreaterThan(before.version)
    ds.close()
  })

  it("reports a read-only view without a data file", () => {
    const ds = new LogFileDataStore({ dir: tmpDir() })
    const view = ds.inspect()
    expect(view).toMatchObject({ dataId: null, snapshotId: null, fileEnd: 0, pendingWrites: 0 })
    expect([...view.ids()]).toEqual([])
  })
})

describe("the little-gatsby Vite plugin api", () => {
  it("gives the datastore of the process", () => {
    const plugin = littleGatsbyVitePlugin({
      command: "develop",
      buildHash: "x",
      devSSR: false,
      getStaticQueryResult: () => undefined,
    })
    const api = (plugin as { api?: any }).api
    expect(api.apiVersion).toBe(1)
    const previous = getDataStore()
    const ds = new LogFileDataStore({ dir: tmpDir() })
    setDataStore(ds)
    try {
      expect(api.getDataStore()).toBe(ds)
    } finally {
      setDataStore(previous)
    }
  })
})
