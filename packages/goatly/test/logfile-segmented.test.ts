import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Worker } from "node:worker_threads"
import { Packr } from "msgpackr"
import { afterAll, describe, expect, it, vi } from "vitest"
import { LogFileDataStore, logFileDataStore } from "../src/node/datastore/logfile"
import { recordSize } from "../src/node/datastore/logfile/record"
import type { Node } from "../src/node/types"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-logfile-segmented-"))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
let n = 0
const tmpDir = () => path.join(root, `store-${++n}`)
const open = (dir: string, cacheSize?: number) =>
  new LogFileDataStore({ dir, segmented: true, cacheSize })
/** a store whose segments are closed at `cap` bytes */
function capped(dir: string, cap: number, cacheSize?: number) {
  const ds = open(dir, cacheSize)
  ;(ds as any).segmentMax = cap
  return ds
}
const segmentFiles = (dir: string) =>
  fs
    .readdirSync(dir)
    .filter((f) => f.startsWith("segment-"))
    .sort()
const logFiles = (dir: string) =>
  fs
    .readdirSync(dir)
    .filter((f) => f.startsWith("index-log"))
    .sort()

function node(id: string, type: string, data: Record<string, unknown> = {}): Node {
  return { id, parent: null, children: [], internal: { type, contentDigest: id }, ...data }
}

/** what a layer diff sees of each file: any write (even of the same bytes) changes ctime */
function files(dir: string) {
  const result = new Map<string, string>()
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name)
    const stat = fs.statSync(file)
    const hash = createHash("sha1").update(fs.readFileSync(file)).digest("hex")
    result.set(name, `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${hash}`)
  }
  return result
}

/** files of `before` that are still there are unchanged; returns the new and the deleted ones */
function diff(before: Map<string, string>, dir: string) {
  const after = files(dir)
  for (const [name, state] of before)
    if (after.has(name)) expect([name, after.get(name)]).toEqual([name, state])
  return {
    added: [...after.keys()].filter((name) => !before.has(name)).sort(),
    deleted: [...before.keys()].filter((name) => !after.has(name)).sort(),
  }
}

const state = (ds: LogFileDataStore) =>
  ds
    .getNodes()
    .map((x) => [x.id, x.internal.type, x.v, ds.getNodeParent(x.id), ds.getNodeDigest(x.id)])

describe("LogFileDataStore, segmented (the partitioned cache layout)", () => {
  it("round trips nodes in segment files, which the single-file mode does not restore", async () => {
    const dir = tmpDir()
    const ds = open(dir)
    expect(await ds.load()).toBe(false)
    for (let i = 0; i < 2500; i++)
      ds.setNode({
        ...node(`n${i}`, i % 2 ? "Odd" : "Even", { i, date: new Date(i) }),
        parent: i > 0 ? `n${i - 1}` : null,
        internal: { type: i % 2 ? "Odd" : "Even", contentDigest: `d${i}`, counter: i },
      })
    await ds.persist()
    ds.close()
    expect(segmentFiles(dir)).toHaveLength(1)
    expect(fs.readdirSync(dir).sort()).toEqual(["index", segmentFiles(dir)[0]])
    const restored = open(dir)
    expect(await restored.load()).toBe(true)
    expect(restored.countNodes("Odd")).toBe(1250)
    expect(restored.getNode("n1234")).toMatchObject({ i: 1234, date: new Date(1234) })
    expect(restored.getNodeIdsByType("Even").slice(0, 3)).toEqual(["n0", "n2", "n4"])
    expect([...restored.iterateNodes()].map((x) => x.i)).toEqual(
      Array.from({ length: 2500 }, (_, i) => i),
    )
    expect(restored.getNodeParent("n7")).toBe("n6")
    expect(restored.getNodeDigest("n7")).toBe("d7")
    expect(restored.getMaxNodeCounter()).toBe(2499)
    restored.close()
    // the other mode's files are not restored (load() false: the caches are deleted upstream)
    const single = new LogFileDataStore({ dir })
    expect(await single.load()).toBe(false)
    single.close()
    const other = tmpDir()
    const plain = new LogFileDataStore({ dir: other })
    plain.setNode(node("a", "T"))
    await plain.persist()
    plain.close()
    expect(await open(other).load()).toBe(false)
  })

  it("logFileDataStore() is segmented with the partitioned layout", async () => {
    const dir = tmpDir()
    const ds = logFileDataStore({ dir })({ cacheDir: root, cacheLayout: "partitioned" })
    ds.setNode(node("a", "T"))
    await ds.persist()
    ds.close()
    expect(segmentFiles(dir)).toHaveLength(1)
    const single = logFileDataStore({ dir: tmpDir() })({ cacheDir: root, cacheLayout: "single" })
    expect((single as any).segmented).toBe(false)
  })

  it("never modifies the files of earlier persists: new segments and index log files", async () => {
    const dir = tmpDir()
    const model = new Map<string, number>()
    const first = open(dir)
    await first.load()
    for (let i = 0; i < 3000; i++) {
      first.setNode(node(`n${i}`, "T", { v: 0, body: "x".repeat(200) }))
      model.set(`n${i}`, 0)
    }
    await first.persist()
    first.close()
    for (let run = 1; run <= 8; run++) {
      const before = files(dir)
      const ds = open(dir, 50)
      expect(await ds.load()).toBe(true)
      // a few updates (of nodes of earlier segments and of the last run), a delete, a new node
      for (const i of [run, run * 7, 2999 - run]) {
        ds.setNode(node(`n${i}`, "T", { v: run, body: "x".repeat(200) }))
        model.set(`n${i}`, run)
      }
      ds.deleteNode(node(`n${100 + run}`, "T"))
      model.delete(`n${100 + run}`)
      ds.setNode(node(`new${run}`, "T", { v: run }))
      model.set(`new${run}`, run)
      await ds.persist()
      ds.close()
      const { added, deleted } = diff(before, dir)
      // one segment and one index log file per run, nothing deleted (no segment is mostly garbage)
      expect(added).toHaveLength(2)
      expect(added.filter((f) => f.startsWith("segment-"))).toHaveLength(1)
      expect(added.filter((f) => f.startsWith("index-log-"))).toHaveLength(1)
      expect(deleted).toEqual([])
    }
    expect(segmentFiles(dir)).toHaveLength(9)
    const restored = open(dir)
    await restored.load()
    // (updates keep their position in the insertion order, new nodes are appended)
    expect(restored.getNodes().map((x) => [x.id, x.v])).toEqual([...model])
    restored.close()
  })

  it("persists nothing when nothing changed (also after a load in a new run)", async () => {
    const dir = tmpDir()
    const ds = open(dir)
    for (let i = 0; i < 100; i++) ds.setNode(node(`n${i}`, "T", { i }))
    await ds.persist()
    ds.setNode(node("n1", "T", { i: -1 }))
    await ds.persist()
    const before = files(dir)
    await new Promise((r) => setTimeout(r, 20))
    await ds.persist()
    ds.close()
    expect(diff(before, dir)).toEqual({ added: [], deleted: [] })
    const next = open(dir)
    expect(await next.load()).toBe(true)
    // (reads only: no file is opened for writing)
    next.getNodes()
    await next.persist()
    next.close()
    expect(diff(before, dir)).toEqual({ added: [], deleted: [] })
  })

  it("updates, deletes, recreates and retypes nodes across segments, in insertion order", async () => {
    const dir = tmpDir()
    const runs: Array<(ds: LogFileDataStore) => void> = [
      (ds) => {
        for (const id of ["a", "b", "c", "d", "e"]) ds.setNode(node(id, "T", { v: 0 }))
      },
      (ds) => {
        ds.setNode({ ...node("c", "T", { v: 1 }), parent: "a" })
        ds.setNode(node("n", "T", { v: 1 }))
        ds.deleteNode(node("d", "T"))
        ds.deleteNode(node("b", "T"))
        ds.setNode(node("b", "T", { v: 1 }))
        ds.setNode(node("a", "U", { v: 1 }), node("a", "T"))
      },
      (ds) => {
        ds.setNode({ ...node("n", "T", { v: 2 }), parent: "c" })
        ds.setNode({
          ...node("m", "U", { v: 2 }),
          internal: { type: "U", contentDigest: "m!", counter: 42 },
        })
        ds.deleteNode(node("e", "T"))
        ds.setNode(node("e", "T", { v: 2 }))
        ds.deleteNode(node("c", "T"))
      },
    ]
    // the same changes in one store that persists after each run and in new instances per run
    const same = open(tmpDir())
    for (const run of runs) {
      run(same)
      await same.persist()
      const ds = open(dir)
      await ds.load()
      run(ds)
      await ds.persist()
      ds.close()
    }
    const expected = state(same)
    expect(expected.map(([id]) => id)).toEqual(["n", "b", "a", "m", "e"])
    expect(same.getNodeIdsByType("U")).toEqual(["a", "m"])
    same.close()
    const restored = open(dir)
    await restored.load()
    expect(state(restored)).toEqual(expected)
    expect(restored.getMaxNodeCounter()).toBe(42)
    expect(restored.getNodeIdsByType("T")).toEqual(["n", "b", "e"])
    restored.close()
  })

  it("compacts a segment that is mostly garbage into the current one and deletes it", async () => {
    const dir = tmpDir()
    const body = "x".repeat(1000)
    const first = open(dir)
    for (let i = 0; i < 100; i++) first.setNode(node(`n${i}`, "T", { i, r: 0, body }))
    await first.persist()
    first.close()
    const [initial] = segmentFiles(dir)
    // run 2: a small segment, run 3 supersedes 60 of the first segment's records
    const second = open(dir)
    await second.load()
    second.setNode(node("s", "S", { body }))
    await second.persist()
    second.close()
    const smallSegment = segmentFiles(dir).find((f) => f !== initial)!
    const before = files(dir)
    const third = open(dir, 1)
    await third.load()
    for (let i = 0; i < 60; i++) third.setNode(node(`n${i}`, "T", { i, r: 3, body }))
    await third.persist()
    const segments = (third as any).segments as Array<{ id: string; live: number; size: number }>
    expect(segments.map((s) => `segment-${s.id}`)).not.toContain(initial)
    expect(segments.every((s) => s.live === s.size)).toBe(true)
    // reads after the compaction come from the new segment
    expect([...third.iterateNodesByType("T")].map((x) => [x.i, x.r])).toEqual(
      Array.from({ length: 100 }, (_, i) => [i, i < 60 ? 3 : 0]),
    )
    third.close()
    const { added, deleted } = diff(before, dir)
    expect(deleted).toEqual([initial])
    expect(added.filter((f) => f.startsWith("segment-"))).toHaveLength(1)
    expect(segmentFiles(dir)).toContain(smallSegment)
    const restored = open(dir, 1)
    await restored.load()
    expect(restored.getNodeIdsByType("T")).toEqual(Array.from({ length: 100 }, (_, i) => `n${i}`))
    expect(restored.getNode("n70")).toMatchObject({ i: 70, r: 0 })
    expect(restored.getNode("n7")).toMatchObject({ i: 7, r: 3 })
    expect(restored.getNode("s")).toMatchObject({ body })
    restored.close()
  })

  it("drops a segment whose records are all superseded without copying anything", async () => {
    const dir = tmpDir()
    const first = open(dir)
    for (let i = 0; i < 10; i++) first.setNode(node(`n${i}`, "T", { i }))
    await first.persist()
    first.close()
    const second = open(dir)
    await second.load()
    for (let i = 0; i < 10; i++) second.deleteNode(node(`n${i}`, "T"))
    second.setNode(node("x", "T"))
    await second.persist()
    second.close()
    expect(segmentFiles(dir)).toHaveLength(1)
    const third = open(dir)
    await third.load()
    third.deleteNode(node("x", "T"))
    await third.persist()
    third.close()
    // (no live records: no segment, no data written)
    expect(segmentFiles(dir)).toHaveLength(0)
    const last = open(dir)
    expect(await last.load()).toBe(false)
    last.setNode(node("y", "T", { v: 1 }))
    await last.persist()
    last.close()
    const restored = open(dir)
    await restored.load()
    expect(restored.getNodes().map((x) => x.id)).toEqual(["y"])
    restored.close()
  })

  it("merges the smallest segments when one per run accumulates", async () => {
    const dir = tmpDir()
    const first = open(dir)
    for (let i = 0; i < 1000; i++) first.setNode(node(`n${i}`, "T", { i, body: "x".repeat(100) }))
    await first.persist()
    first.close()
    for (let run = 1; run <= 70; run++) {
      const ds = open(dir)
      await ds.load()
      ds.setNode(node(`r${run}`, "R", { run }))
      await ds.persist()
      ds.close()
      expect(segmentFiles(dir).length).toBeLessThanOrEqual(66)
    }
    expect(segmentFiles(dir).length).toBeLessThan(64)
    const restored = open(dir, 1)
    await restored.load()
    expect(restored.getNodeIdsByType("R")).toEqual(
      Array.from({ length: 70 }, (_, i) => `r${i + 1}`),
    )
    expect([...restored.iterateNodesByType("R")].map((x) => x.run)).toEqual(
      Array.from({ length: 70 }, (_, i) => i + 1),
    )
    expect(restored.countNodes("T")).toBe(1000)
    restored.close()
  })

  it("caps segments: a write larger than the cap fills several, read across them", async () => {
    const dir = tmpDir()
    const cap = 1024 * 1024
    const ds = capped(dir, cap)
    for (let i = 0; i < 20_000; i++) ds.setNode(node(`n${i}`, "T", { i, body: "x".repeat(200) }))
    await ds.persist()
    const segments = (ds as any).segments as Array<{ length: number }>
    expect(segments.length).toBeGreaterThan(3)
    // (closed after the append that reaches the cap: at most one write batch over it)
    for (const s of segments.slice(0, -1)) expect(s.length).toBeGreaterThanOrEqual(cap)
    for (const s of segments) expect(s.length).toBeLessThan(cap + 512 * 1024)
    expect(ds.getNode("n0")).toMatchObject({ i: 0 })
    ds.close()
    expect(segmentFiles(dir)).toHaveLength(segments.length)
    const restored = capped(dir, cap, 1)
    expect(await restored.load()).toBe(true)
    expect([...restored.iterateNodes()].map((x) => x.i)).toEqual(
      Array.from({ length: 20_000 }, (_, i) => i),
    )
    expect(restored.getNode("n19999")).toMatchObject({ i: 19_999 })
    // a run appends to a new segment, also after one that is not full
    restored.setNode(node("late", "T", { i: -1 }))
    await restored.persist()
    restored.close()
    expect(segmentFiles(dir)).toHaveLength(segments.length + 1)
  })

  it("writes a flush larger than the write buffer across segments", async () => {
    const dir = tmpDir()
    const cap = 1024 * 1024
    // (the write buffer has 1 MB: one flush of records larger than it and of many small ones)
    const sizes = [700_000, 400_000, 5, 1_500_000, 2_500_000, 10, 900_000]
    for (let i = 0; i < 400; i++) sizes.push(10_000 + i)
    const ds = capped(dir, cap, 1)
    for (const [i, size] of sizes.entries())
      ds.setNode(node(`n${i}`, "T", { body: String(i % 10).repeat(size), rev: 0 }))
    // (a changed working copy: encoded during the flush)
    ds.getNodeForUpdate("n1")!.rev = 1
    await ds.persist()
    // (each write buffer is its own append: the cap closes segments within a flush too)
    const segments = (ds as any).segments as Array<{ length: number }>
    expect(segments.length).toBeGreaterThan(3)
    expect(ds.getNode("n4")!.body).toHaveLength(2_500_000)
    ds.close()
    const restored = capped(dir, cap, 1)
    expect(await restored.load()).toBe(true)
    expect([...restored.iterateNodes()].map((x) => x.id)).toEqual(sizes.map((_, i) => `n${i}`))
    sizes.forEach((size, i) =>
      expect(restored.getNode(`n${i}`)!.body).toBe(String(i % 10).repeat(size)),
    )
    expect(restored.getNode("n1")!.rev).toBe(1)
    restored.close()
  })

  it("copies at most twice the cap per persist when it compacts, and the rest later", async () => {
    const dir = tmpDir()
    const cap = 1024 * 1024
    const first = capped(dir, cap)
    for (let i = 0; i < 40_000; i++) first.setNode(node(`n${i}`, "T", { i, body: "x".repeat(200) }))
    await first.persist()
    first.close()
    const initial = segmentFiles(dir)
    expect(initial.length).toBeGreaterThan(6)
    // 60% of every segment's records deleted: all are compacted, their live bytes exceed the budget
    const model = new Set(Array.from({ length: 40_000 }, (_, i) => `n${i}`))
    const second = capped(dir, cap)
    await second.load()
    for (let i = 0; i < 40_000; i++)
      if (i % 5 < 3) {
        second.deleteNode(node(`n${i}`, "T"))
        model.delete(`n${i}`)
      }
    const written = async (persist: () => Promise<void>) => {
      const before = new Set(segmentFiles(dir))
      await persist()
      return segmentFiles(dir)
        .filter((f) => !before.has(f))
        .reduce((sum, f) => sum + fs.statSync(path.join(dir, f)).size, 0)
    }
    expect(await written(() => second.persist())).toBeLessThanOrEqual(2 * cap)
    second.close()
    const left = () => segmentFiles(dir).filter((f) => initial.includes(f)).length
    let remaining = left()
    expect(remaining).toBeGreaterThan(0)
    expect(remaining).toBeLessThan(initial.length)
    for (let run = 0; remaining > 0; run++) {
      expect(run).toBeLessThan(initial.length)
      const ds = capped(dir, cap)
      await ds.load()
      ds.setNode(node(`r${run}`, "R"))
      // (plus the one new record)
      expect(await written(() => ds.persist())).toBeLessThanOrEqual(2 * cap + 1024)
      ds.close()
      expect(left()).toBeLessThan(remaining)
      remaining = left()
    }
    const restored = capped(dir, cap, 1)
    await restored.load()
    expect(restored.getNodeIdsByType("T")).toEqual([...model])
    expect([...restored.iterateNodesByType("T")].map((x) => `n${x.i}`)).toEqual([...model])
    restored.close()
  })

  it("does not merge full segments, however many there are", async () => {
    const dir = tmpDir()
    const cap = 16 * 1024
    const first = capped(dir, cap)
    // (one persist of 20 KB per segment: 70 full segments)
    for (let batch = 0; batch < 70; batch++) {
      for (let i = 0; i < 20; i++)
        first.setNode(node(`n${batch}-${i}`, "T", { body: "x".repeat(1000) }))
      await first.persist()
    }
    first.close()
    expect(segmentFiles(dir)).toHaveLength(70)
    const before = files(dir)
    const ds = capped(dir, cap)
    await ds.load()
    ds.setNode(node("late", "T"))
    await ds.persist()
    ds.close()
    const { added, deleted } = diff(before, dir)
    expect(deleted).toEqual([])
    expect(added.filter((f) => f.startsWith("segment-"))).toHaveLength(1)
  })

  it("keeps the last persisted nodes after a run that wrote and did not persist", async () => {
    const dir = tmpDir()
    const ds = open(dir)
    for (let i = 0; i < 10; i++) ds.setNode(node(`n${i}`, "T", { i }))
    await ds.persist()
    ds.close()
    const before = files(dir)
    // the next run writes (more than one flush) and is killed before it persists
    const killed = open(dir)
    await killed.load()
    for (let i = 10; i < 2500; i++) killed.setNode(node(`n${i}`, "T", { i }))
    killed.setNode(node("n3", "T", { i: -3 }))
    killed.deleteNode(node("n0", "T"))
    await killed.ready()
    const orphan = diff(before, dir).added
    expect(orphan).toHaveLength(1)
    const next = open(dir)
    expect(await next.load()).toBe(true)
    expect(next.getNodeIdsByType("T")).toEqual(Array.from({ length: 10 }, (_, i) => `n${i}`))
    expect(next.getNode("n3")!.i).toBe(3)
    next.setNode(node("n10", "T", { i: 10 }))
    await next.persist()
    next.close()
    killed.close()
    // the files of the persisted run are unchanged, the unfinished run's segment is deleted
    const { added, deleted } = diff(before, dir)
    expect(deleted).toEqual([])
    expect(added).not.toContain(orphan[0])
    expect(fs.existsSync(path.join(dir, orphan[0]!))).toBe(false)
    const last = open(dir)
    await last.load()
    expect(last.getNodeIdsByType("T")).toHaveLength(11)
    expect(last.getNode("n10")!.i).toBe(10)
    last.close()
  })

  it("ignores bytes a run wrote after its last persist without truncating its segment", async () => {
    const dir = tmpDir()
    const ds = open(dir)
    for (let i = 0; i < 10; i++) ds.setNode(node(`n${i}`, "T", { i }))
    await ds.persist()
    // (develop: writes after the last persist, then the process is killed)
    for (let i = 0; i < 10; i++) ds.setNode(node(`n${i}`, "T", { i: -i, pad: "x".repeat(500) }))
    await ds.ready()
    const [segment] = segmentFiles(dir)
    const before = files(dir)
    const next = open(dir)
    expect(await next.load()).toBe(true)
    expect(next.getNode("n5")!.i).toBe(5)
    next.setNode(node("n5", "T", { i: 50 }))
    await next.persist()
    next.close()
    ds.close()
    // the unpersisted tail counts as garbage: the segment is compacted, not truncated
    const { deleted } = diff(before, dir)
    expect(deleted).toEqual([segment])
    const last = open(dir)
    await last.load()
    expect(last.getNodes().map((x) => x.i)).toEqual([0, 1, 2, 3, 4, 50, 6, 7, 8, 9])
    last.close()
  })

  it("replays index log files up to one that is torn, and continues from there", async () => {
    const dir = tmpDir()
    const ds = open(dir)
    for (let i = 0; i < 10; i++) ds.setNode(node(`n${i}`, "T", { i }))
    await ds.persist()
    for (const i of [1, 2, 3]) {
      ds.setNode(node(`n${i}`, "T", { i: -i }))
      await ds.persist()
    }
    ds.close()
    const logs = logFiles(dir)
    expect(logs).toHaveLength(3)
    // e.g. a machine crash before the second file reached the disk
    fs.truncateSync(path.join(dir, logs[1]!), 9)
    const next = open(dir)
    expect(await next.load()).toBe(true)
    expect([1, 2, 3].map((i) => next.getNode(`n${i}`)!.i)).toEqual([-1, 2, 3])
    // (the torn file and the ones after it are removed: the next files take their numbers)
    expect(logFiles(dir)).toEqual([logs[0]])
    next.setNode(node("n4", "T", { i: -4 }))
    await next.persist()
    next.close()
    expect(logFiles(dir)).toHaveLength(2)
    const last = open(dir)
    await last.load()
    expect([1, 2, 3, 4].map((i) => last.getNode(`n${i}`)!.i)).toEqual([-1, 2, 3, -4])
    last.close()
    // an empty or foreign file is ignored too
    fs.writeFileSync(path.join(dir, logFiles(dir)[1]!), "")
    const again = open(dir)
    await again.load()
    expect(again.getNode("n4")!.i).toBe(4)
    again.close()
  })

  it("writes a new snapshot when the log gets long and removes the old log files", async () => {
    const dir = tmpDir()
    const ds = open(dir)
    for (let i = 0; i < 1000; i++) ds.setNode(node(`n${i}`, "T", { i, r: 0 }))
    await ds.persist()
    const index = fs.statSync(path.join(dir, "index")).ctimeMs
    for (let r = 1; r <= 3; r++) {
      for (let k = 0; k < 4000; k++) ds.setNode(node(`x${k}`, "T", { i: k, r }))
      await ds.persist()
      // 4,000 and 8,000 entries are logged, the third persist would make 12,000: a new snapshot
      expect(logFiles(dir)).toHaveLength(r < 3 ? r : 0)
    }
    expect(fs.statSync(path.join(dir, "index")).ctimeMs).not.toBe(index)
    ds.setNode(node("x0", "T", { r: 4 }))
    await ds.persist()
    ds.close()
    expect(logFiles(dir)).toHaveLength(1)
    expect(logFiles(dir)[0]).toMatch(/^index-log-000001-/)
    const restored = open(dir)
    await restored.load()
    expect(restored.countNodes("T")).toBe(5000)
    expect(restored.getNode("x3999")).toMatchObject({ r: 3 })
    expect(restored.getNode("x0")).toMatchObject({ r: 4 })
    restored.close()
  })

  it("writes a snapshot after an index log write that failed", async () => {
    const dir = tmpDir()
    const ds = open(dir)
    for (let i = 0; i < 10; i++) ds.setNode(node(`n${i}`, "T", { v: 0 }))
    await ds.persist()
    ds.setNode(node("a", "T", { v: 1 }))
    const write = vi.spyOn(fs.promises, "writeFile").mockRejectedValueOnce(new Error("disk full"))
    const writing = ds.persist()
    ds.setNode(node("late", "T", { v: 1 }))
    await expect(writing).rejects.toThrow("disk full")
    write.mockRestore()
    ds.deleteNode(ds.getNode("n3")!)
    await ds.persist()
    ds.close()
    // (the snapshot replaces the log; the temporary file of the failed write is gone)
    expect(logFiles(dir)).toEqual([])
    expect(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([])
    const next = open(dir)
    expect(await next.load()).toBe(true)
    expect([next.getNode("a")?.v, next.getNode("late")?.v, next.getNode("n3")]).toEqual([
      1,
      1,
      undefined,
    ])
    expect(next.countNodes()).toBe(11)
    next.close()
  })

  it("packs the segments' bases again without rewriting a segment", async () => {
    const dir = tmpDir()
    const first = open(dir)
    for (let i = 0; i < 100; i++) first.setNode(node(`n${i}`, "T", { i }))
    await first.persist()
    first.close()
    const [initial] = segmentFiles(dir)
    const second = open(dir)
    await second.load()
    for (let i = 0; i < 10; i++) second.setNode(node(`m${i}`, "M", { i }))
    await second.persist()
    second.close()
    const kept = segmentFiles(dir).find((f) => f !== initial)!
    const before = files(dir)
    // the first segment is compacted away: the virtual offsets it covered are not used any more
    const third = open(dir, 1)
    await third.load()
    for (let i = 0; i < 100; i++) third.setNode(node(`n${i}`, "T", { i: i + 1 }))
    ;(third as any).rebaseAt = 1
    await third.persist()
    const segments = (third as any).segments as Array<{ id: string; base: number; length: number }>
    expect(segments.map((s) => [`segment-${s.id}`, s.base])).toEqual([
      [kept, 0],
      [expect.any(String), segments[0]!.length],
    ])
    expect(third.getNode("n50")).toMatchObject({ i: 51 })
    expect(third.getNode("m5")).toMatchObject({ i: 5 })
    third.setNode(node("m10", "M", { i: 10 }))
    await third.persist()
    third.close()
    // (the kept segment is unchanged, the index is a new snapshot)
    const { deleted } = diff(new Map([...before].filter(([name]) => name === kept)), dir)
    expect(deleted).toEqual([])
    expect(files(dir).get("index")).not.toBe(before.get("index"))
    const restored = open(dir, 1)
    await restored.load()
    expect(restored.getNodes().map((x) => x.i)).toEqual([
      ...Array.from({ length: 100 }, (_, i) => i + 1),
      ...Array.from({ length: 11 }, (_, i) => i),
    ])
    restored.close()
  })

  it("is read by worker threads while the main thread writes, persists and compacts", async () => {
    const dir = tmpDir()
    const ds = open(dir)
    await ds.load()
    for (let i = 0; i < 1000; i++)
      ds.setNode({ ...node(`n${i}`, "T", { i }), parent: i ? `n${i - 1}` : null })
    await ds.persist()
    ds.close()
    // (the first run's segment; picked now: segment names sort by their millisecond, then randomly)
    const [initial, ...others] = segmentFiles(dir)
    expect(others).toEqual([])
    const main = open(dir)
    await main.load()
    main.setNode(node("n1", "T", { i: -1 }))
    await main.persist()
    // (the built package – run `pnpm build` first)
    const entry = path.resolve(import.meta.dirname, "../dist/node/datastore/logfile/index.js")
    const worker = new Worker(
      `
      const { parentPort, workerData } = require("node:worker_threads")
      import(workerData.entry).then(async ({ LogFileDataStore }) => {
        const ds = new LogFileDataStore({ dir: workerData.dir, segmented: true, cacheSize: 1 })
        const loaded = await ds.load()
        const read = () => ({
          loaded, count: ds.countNodes(), n1: ds.getNode("n1").i, n999: ds.getNode("n999").i,
          late: ds.getNode("late") ?? null, parent: ds.getNodeParent("n999"),
          digest: ds.getNodeDigest("n999"), scanned: [...ds.iterateNodesByType("T")].length,
        })
        parentPort.postMessage(read())
        parentPort.once("message", () => parentPort.postMessage(read()))
      }).catch((e) => parentPort.postMessage({ error: e.stack }))`,
      { eval: true, workerData: { dir, entry } },
    )
    const next = () =>
      new Promise<any>((resolve, reject) => {
        worker.once("message", (m) => (m.error ? reject(new Error(m.error)) : resolve(m)))
        worker.once("error", reject)
      })
    try {
      const expected = {
        loaded: true,
        count: 1000,
        n1: -1,
        n999: 999,
        late: null,
        parent: "n998",
        digest: "n999",
        scanned: 1000,
      }
      expect(await next()).toEqual(expected)
      // the main thread writes on, and its compaction deletes the segment the worker reads
      for (let i = 0; i < 1000; i++) main.setNode(node(`n${i}`, "T", { i: i + 1 }))
      main.setNode(node("late", "T"))
      await main.persist()
      expect(segmentFiles(dir)).not.toContain(initial)
      worker.postMessage("read")
      expect(await next()).toEqual(expected)
    } finally {
      await worker.terminate()
      main.close()
    }
  })
})

describe("segmented logfile store: directories", () => {
  it("persists a store without records into a directory that does not exist yet", async () => {
    const dir = tmpDir()
    const store = open(dir)
    await store.persist()
    expect(fs.existsSync(path.join(dir, "index"))).toBe(true)
    store.close()
    const again = open(dir)
    expect(await again.load()).toBe(false)
    again.close()
  })
})

/** rewrites the main section of a store's index (magic, version, then length-prefixed sections) */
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

describe("segmented logfile store: read-only opens and inspect()", () => {
  /**
   * three runs in small segments: a tail the index does not cover (written after the last
   * persist), a segment of a run that did not persist, and an index log file a writer would remove
   */
  async function saved() {
    const dir = tmpDir()
    const first = capped(dir, 2048)
    await first.load()
    for (let i = 0; i < 40; i++)
      first.setNode({
        ...node(`n${i}`, "T", { i, pad: "x".repeat(100) }),
        parent: i ? `n${i - 1}` : null,
      })
    await first.persist()
    first.close()
    const second = capped(dir, 2048)
    await second.load()
    second.setNode(node("n1", "T", { i: -1 }))
    second.deleteNode(node("n2", "T"))
    second.setNode(node("u", "U"))
    await second.persist()
    // (written after the persist: past what the index covers of this run's segment)
    second.setNode(node("late", "T"))
    second.close()
    const third = capped(dir, 2048)
    await third.load()
    third.setNode(node("unpersisted", "T"))
    third.close()
    const [log] = logFiles(dir)
    const snapshotId = /^index-log-\d+-(.+)$/.exec(log!)![1]!
    fs.writeFileSync(path.join(dir, `index-log-000002-${snapshotId}`), "torn")
    return dir
  }

  it("restores the persisted state without changing a file", async () => {
    const dir = await saved()
    const before = files(dir)
    const dirStat = fs.statSync(dir)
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
      ...(["writeFile", "appendFile", "rename", "rm", "mkdir"] as const).map(
        (name) => [`promises.${name}`, vi.spyOn(fs.promises, name)] as const,
      ),
    ]
    const opens = vi.spyOn(fs, "openSync")
    let written: string[] = []
    let openFlags: unknown[] = []
    let ro!: LogFileDataStore
    let loaded = false
    let writeError = ""
    try {
      ro = new LogFileDataStore({ dir, segmented: true, readonly: true })
      loaded = await ro.load()
      expect([...ro.iterateNodes()]).toHaveLength(40)
      try {
        ro.setNode(node("x", "T"))
      } catch (e) {
        writeError = (e as Error).message
      }
      await ro.persist()
      ro.close()
    } finally {
      written = writes.filter(([, spy]) => spy.mock.calls.length).map(([name]) => name)
      openFlags = opens.mock.calls.map(([, flags]) => flags)
      for (const [, spy] of writes) spy.mockRestore()
      opens.mockRestore()
    }
    expect(written).toEqual([])
    expect(openFlags.length).toBeGreaterThan(1)
    expect(openFlags.every((flags) => flags === "r")).toBe(true)
    expect(writeError).toMatch(/read-only/)
    expect(loaded).toBe(true)
    expect(diff(before, dir)).toEqual({ added: [], deleted: [] })
    expect(fs.statSync(dir).mtimeMs).toBe(dirStat.mtimeMs)

    // the persisted state: the second run's persist, not its later write or the third run's
    const again = new LogFileDataStore({ dir, segmented: true, readonly: true })
    expect(await again.load()).toBe(true)
    expect(again.getNode("n1")!.i).toBe(-1)
    expect(again.getNode("n2")).toBeUndefined()
    expect(again.getNode("u")).toBeDefined()
    expect(again.getNode("late")).toBeUndefined()
    expect(again.getNode("unpersisted")).toBeUndefined()
    expect(again.getNodeParent("n39")).toBe("n38")
    again.close()

    // negative control: a writer's load() removes the torn index log file
    const copy = tmpDir()
    fs.cpSync(dir, copy, { recursive: true })
    const writer = open(copy)
    expect(await writer.load()).toBe(true)
    writer.close()
    expect(logFiles(copy)).toHaveLength(1)
  })

  it("inspects the segments: what the index covers, tails, live bytes, records", async () => {
    const dir = await saved()
    const ro = new LogFileDataStore({ dir, segmented: true, readonly: true })
    await ro.load()
    const view = ro.inspect()
    expect(view).toMatchObject({
      readonly: true,
      segmented: true,
      dataId: null,
      formatVersion: 1,
      pendingWrites: 0,
      dirty: true,
    })
    const listed = view.segments.map((s) => `segment-${s.id}`)
    // (one per run that persisted; the third run's segment is not listed)
    expect(listed).toHaveLength(2)
    expect(segmentFiles(dir).filter((f) => !listed.includes(f))).toHaveLength(1)
    for (const s of view.segments) {
      expect(s.current).toBe(false)
      expect(s.size).toBe(fs.statSync(path.join(dir, `segment-${s.id}`)).size)
      expect(s.size).toBeGreaterThanOrEqual(s.length)
    }
    // the second run's tail
    expect(view.segments.filter((s) => s.size > s.length)).toHaveLength(1)
    expect(view.fileEnd).toBe(view.segments.reduce((n, s) => n + s.size, 0))
    expect(view.garbage).toBe(view.segments.reduce((n, s) => n + s.size - s.live, 0))
    expect(view.garbage).toBeGreaterThan(0)
    const ids = [...view.ids()]
    expect(ids).toHaveLength(40)
    for (const id of ids) {
      const record = view.record(id)!
      const segment = view.segments.find(
        (s) => record.offset! >= s.base && record.offset! < s.base + s.length,
      )!
      expect(segment).toBeDefined()
      expect(record.size).toBe(recordSize(record.header!))
      expect(record.offset! + record.size!).toBeLessThanOrEqual(segment.base + segment.length)
      expect(view.value(id)!.internal.contentDigest).toBe(ro.getNodeDigest(id))
      expect(view.types[record.typeIndex!]).toBe(id === "u" ? "U" : "T")
      expect(record.file).toBe(`segment-${segment.id}`)
      expect(record.fileOffset).toBe(record.offset! - segment.base)
    }
    // (the torn log file after the first: not read)
    expect(view.logFiles).toBe(1)
    ro.close()
  })

  it("reports the segment a writer appends to, and changes `version` when it compacts", async () => {
    const dir = tmpDir()
    const ds = capped(dir, 4096)
    await ds.load()
    for (let i = 0; i < 20; i++) ds.setNode(node(`n${i}`, "T", { pad: "x".repeat(200) }))
    expect(ds.inspect().record("n0")).toMatchObject({ offset: null, pending: true })
    await ds.persist()
    const written = ds.inspect()
    expect(written.record("n0")).toMatchObject({ pending: false, offset: expect.any(Number) })
    expect(written.segments.filter((s) => s.current).length).toBeLessThanOrEqual(1)
    // every record superseded: the next persist drops (compacts) the full segments
    for (let i = 0; i < 20; i++) ds.setNode(node(`n${i}`, "T", { pad: "y".repeat(200) }))
    const before = ds.inspect()
    // (the version when compacted segments are deleted: it changes again after the deletes)
    const atRemove: number[] = []
    const rm = vi.spyOn(fs.promises, "rm")
    rm.mockImplementation(async (...args) => {
      atRemove.push(ds.inspect().version)
      rm.mockRestore()
      return fs.promises.rm(...args)
    })
    try {
      await ds.persist()
    } finally {
      rm.mockRestore()
    }
    const after = ds.inspect()
    expect(after.version).toBeGreaterThan(before.version)
    expect(atRemove).toHaveLength(1)
    expect(after.version).toBeGreaterThan(atRemove[0]!)
    expect(after.segments.map((s) => s.id)).not.toEqual(written.segments.map((s) => s.id))
    for (const id of after.ids()) expect(after.value(id)!.pad).toBe("y".repeat(200))
    ds.close()
  })

  it("throws on an index address outside the segments or across a segment's end", async () => {
    const dir = tmpDir()
    const ds = open(dir)
    await ds.load()
    for (const id of ["a", "b", "c"]) ds.setNode(node(id, "T"))
    await ds.persist()
    ds.close()
    rewriteIndex(dir, (main) => {
      const [s] = main.segments
      const end = s.base + s.length
      for (const [id, offset] of [
        ["b", end],
        ["c", end - 3],
      ]) {
        const i = main.ids.indexOf(id)
        main.addresses[i] = offset * 65536 + (main.addresses[i] % 65536)
      }
      return main
    })
    const ro = new LogFileDataStore({ dir, segmented: true, readonly: true })
    expect(await ro.load()).toBe(true)
    expect(ro.getNode("a")).toBeDefined()
    expect(() => ro.getNode("b")).toThrow(/no segment for offset/)
    expect(() => ro.getNode("c")).toThrow(/past the persisted length/)
    expect(() => [...ro.iterateNodes()]).toThrow()
    // (inspection reports them without a header instead of throwing)
    expect(ro.inspect().record("b")).toMatchObject({ header: null, size: null })
    expect(ro.inspect().record("c")).toMatchObject({ header: null, size: null })
    ro.close()
  })

  it("restores nothing from an index or index log file of the wrong shape", async () => {
    const dir = tmpDir()
    const ds = open(dir)
    await ds.load()
    ds.setNode(node("a", "T"))
    await ds.persist()
    ds.setNode(node("b", "T"))
    await ds.persist()
    ds.close()
    // an index log file that decodes to something else ends the log before it
    const [log] = logFiles(dir)
    const bytes = Buffer.from(new Packr({ useRecords: false }).pack({ entries: 1 }))
    const head = fs.readFileSync(path.join(dir, log!)).subarray(0, 10)
    const length = Buffer.alloc(4)
    length.writeUInt32LE(bytes.length)
    const copy = tmpDir()
    fs.cpSync(dir, copy, { recursive: true })
    fs.writeFileSync(path.join(copy, log!), Buffer.concat([head, length, bytes]))
    const ro = new LogFileDataStore({ dir: copy, segmented: true, readonly: true })
    expect(await ro.load()).toBe(true)
    expect(ro.getNodeIdsByType("T")).toEqual(["a"])
    ro.close()
    // an index without its segments restores nothing
    rewriteIndex(dir, ({ segments: _, ...main }) => main)
    const broken = new LogFileDataStore({ dir, segmented: true, readonly: true })
    expect(await broken.load()).toBe(false)
    broken.close()
  })
})
