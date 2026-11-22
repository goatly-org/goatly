import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { LogFileDataStore } from "../../little-gatsby/src/node/datastore/logfile"
import type { DataStore } from "little-gatsby/node"
import { createHandlers, type DatastoreHandlers } from "../src/handlers"

/** the handlers over a store of the sources (typed as the public DataStore) */
const handlers = (store: object) => createHandlers(() => store as DataStore)

// 300k small nodes: every handler answers within a generous budget (the panel calls them on every
// change of the store while develop runs)

const COUNT = 300_000
const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-devtools-scale-"))
let ds: LogFileDataStore
let h: DatastoreHandlers

beforeAll(async () => {
  ds = new LogFileDataStore({ dir: path.join(root, "store") })
  await ds.load()
  for (let i = 0; i < COUNT; i++)
    ds.setNode({
      id: `node-${i}`,
      parent: null,
      children: [],
      internal: { type: i % 3 ? "Thing" : "Other", contentDigest: `d${i}` },
      i,
    })
  await ds.ready()
  // some pending writes
  for (let i = 0; i < 10; i++)
    ds.setNode({
      id: `node-${i * 1000}`,
      parent: null,
      children: [],
      internal: { type: (i * 1000) % 3 ? "Thing" : "Other", contentDigest: `u${i}` },
      updated: true,
    })
  h = handlers(ds)
})
afterAll(() => {
  ds?.close()
  fs.rmSync(root, { recursive: true, force: true })
})

function timed<T>(budgetMs: number, fn: () => T): T {
  const start = performance.now()
  const result = fn()
  const ms = performance.now() - start
  expect(ms, `took ${ms.toFixed(0)} ms`).toBeLessThan(budgetMs)
  return result
}

describe(`handlers with ${COUNT.toLocaleString("en")} nodes`, () => {
  it("summarizes the store", () => {
    const s = timed(500, () => h.summary())
    expect(s.nodes).toBe(COUNT)
    expect(s.types.map((t) => t.count)).toEqual([COUNT / 3, (COUNT / 3) * 2])
    expect(s.logfile!.pendingWrites).toBe(10)
  })

  it("pages through all nodes and a type", () => {
    const first = timed(1500, () => h.nodes({ limit: 500 }))
    expect(first.total).toBe(COUNT)
    expect(first.rows[499]!.id).toBe("node-499")
    // (the filtered ids are cached for this version)
    const last = timed(250, () => h.nodes({ offset: COUNT - 500, limit: 500 }))
    expect(last.rows.at(-1)!.id).toBe(`node-${COUNT - 1}`)
    const things = timed(1500, () => h.nodes({ type: "Thing", offset: 199_900, limit: 500 }))
    expect(things).toMatchObject({ total: 200_000 })
    expect(things.rows).toHaveLength(100)
  })

  it("searches ids", () => {
    const page = timed(1500, () => h.nodes({ search: "NODE-12345" }))
    expect(page.rows.map((r) => r.id)).toEqual([
      "node-12345",
      "node-123450",
      "node-123451",
      "node-123452",
      "node-123453",
      "node-123454",
      "node-123455",
      "node-123456",
      "node-123457",
      "node-123458",
      "node-123459",
    ])
  })

  it("filters by status", () => {
    const pending = timed(5000, () => h.nodes({ status: "pending" }))
    expect(pending.total).toBe(10)
    expect(pending.rows.every((r) => r.pending)).toBe(true)
    const written = timed(5000, () => h.nodes({ status: "written", type: "Thing", limit: 10 }))
    // (6 of the 10 pending updates are Things)
    expect(written.total).toBe(200_000 - 6)
  })

  it("describes a node and its value", () => {
    const detail = timed(100, () => h.node({ id: `node-${COUNT - 1}` }))!
    expect(detail.record!.pending).toBe(false)
    expect(timed(100, () => h.nodeJson({ id: "node-1000" }))!.json).toContain('"updated": true')
  })
})
