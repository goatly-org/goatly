import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { LogFileDataStore } from "../src/node/datastore/logfile"
import type { Node } from "../src/node/types"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-logfile-image-"))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
let n = 0
const tmpDir = () => path.join(root, `store-${++n}`)

function node(id: string, title: string): Node {
  return {
    id,
    parent: null,
    children: [],
    internal: { type: "Post", contentDigest: `d-${id}-${title}` },
    title,
  }
}

const count = (ds: LogFileDataStore) =>
  ds.persistedImage()?.types.find((t) => t.name === "Post")?.addresses.length

// The WASM data side builds its store from persistedImage() while the query workers load the
// persisted index: the two must describe the same nodes. In the main thread it reads liveImage():
// the nodes as they are, nothing persisted.
describe("LogFileDataStore.persistedImage()", () => {
  it("describes the persisted nodes", async () => {
    const ds = new LogFileDataStore({ dir: tmpDir() })
    await ds.load()
    for (let i = 0; i < 5; i++) ds.setNode(node(`n${i}`, `t${i}`))
    expect(ds.persistedImage()).toBeUndefined()
    await ds.persist()
    expect(count(ds)).toBe(5)
  })

  it("is undefined after changes made while persist() was writing", async () => {
    const ds = new LogFileDataStore({ dir: tmpDir() })
    await ds.load()
    for (let i = 0; i < 5; i++) ds.setNode(node(`n${i}`, `t${i}`))
    await ds.persist()
    ds.setNode(node("n5", "t5"))
    const writing = ds.persist()
    // (a delete never goes through pending; a read flushes pending writes)
    ds.deleteNode(node("n0", "t0"))
    ds.setNode(node("n1", "CHANGED"))
    ds.getNodesByType("Post")
    await writing
    expect(ds.persistedImage()).toBeUndefined()
    await ds.persist()
    expect(count(ds)).toBe(5)
  })
})

describe("LogFileDataStore.liveImage()", () => {
  it("describes the nodes as they are, with buffered writes in the data file", async () => {
    const ds = new LogFileDataStore({ dir: tmpDir() })
    await ds.load()
    for (let i = 0; i < 5; i++) ds.setNode(node(`n${i}`, `t${i}`))
    const image = ds.liveImage()!
    const post = image.types.find((t) => t.name === "Post")!
    expect(post.addresses.length).toBe(5)
    // (every address points into the data file as it is: no record is pending)
    const size = fs.statSync(image.dataPath).size
    for (const address of post.addresses) expect(Math.floor(address / 65536)).toBeLessThan(size)
    await ds.persist()
    ds.deleteNode(node("n0", "t0"))
    ds.setNode(node("n5", "t5"))
    expect(ds.persistedImage()).toBeUndefined()
    expect(ds.liveImage()!.types.find((t) => t.name === "Post")!.addresses.length).toBe(5)
  })
})
