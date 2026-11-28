import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"
import {
  createQueryState,
  readQueryState,
  writeQueryState,
  type QueryState,
} from "../src/node/build/incremental"
import {
  markHtmlStatePending,
  MIN_PARTITION_COUNT,
  partitionCountFor,
  readPartitionedHtmlState,
  readPartitionedQueryState,
  writePartitionedHtmlState,
  setPartitionTargetBytes,
  writePartitionedQueryState,
  writePartitions,
} from "../src/node/build/partitioned-state"
import { openBuildState } from "../src/node/build/state"

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lg-partitioned-state-"))
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))
let dir: string
let n = 0
beforeEach(() => {
  dir = path.join(tmp, `case-${n++}`)
})

/** what a layer diff sees of a file: replaced (inode), modified (mtime, ctime, size) or the same */
type Snapshot = Map<string, string>
function snapshot(root: string): Snapshot {
  const files: Snapshot = new Map()
  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const file = path.join(d, entry.name)
      if (entry.isDirectory()) walk(file)
      else {
        const s = fs.statSync(file, { bigint: true })
        files.set(
          path.relative(root, file),
          `${s.ino}|${s.mtimeNs}|${s.ctimeNs}|${s.size}|${fs.readFileSync(file, "base64")}`,
        )
      }
    }
  }
  walk(root)
  return files
}
/** files of `after` that are new or differ from `before` */
function changed(before: Snapshot, after: Snapshot): string[] {
  return [...after].filter(([f, s]) => before.get(f) !== s).map(([f]) => f)
}
const removed = (before: Snapshot, after: Snapshot) =>
  [...before.keys()].filter((f) => !after.has(f))
// (mtime resolution: a rewrite within the same tick would look unchanged by mtime alone; the
// inode and ctime of a rename or write differ anyway)
const tick = () => new Promise((resolve) => setTimeout(resolve, 15))

function sampleState(nodes = 500, pages = 200): QueryState {
  const state = createQueryState("schema-1", Object.create(null), nodes)
  for (let i = 0; i < nodes; i++) state.nodes[`node-${i}`] = [`digest-${i}`, i % 2 ? "A" : "B"]
  for (let i = 0; i < pages; i++)
    state.pages[`/page-${i}/`] = { q: `q${i}`, r: `r${i}`, n: [`node-${i}`], c: ["A"] }
  state.generation = "gen-1"
  return state
}
const head = (d: string) => JSON.parse(fs.readFileSync(path.join(d, "head.json"), "utf8"))

describe("partitioned query state", () => {
  it("round-trips the state, also ids like __proto__ and constructor", async () => {
    const state = sampleState()
    state.nodes["__proto__"] = ["d", "A"]
    state.nodes["constructor"] = ["d", "B"]
    state.nodes["123"] = ["d", "B"]
    writePartitionedQueryState(dir, state)
    const read = readPartitionedQueryState(dir)!
    expect(read).toEqual({ ...state, nodes: { ...state.nodes }, pages: { ...state.pages } })
    expect(Object.getPrototypeOf(read.nodes)).toBeNull()
    expect(read.nodes["__proto__"]).toEqual(["d", "A"])
    expect(read.nodes["toString"]).toBeUndefined()
    // split into partitions, listed in the head
    const h = head(dir)
    expect(h.nodes).toHaveLength(MIN_PARTITION_COUNT)
    expect(h.nodes.filter(Boolean).length).toBeGreaterThan(MIN_PARTITION_COUNT / 2)
    expect(fs.readdirSync(dir).sort()).toEqual(
      ["head.json", ...h.nodes, ...h.pages].filter(Boolean).sort(),
    )
    // (the other layout's reader does not find it)
    expect(readQueryState(path.join(dir, "query-state.json"))).toBeNull()
  })

  it("gives the same files for the same entries in another order", () => {
    const a = { x: 1, y: 2, 7: 3, z: 4 }
    const b = { z: 4, 7: 3, y: 2, x: 1 }
    fs.mkdirSync(dir, { recursive: true })
    expect(writePartitions(dir, "m", a)).toEqual(writePartitions(dir, "m", b))
  })

  it("rewrites nothing when nothing changed, and one partition for one changed entry", async () => {
    const state = sampleState()
    writePartitionedQueryState(dir, state)
    const first = snapshot(dir)
    await tick()
    // the same state: not even the head is written
    writePartitionedQueryState(dir, state)
    expect(changed(first, snapshot(dir))).toEqual([])
    // a new generation: the head only
    writePartitionedQueryState(dir, { ...state, generation: "gen-2" })
    const second = snapshot(dir)
    expect(changed(first, second)).toEqual(["head.json"])
    await tick()
    // one node: one new partition file, the old one deleted, all others untouched
    state.nodes["node-7"] = ["changed", "A"]
    writePartitionedQueryState(dir, { ...state, generation: "gen-3" })
    const third = snapshot(dir)
    const created = changed(second, third)
    expect(created.sort()).toEqual(["head.json", expect.stringMatching(/^nodes-[0-9a-f]{2}-/)])
    expect(removed(second, third)).toEqual([
      expect.stringMatching(new RegExp(`^${created.find((f) => f !== "head.json")!.slice(0, 9)}`)),
    ])
    expect(readPartitionedQueryState(dir)!.nodes["node-7"]).toEqual(["changed", "A"])
  })

  it("does not rewrite files another process wrote (compared with their content)", async () => {
    const state = sampleState()
    writePartitionedQueryState(dir, state)
    const copy = `${dir}-copy`
    fs.cpSync(dir, copy, { recursive: true })
    const before = snapshot(copy)
    await tick()
    // (partition files this process has not seen in `copy`)
    writePartitionedQueryState(copy, state)
    expect(changed(before, snapshot(copy))).toEqual([])
  })

  it("keeps the previous state when a write stops before the head", async () => {
    const state = sampleState()
    writePartitionedQueryState(dir, state)
    // a crash after writing the partitions of a newer state (and a temporary file)
    const newer = sampleState()
    for (let i = 0; i < 100; i++) newer.nodes[`node-${i}`] = ["newer", "A"]
    writePartitions(dir, "nodes", newer.nodes)
    fs.writeFileSync(path.join(dir, ".tmp-123-0"), '{"half')
    expect(readPartitionedQueryState(dir)).toEqual({
      ...state,
      nodes: { ...state.nodes },
      pages: { ...state.pages },
    })
    // the next write deletes what the head does not list
    writePartitionedQueryState(dir, { ...state, generation: "gen-2" })
    const h = head(dir)
    expect(fs.readdirSync(dir).sort()).toEqual(
      ["head.json", ...h.nodes, ...h.pages].filter(Boolean).sort(),
    )
  })

  it("keeps the files of the previous head with keepUnlisted (the pending state)", async () => {
    const state = sampleState()
    writePartitionedQueryState(dir, state)
    const before = snapshot(dir)
    const pending = { ...state, generation: undefined, pages: { ...state.pages } }
    delete pending.pages["/page-3/"]
    writePartitionedQueryState(dir, pending, { keepUnlisted: true })
    expect(readPartitionedQueryState(dir)!.pages["/page-3/"]).toBeUndefined()
    expect(removed(before, snapshot(dir))).toEqual([])
    // the final state lists the earlier file again: the same file, not written again
    writePartitionedQueryState(dir, state)
    const after = snapshot(dir)
    // (the head was written twice, back to the same content)
    expect(changed(before, after)).toEqual(["head.json"])
    expect(after.get("head.json")!.split("|").at(-1)).toBe(
      before.get("head.json")!.split("|").at(-1),
    )
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort())
  })

  it("reads no state when a partition is missing, changed, truncated or the head is broken", async () => {
    const state = sampleState()
    const breakings: Array<(d: string, h: any) => void> = [
      (d, h) => fs.rmSync(path.join(d, h.nodes.find(Boolean))),
      (d, h) => {
        // valid JSON, but not the content the name says
        const file = path.join(d, h.pages.find(Boolean))
        fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("r1", "r9"))
      },
      (d, h) => {
        const file = path.join(d, h.nodes.find(Boolean))
        fs.truncateSync(file, fs.statSync(file).size - 3)
      },
      (d) => fs.writeFileSync(path.join(d, "head.json"), '{"version":1,'),
      (d, h) => fs.writeFileSync(path.join(d, "head.json"), JSON.stringify({ ...h, version: 99 })),
      (d, h) =>
        fs.writeFileSync(
          path.join(d, "head.json"),
          JSON.stringify({ ...h, nodes: h.nodes.slice(1) }),
        ),
      (d) => fs.rmSync(path.join(d, "head.json")),
    ]
    for (const [i, breakIt] of breakings.entries()) {
      const d = path.join(dir, String(i))
      writePartitionedQueryState(d, state)
      expect(readPartitionedQueryState(d)).not.toBeNull()
      breakIt(d, head(d))
      expect(readPartitionedQueryState(d), `case ${i}`).toBeNull()
      // the next write repairs it
      writePartitionedQueryState(d, state)
      expect(readPartitionedQueryState(d), `case ${i}`).not.toBeNull()
    }
  })

  it("leaves the single layout's file as it was", async () => {
    const file = path.join(dir, "query-state.json")
    const state = sampleState(3, 2)
    await writeQueryState(file, state)
    expect(fs.readFileSync(file, "utf8")).toBe(JSON.stringify(state))
    expect(readQueryState(file)).toEqual(state)
    expect(readPartitionedQueryState(dir)).toBeNull()
  })
})

describe("partition count by size", () => {
  afterEach(() => setPartitionTargetBytes(256 * 1024))
  const copy = (state: QueryState) => ({
    ...state,
    nodes: { ...state.nodes },
    pages: { ...state.pages },
  })
  /** the bytes of the node map (written with any count) */
  const nodeBytes = (d: string) =>
    head(d)
      .nodes.filter(Boolean)
      .reduce((sum: number, f: string) => sum + fs.statSync(path.join(d, f)).size, 0)
  /** every file in `d` is listed by its head */
  const onlyListed = (d: string) => {
    const h = head(d)
    expect(fs.readdirSync(d).sort()).toEqual(
      ["head.json", ...h.nodes, ...h.pages].filter(Boolean).sort(),
    )
  }
  /** the bytes of the sample state's node map */
  const sampleNodeBytes = (state: QueryState) => {
    const d = `${dir}-measure`
    writePartitionedQueryState(d, state)
    return nodeBytes(d)
  }

  it("keeps the count while the average stays in [target / 2, target * 2]", () => {
    setPartitionTargetBytes(1000)
    expect(partitionCountFor(0, 64)).toBe(64)
    expect(partitionCountFor(64 * 2000, 64)).toBe(64)
    // beyond: the smallest count with partitions of at most √2 × the target
    expect(partitionCountFor(64 * 2001, 64)).toBe(128)
    expect(partitionCountFor(64 * 2001 * 2, 64)).toBe(256)
    expect(partitionCountFor(1000 * 1000, 64)).toBe(1024)
    expect(partitionCountFor(128 * 500, 128)).toBe(128)
    expect(partitionCountFor(128 * 499, 128)).toBe(64)
    expect(partitionCountFor(1000 * 1000, 4096)).toBe(1024)
    // (never fewer than 64)
    expect(partitionCountFor(10, 1024)).toBe(64)
    // a size moving around a boundary: one change, no switching back and forth
    let count = 64
    const counts = new Set<number>()
    for (let i = 0; i < 40; i++) {
      count = partitionCountFor(64 * 2000 * (1 + ((i % 5) - 1) * 0.01), count)
      counts.add(count)
    }
    expect([...counts]).toEqual([64, 128])
    expect(count).toBe(128)
  })

  it.each([64, 128, 1024])("round-trips with %i partitions", (count) => {
    const state = sampleState(3000, 200)
    const bytes = sampleNodeBytes(state)
    // (a target that gives this count for the node map)
    setPartitionTargetBytes(count === 64 ? 256 * 1024 : (bytes / count / Math.SQRT2) * 1.2)
    const d = path.join(dir, "state")
    writePartitionedQueryState(d, state)
    const h = head(d)
    expect(h.nodes).toHaveLength(count)
    const digits = count === 1024 ? 3 : 2
    for (const name of h.nodes.filter(Boolean))
      expect(name).toMatch(new RegExp(`^nodes-[0-9a-f]{${digits}}-[0-9a-f]{16}\\.json$`))
    expect(readPartitionedQueryState(d)).toEqual(copy(state))
    // (written with that count from the start: no files of another count)
    onlyListed(d)
    // the next build (without the partitions this process remembers): the count of its head, no
    // file written
    const again = path.join(dir, "again")
    fs.cpSync(d, again, { recursive: true })
    const before = snapshot(again)
    writePartitionedQueryState(again, state)
    expect(changed(before, snapshot(again))).toEqual([])
  })

  it("rejects a head whose partition count is not a power of two of at least 64", () => {
    const state = sampleState()
    writePartitionedQueryState(dir, state)
    const h = head(dir)
    for (const nodes of [[...h.nodes, ...h.nodes.slice(0, 32)], h.nodes.slice(0, 32)]) {
      fs.writeFileSync(path.join(dir, "head.json"), JSON.stringify({ ...h, nodes }))
      expect(readPartitionedQueryState(dir)).toBeNull()
    }
  })

  it("keeps the state when the count changes, and deletes the old files after the head", async () => {
    const state = sampleState(3000, 200)
    const bytes = sampleNodeBytes(state)
    writePartitionedQueryState(dir, state)
    const old = head(dir)
    expect(old.nodes).toHaveLength(64)
    // the map grew past its range: a crash after the new partitions, before the head
    setPartitionTargetBytes(bytes / 64 / 4)
    const names = writePartitions(dir, "nodes", state.nodes, old.nodes)
    expect(names).toHaveLength(256)
    expect(readPartitionedQueryState(dir)).toEqual(copy(state))
    expect(head(dir)).toEqual(old)
    // the pending state (keepUnlisted): the new count, the old files still there
    writePartitionedQueryState(dir, { ...state, generation: undefined }, { keepUnlisted: true })
    expect(head(dir).nodes).toEqual(names)
    for (const f of old.nodes.filter(Boolean)) expect(fs.existsSync(path.join(dir, f))).toBe(true)
    // the final state: the old files deleted after its head is written
    writePartitionedQueryState(dir, { ...state, generation: "gen-2" })
    expect(head(dir).nodes).toEqual(names)
    expect(readPartitionedQueryState(dir)).toEqual({ ...copy(state), generation: "gen-2" })
    onlyListed(dir)
  })

  it("does not switch back and forth when the map stays near a boundary", async () => {
    const state = sampleState(3000, 200)
    const bytes = sampleNodeBytes(state)
    // just above twice the target with 64 partitions: 128
    const target = (bytes / 64 / 2) * 0.99
    setPartitionTargetBytes(target)
    writePartitionedQueryState(dir, state)
    expect(head(dir).nodes).toHaveLength(128)
    // 40% fewer nodes: a fresh choice would be 64, but the average with 128 is still above
    // target / 2, so it stays 128, and so it does when the nodes come back
    const smaller = copy(state)
    for (let i = 0; i < 1200; i++) delete smaller.nodes[`node-${i}`]
    writePartitionedQueryState(dir, smaller)
    expect(head(dir).nodes).toHaveLength(128)
    const smallerBytes = nodeBytes(dir)
    expect(smallerBytes / 64).toBeLessThan(target * Math.SQRT2)
    expect(smallerBytes / 128).toBeGreaterThanOrEqual(target / 2)
    writePartitionedQueryState(dir, state)
    expect(head(dir).nodes).toHaveLength(128)
    const before = snapshot(dir)
    await tick()
    const edited = copy(state)
    edited.nodes["node-7"] = ["changed", "A"]
    writePartitionedQueryState(dir, edited)
    expect(changed(before, snapshot(dir)).sort()).toEqual([
      "head.json",
      expect.stringMatching(/^nodes-/),
    ])
  })

  it("sizes the HTML state's pages the same way", () => {
    const pages = Object.fromEntries(
      Array.from({ length: 3000 }, (_, i) => [`/p${i}/`, `digest-${i}`]),
    )
    setPartitionTargetBytes(JSON.stringify(pages).length / 512)
    writePartitionedHtmlState(dir, { ssrHash: "s", pages })
    expect(head(dir).pages).toHaveLength(512)
    expect(readPartitionedHtmlState(dir)).toEqual({ ssrHash: "s", pages })
    // (with the default target: back to 64 with the next write)
    setPartitionTargetBytes(256 * 1024)
    writePartitionedHtmlState(dir, { ssrHash: "s", pages })
    expect(head(dir).pages).toHaveLength(64)
    expect(readPartitionedHtmlState(dir)).toEqual({ ssrHash: "s", pages })
    expect(fs.readdirSync(dir).sort()).toEqual(
      ["head.json", ...head(dir).pages.filter(Boolean)].sort(),
    )
  })
})

describe("partitioned HTML state", () => {
  const pages = (count: number) =>
    Object.fromEntries(Array.from({ length: count }, (_, i) => [`/p${i}/`, `digest-${i}`]))

  it("round-trips, and an unchanged build ends with the files it started with", async () => {
    const state = { ssrHash: "ssr-1", pages: pages(300) }
    writePartitionedHtmlState(dir, state)
    expect(readPartitionedHtmlState(dir)).toEqual(state)
    const before = snapshot(dir)
    await tick()
    // a build: marked as in progress while it writes pages, then the same state again
    markHtmlStatePending(dir, [])
    expect(readPartitionedHtmlState(dir)).toEqual({ ssrHash: "", pages: state.pages })
    writePartitionedHtmlState(dir, state)
    const after = snapshot(dir)
    expect(changed(before, after)).toEqual([])
    expect(removed(before, after)).toEqual([])
  })

  it("lists the paths of unfinished builds until a build completes", () => {
    writePartitionedHtmlState(dir, { ssrHash: "ssr-1", pages: { "/a/": "da", "/b/": "db" } })
    markHtmlStatePending(dir, ["/c/"])
    // a failed build, then another one that fails too
    markHtmlStatePending(dir, ["/d/"])
    expect(readPartitionedHtmlState(dir)).toEqual({
      ssrHash: "",
      pages: { "/a/": "da", "/b/": "db", "/c/": "", "/d/": "" },
    })
    writePartitionedHtmlState(dir, { ssrHash: "ssr-2", pages: { "/a/": "da2" } })
    expect(readPartitionedHtmlState(dir)).toEqual({ ssrHash: "ssr-2", pages: { "/a/": "da2" } })
    expect(fs.existsSync(path.join(dir, "pending.json"))).toBe(false)
    // without any committed state
    const fresh = path.join(dir, "fresh")
    markHtmlStatePending(fresh, ["/x/"])
    expect(readPartitionedHtmlState(fresh)).toEqual({ ssrHash: "", pages: { "/x/": "" } })
    // (an unreadable marker still marks the state as in progress)
    fs.writeFileSync(path.join(dir, "pending.json"), "{")
    expect(readPartitionedHtmlState(dir)).toEqual({ ssrHash: "", pages: { "/a/": "da2" } })
  })

  it("starts from the single layout's file, and deletes it with the first write", () => {
    const legacy = path.join(dir, "html-state.json")
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(legacy, JSON.stringify({ ssrHash: "s", pages: { "/a/": "d" } }))
    const state = openBuildState(dir, "partitioned")
    expect(state.readHtml()).toEqual({ ssrHash: "s", pages: { "/a/": "d" } })
    state.writeHtml({ ssrHash: "s2", pages: { "/a/": "d" } })
    expect(fs.existsSync(legacy)).toBe(false)
    expect(state.readHtml()).toEqual({ ssrHash: "s2", pages: { "/a/": "d" } })
  })

  it("trusts neither layout's state when both are on disk", () => {
    const legacy = path.join(dir, "html-state.json")
    const stateDir = path.join(dir, "html-state")
    writePartitionedHtmlState(stateDir, { ssrHash: "s", pages: { "/a/": "da", "/b/": "db" } })
    // (a single-layout build that did not complete)
    fs.writeFileSync(legacy, JSON.stringify({ ssrHash: "s", pages: { "/a/": "da2", "/c/": "dc" } }))
    const merged = { ssrHash: "", pages: { "/a/": "", "/b/": "", "/c/": "" } }
    expect(openBuildState(dir, "partitioned").readHtml()).toEqual(merged)
    expect(openBuildState(dir, "single").readHtml()).toEqual(merged)
    // a completed build removes the other layout's state
    openBuildState(dir, "single").writeHtml({ ssrHash: "s", pages: { "/a/": "da" } })
    expect(fs.existsSync(stateDir)).toBe(false)
    expect(openBuildState(dir, "partitioned").readHtml()).toEqual({
      ssrHash: "s",
      pages: { "/a/": "da" },
    })
  })

  it("reads no state when a partition is broken", () => {
    writePartitionedHtmlState(dir, { ssrHash: "s", pages: pages(50) })
    const name = head(dir).pages.find(Boolean)
    fs.appendFileSync(path.join(dir, name), " ")
    expect(readPartitionedHtmlState(dir)).toBeNull()
  })
})

describe("node digests kept next to the state (writeNodeChanges)", () => {
  const plain = (state: QueryState | null) => state && { ...state, nodes: { ...state.nodes } }

  it("single layout: a patch the next read applies, until the state is written again", async () => {
    const queriesFile = path.join(dir, "data/query-state.json")
    const patchFile = path.join(dir, "data/query-state-patch.json")
    await openBuildState(dir, "single").writeQueries(sampleState())
    const stateBefore = fs.readFileSync(queriesFile, "utf8")
    // a changed, a deleted and a new node
    let build = openBuildState(dir, "single")
    const next = build.readQueries()!
    next.nodes["node-1"] = ["changed", "A"]
    delete next.nodes["node-2"]
    next.nodes["__proto__"] = ["new", "B"]
    next.nodeCount = 500
    expect(build.writeNodeChanges(next, ["node-1", "node-2", "__proto__"])).toBe(true)
    expect(fs.readFileSync(queriesFile, "utf8")).toBe(stateBefore)
    build = openBuildState(dir, "single")
    expect(plain(build.readQueries())).toEqual(plain(next))
    // the next patch also lists the nodes of the one before
    const again = build.readQueries()!
    again.nodes["node-3"] = ["changed", "A"]
    expect(build.writeNodeChanges(again, ["node-3"])).toBe(true)
    expect(Object.keys(JSON.parse(fs.readFileSync(patchFile, "utf8")).nodes).sort()).toEqual(
      ["__proto__", "node-1", "node-2", "node-3"].sort(),
    )
    build = openBuildState(dir, "single")
    expect(plain(build.readQueries())).toEqual(plain(again))
    // not for a state of another generation (one written after it)
    const other = { ...sampleState(), generation: "gen-2" }
    await build.writeQueries(other)
    expect(fs.existsSync(patchFile)).toBe(false)
    fs.writeFileSync(
      patchFile,
      JSON.stringify({ version: 1, generation: "gen-1", nodes: { "node-1": ["x", "A"] } }),
    )
    expect(plain(openBuildState(dir, "single").readQueries())).toEqual(plain(other))
    // a broken patch of the state: its node digests are not trusted
    fs.writeFileSync(patchFile, '{"version":1,"generation":"gen-2","nodes":{"node-1":')
    expect(openBuildState(dir, "single").readQueries()!.generation).toBeUndefined()
    fs.writeFileSync(
      patchFile,
      JSON.stringify({ version: 1, generation: "gen-2", nodes: { "node-1": "x" } }),
    )
    expect(openBuildState(dir, "single").readQueries()!.generation).toBeUndefined()
    // too many changes, or no generation: the state has to be written
    const state = openBuildState(dir, "single")
    const many = Array.from({ length: 5000 }, (_, i) => `node-${i}`)
    expect(state.writeNodeChanges(sampleState(), many)).toBe(false)
    expect(state.writeNodeChanges({ ...sampleState(), generation: undefined }, ["node-1"])).toBe(
      false,
    )
  })

  it("partitioned layout: the changed partitions", async () => {
    const queriesDir = path.join(dir, "data/query-state")
    await openBuildState(dir, "partitioned").writeQueries(sampleState())
    const before = snapshot(queriesDir)
    const build = openBuildState(dir, "partitioned")
    const next = build.readQueries()!
    next.nodes["node-1"] = ["changed", "A"]
    expect(build.writeNodeChanges(next, ["node-1"])).toBe(true)
    expect(plain(openBuildState(dir, "partitioned").readQueries())).toEqual(plain(next))
    const after = snapshot(queriesDir)
    expect(changed(before, after).sort()).toEqual([
      "head.json",
      expect.stringMatching(/^nodes-[0-9a-f]{2}-[0-9a-f]{16}\.json$/),
    ])
    expect(removed(before, after)).toHaveLength(1)
  })
})

// ---- e2e: the kitchen sink fixture built with the partitioned layout ------------------------------

const fixture = path.resolve(import.meta.dirname, "fixtures/kitchen-sink")
const bin = path.resolve(import.meta.dirname, "../bin/little-gatsby.js")
// (next to the fixture: its node_modules links are relative)
const site = path.resolve(import.meta.dirname, `fixtures/.partitioned-kitchen-sink-${process.pid}`)

describe("e2e: build state in the partitioned cache layout", () => {
  const buildSite = (env: Record<string, string> = {}) =>
    execFileSync(process.execPath, [bin, "build", "--prefix-paths"], {
      cwd: site,
      encoding: "utf8",
      stdio: "pipe",
      env: {
        ...process.env,
        LITTLE_GATSBY_SILENT: "",
        CI: "1",
        LITTLE_GATSBY_CACHE_LAYOUT: "partitioned",
        ...env,
      },
    })
  const line = (out: string, re: RegExp) =>
    out.split("\n").find((l) => re.test(l) && !l.includes(" - running for ")) ?? ""
  const queriesRun = (out: string) =>
    Number(/run page queries - [\d.]+s - (\d+)\//.exec(out)?.[1] ?? 0)
  const htmlUnchanged = (out: string) =>
    Number(/(\d+) unchanged/.exec(line(out, /static HTML/))?.[1] ?? 0)
  const cacheDir = path.join(site, ".cache")
  /** the build state files (not the node store and plugin cache: other components) */
  const stateFiles = () => {
    const all = snapshot(cacheDir)
    return new Map(
      [...all].filter(
        ([f]) =>
          f.startsWith(`data${path.sep}query-state${path.sep}`) ||
          f.startsWith(`html-state${path.sep}`) ||
          [
            "match-paths.json",
            "redirects.json",
            "not-found-pages.json",
            "little-gatsby-cache.json",
            path.join("data", "site-page-nodes.json"),
            path.join("data", "inference-state.v8"),
          ].includes(f),
      ),
    )
  }

  /** the node states of all partitions of the query state */
  const nodeStates = (): Record<string, unknown> => {
    const dir = path.join(cacheDir, "data", "query-state")
    const states: Record<string, unknown> = {}
    for (const f of fs.readdirSync(dir))
      if (/^nodes-[0-9a-f]{2,4}-[0-9a-f]{16}\.json$/.test(f))
        Object.assign(states, JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")))
    return states
  }

  beforeAll(() => {
    fs.cpSync(fixture, site, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (src) => ![".cache", "public"].includes(path.relative(fixture, src)),
    })
    buildSite()
  })
  afterAll(() => fs.rmSync(site, { recursive: true, force: true }))

  it("writes the partitioned state files, not the single layout's", () => {
    expect(fs.existsSync(path.join(cacheDir, "data/query-state/head.json"))).toBe(true)
    expect(fs.existsSync(path.join(cacheDir, "html-state/head.json"))).toBe(true)
    expect(fs.existsSync(path.join(cacheDir, "data/query-state.json"))).toBe(false)
    expect(fs.existsSync(path.join(cacheDir, "html-state.json"))).toBe(false)
    expect(fs.existsSync(path.join(cacheDir, "html-state/pending.json"))).toBe(false)
    const files = [...snapshot(cacheDir).keys()]
    expect(files.filter((f) => path.basename(f).startsWith(".tmp-"))).toEqual([])
  })

  it("rewrites no state file in an unchanged build (the changed node's partition and the head only)", async () => {
    // (the partition with the SiteBuildMetadata node: its buildTime changes with every build)
    const before = stateFiles()
    expect(before.size).toBeGreaterThan(10)
    const nodesBefore = nodeStates()
    await tick()
    const out = buildSite()
    expect(queriesRun(out)).toBe(0)
    expect(htmlUnchanged(out)).toBe(6)
    const after = stateFiles()
    // (no HTML state file: not marked pending either. The head keeps its generation)
    const written = changed(before, after)
    expect(written.sort()).toEqual([
      path.join("data", "query-state", "head.json"),
      expect.stringMatching(/nodes-[0-9a-f]{2}-[0-9a-f]{16}\.json$/),
    ])
    expect(fs.existsSync(path.join(cacheDir, "html-state/pending.json"))).toBe(false)
    // (only that node changed: other nodes can share its partition, their ids depend on the site's path)
    const nodesAfter = nodeStates()
    const changedNodes = Object.keys(nodesAfter).filter(
      (id) => JSON.stringify(nodesAfter[id]) !== JSON.stringify(nodesBefore[id]),
    )
    expect(changedNodes).toEqual(["SiteBuildMetadata"])
    expect(Object.keys(nodesAfter).sort()).toEqual(Object.keys(nodesBefore).sort())
    expect(removed(before, after)).toHaveLength(1)
    const generation = () =>
      JSON.parse(fs.readFileSync(path.join(cacheDir, "data/query-state/head.json"), "utf8"))
        .generation as string
    const kept = generation()
    // the next build still trusts the saved node digests, and keeps the state again
    await tick()
    const again = buildSite({ LITTLE_GATSBY_VERBOSE: "1" })
    expect(queriesRun(again)).toBe(0)
    expect(again).toContain("build state unchanged")
    expect(generation()).toBe(kept)
  })

  it("re-runs only the queries depending on changed nodes and writes few partitions", async () => {
    const before = stateFiles()
    await tick()
    const out = buildSite({ KS_PRODUCT_2_PRICE_BUMP: "5" })
    expect(queriesRun(out)).toBe(2)
    expect(htmlUnchanged(out)).toBe(4)
    expect(fs.readFileSync(path.join(site, "public/index.html"), "utf8")).toContain("$25")
    const written = changed(before, stateFiles())
    expect(written).toContain(path.join("data", "query-state", "head.json"))
    // a node partition, the two pages' partitions (query and HTML state) and the heads
    expect(written.length).toBeLessThanOrEqual(8)
    for (const f of ["match-paths.json", "redirects.json", "little-gatsby-cache.json"])
      expect(written).not.toContain(f)
    const back = buildSite()
    expect(queriesRun(back)).toBe(2)
    expect(htmlUnchanged(back)).toBe(4)
  })

  it("does not trust the output of a failed build", () => {
    // a stale record for the about page: the failing build has to render it
    const stateDir = path.join(cacheDir, "html-state")
    const state = readPartitionedHtmlState(stateDir)!
    expect(state.pages["/about"]).toBeDefined()
    writePartitionedHtmlState(stateDir, { ...state, pages: { ...state.pages, "/about": "x" } })
    expect(() => buildSite({ KS_FAIL_ABOUT: "1", KS_PRODUCT_2_PRICE_BUMP: "3" })).toThrow()
    expect(fs.existsSync(path.join(cacheDir, "html-state/pending.json"))).toBe(true)
    // back to the previous input: every page is rendered again, the changed query runs again
    const out = buildSite()
    expect(htmlUnchanged(out)).toBe(0)
    expect(queriesRun(out)).toBeGreaterThanOrEqual(1)
    expect(
      fs.readFileSync(path.join(site, "public/products/product-2/index.html"), "utf8"),
    ).toContain("$20")
    expect(fs.existsSync(path.join(cacheDir, "html-state/pending.json"))).toBe(false)
    expect(htmlUnchanged(buildSite())).toBe(6)
  })

  it("leaves the query workers' inference file untouched when it did not change", async () => {
    // (2 workers also on a 2-core machine: the default is one less than the cores)
    const workers = {
      LITTLE_GATSBY_PARALLEL_QUERY_THRESHOLD: "1",
      LITTLE_GATSBY_RENDER_WORKERS: "2",
    }
    buildSite({ ...workers, KS_PRODUCT_2_PRICE_BUMP: "4" })
    const file = path.join("data", "inference.v8")
    const before = snapshot(cacheDir)
    expect(before.has(file)).toBe(true)
    await tick()
    const out = buildSite(workers)
    expect(line(out, /run page queries and build static HTML/)).toMatch(/workers/)
    expect(changed(before, snapshot(cacheDir))).not.toContain(file)
  })

  it("does not trust the other layout's earlier state after switching back", () => {
    // a page the partitioned state lists that is gone now: the single layout cleans it up
    const stateDir = path.join(cacheDir, "html-state")
    const state = readPartitionedHtmlState(stateDir)!
    writePartitionedHtmlState(stateDir, { ...state, pages: { ...state.pages, "/gone/": "d" } })
    fs.mkdirSync(path.join(site, "public/gone"), { recursive: true })
    fs.writeFileSync(path.join(site, "public/gone/index.html"), "stale")
    const product2 = path.join(site, "public/products/product-2/index.html")
    buildSite({ LITTLE_GATSBY_CACHE_LAYOUT: "single", KS_PRODUCT_2_PRICE_BUMP: "5" })
    expect(fs.readFileSync(product2, "utf8")).toContain("$25")
    expect(fs.existsSync(path.join(site, "public/gone/index.html"))).toBe(false)
    expect(fs.existsSync(stateDir)).toBe(false)
    expect(fs.existsSync(path.join(cacheDir, "html-state.json"))).toBe(true)
    // back to the partitioned layout and the previous input: the page is rendered again
    const out = buildSite()
    expect(fs.readFileSync(product2, "utf8")).toContain("$20")
    expect(htmlUnchanged(out)).toBeLessThanOrEqual(5)
    expect(fs.existsSync(path.join(cacheDir, "html-state.json"))).toBe(false)
    expect(htmlUnchanged(buildSite())).toBe(6)
  })
})
