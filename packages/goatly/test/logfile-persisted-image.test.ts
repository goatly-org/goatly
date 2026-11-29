import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { LogFileDataStore, type StoreImage } from "../src/node/datastore/logfile"
import type { Node } from "../src/node/types"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-logfile-image-"))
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
    expect(image.segments).toHaveLength(1)
    const size = fs.statSync(image.segments[0]!.path).size
    for (const address of post.addresses) expect(Math.floor(address / 65536)).toBeLessThan(size)
    await ds.persist()
    ds.deleteNode(node("n0", "t0"))
    ds.setNode(node("n5", "t5"))
    expect(ds.persistedImage()).toBeUndefined()
    expect(ds.liveImage()!.types.find((t) => t.name === "Post")!.addresses.length).toBe(5)
  })
})

/** the id and type index of the record at `address`, read through the image's own segments */
function recordAt(fds: Map<string, number>, image: StoreImage, address: number) {
  const offset = Math.floor(address / 65536)
  const segment = image.segments.find((s) => offset >= s.base && offset < s.base + s.length)
  if (!segment) throw new Error(`no segment for ${offset}`)
  const header = Buffer.alloc(20)
  fs.readSync(fds.get(segment.path)!, header, 0, 20, offset - segment.base)
  const size = 20 + header.readUInt32LE(8) + header.readUInt32LE(12) + header.readUInt32LE(16)
  const total = size + header.readUInt32LE(0)
  // (a record never crosses a segment)
  expect(offset + total).toBeLessThanOrEqual(segment.base + segment.length)
  const id = Buffer.alloc(header.readUInt32LE(8))
  fs.readSync(fds.get(segment.path)!, id, 0, id.length, offset - segment.base + 20)
  return { id: id.toString(), typeIndex: header.readUInt32LE(4) }
}

/** every address of the image points at its node's record (ids in list order) */
function checkImage(image: StoreImage, fds: Map<string, number>, ids: Record<string, string[]>) {
  for (const type of image.types) {
    const got = [...type.addresses].map((a) => {
      const r = recordAt(fds, image, a)
      expect(r.typeIndex).toBe(type.index)
      return r.id
    })
    expect(got).toEqual(ids[type.name])
  }
}

/** the image's files, opened now (as the WASM host does) */
const openAll = (image: StoreImage) =>
  new Map(image.segments.map((s) => [s.path, fs.openSync(s.path, "r")] as const))
const closeAll = (fds: Map<string, number>) => {
  for (const fd of fds.values()) fs.closeSync(fd)
}

describe("the images of a segmented store", () => {
  /** a segmented store whose segments are closed at `cap` bytes */
  const capped = (dir: string, cap: number) => {
    const ds = new LogFileDataStore({ dir, segmented: true })
    ;(ds as any).segmentMax = cap
    return ds
  }
  /** sets a node and flushes it (a flush appends a batch: the next one after the cap starts a new
   * segment) */
  const put = (ds: LogFileDataStore, i: number, title: string) => {
    ds.setNode(node(`n${i}`, title))
    ds.liveImage()
  }
  const ids = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, i) => `n${from + i}`)

  it("lists the segments by base with their lengths, and every address maps into one", async () => {
    const dir = tmpDir()
    let ds = capped(dir, 200)
    await ds.load()
    for (let i = 0; i < 20; i++) put(ds, i, `t${i}`)
    await ds.persist()
    // (a second run: segments of its own after the first run's)
    ds = capped(dir, 200)
    await ds.load()
    for (let i = 20; i < 30; i++) put(ds, i, `t${i}`)
    await ds.persist()
    const image = ds.persistedImage()!
    expect(image.segments.length).toBeGreaterThan(3)
    let end = 0
    for (const s of image.segments) {
      expect(s.base).toBeGreaterThanOrEqual(end)
      expect(s.length).toBeGreaterThan(0)
      expect(fs.statSync(s.path).size).toBeGreaterThanOrEqual(s.length)
      end = s.base + s.length
    }
    const fds = openAll(image)
    try {
      checkImage(image, fds, { Post: ids(0, 30) })
    } finally {
      closeAll(fds)
    }
  })

  it("keeps the bases and lengths it was taken with: appends, compaction and rebase change the store's", async () => {
    const dir = tmpDir()
    let ds = capped(dir, 200)
    await ds.load()
    for (let i = 0; i < 20; i++) put(ds, i, `t${i}`)
    await ds.persist()
    ds = capped(dir, 200)
    await ds.load()
    // (most of the first run's records superseded: their segments are compacted by persist())
    for (let i = 0; i < 18; i++) put(ds, i, `CHANGED-${i}`)
    const live = ds.liveImage()!
    // (the current segment's length is the one after the flush: later appends are not in it)
    const fds = openAll(live)
    const before = live.segments.map((s) => ({ ...s }))
    try {
      await ds.persist()
      for (let i = 30; i < 40; i++) put(ds, i, `t${i}`)
      // compacts and rebases (every base packed again), deletes the compacted segment files
      ;(ds as any).rebaseAt = 1
      for (let i = 0; i < 20; i++) put(ds, i, `AGAIN-${i}`)
      await ds.persist()
      const now = ds.persistedImage()!
      expect(now.segments.map((s) => s.base)).not.toEqual(before.map((s) => s.base))
      expect(live.segments).toEqual(before)
      // (files of the old image were deleted: still read through the descriptors opened before)
      expect(live.segments.some((s) => !fs.existsSync(s.path))).toBe(true)
      checkImage(live, fds, { Post: ids(0, 20) })
      const fdsNow = openAll(now)
      try {
        checkImage(now, fdsNow, { Post: [...ids(0, 20), ...ids(30, 40)] })
      } finally {
        closeAll(fdsNow)
      }
    } finally {
      closeAll(fds)
    }
  })
})
