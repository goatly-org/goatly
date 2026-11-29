import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, expect } from "vitest"
import { LogFileDataStore } from "../../little-gatsby/src/node/datastore/logfile"
import type { Node } from "../../little-gatsby/src/node/types"

// Helpers of the offline tests: stores written by core's writer and snapshots of their files.

/**
 * A temp root of a test file, removed after its tests (call it first: hooks after it run before):
 * `fresh(name)` is a new path below it.
 */
export function scratch(name: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `lg-devtools-test-${name}-`))
  afterAll(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  let n = 0
  return { root, fresh: (base: string) => path.join(root, `${base}-${++n}`) }
}

export function testNode(
  id: string,
  type: string,
  data: Record<string, unknown> = {},
  parent: string | null = null,
  children: string[] = [],
): Node {
  return {
    id,
    parent,
    children,
    internal: { type, contentDigest: `digest-${id}`, owner: "test-plugin", counter: 1 },
    ...data,
  }
}

export interface MakeStoreOptions {
  /** persisted nodes `n0`…, of types A and B (default 300) */
  nodes?: number
  /** then a persisted index-log frame: updates of n0…n9 and a node `late` of type C (default true) */
  logFrame?: boolean
  /** then nodes `u0`… written to the data file and not persisted */
  unpersisted?: number
  /** bytes of an incompletely written frame appended to index-log */
  tornLog?: boolean
  /** leftover files of a crashed compaction / snapshot (data-old-deadbeef, index.123.tmp) */
  leftovers?: boolean
  /**
   * segment files (the "partitioned" cache layout): `unpersisted` nodes go to a tail of the last
   * segment, `tornLog` is a next index log file that is not complete
   */
  segmented?: boolean
}

export interface MadeStore {
  dir: string
  /** ids of the persisted state */
  ids: string[]
  /** "" when segmented */
  dataId: string
}

/** a logfile store written by core's writer (main thread) */
export async function makeStore(dir: string, options: MakeStoreOptions = {}): Promise<MadeStore> {
  const {
    nodes = 300,
    logFrame = true,
    unpersisted = 0,
    tornLog = false,
    leftovers = false,
    segmented = false,
  } = options
  const ds = new LogFileDataStore({ dir, segmented })
  await ds.load()
  const ids: string[] = []
  for (let i = 0; i < nodes; i++) {
    ds.setNode(
      testNode(`n${i}`, i % 2 ? "A" : "B", { i, body: "x".repeat(i % 50) }, i ? `n${i - 1}` : null),
    )
    ids.push(`n${i}`)
  }
  await ds.persist()
  if (logFrame) {
    for (let i = 0; i < Math.min(10, nodes); i++)
      ds.setNode(testNode(`n${i}`, i % 2 ? "A" : "B", { i, v: 2, deep: { i } }))
    ds.setNode(testNode("late", "C", { z: 1 }))
    ids.push("late")
    await ds.persist()
  }
  for (let i = 0; i < unpersisted; i++) ds.setNode(testNode(`u${i}`, "U", { fresh: i }))
  await ds.ready()
  const { dataId, snapshotId } = ds.inspect()
  ds.close()
  if (tornLog && segmented) {
    const seq = fs.readdirSync(dir).filter((f) => f.endsWith(`-${snapshotId}`)).length + 1
    const name = `index-log-${String(seq).padStart(6, "0")}-${snapshotId}`
    fs.writeFileSync(path.join(dir, name), Buffer.from("LGSEGD\x01"))
  } else if (tornLog)
    fs.appendFileSync(path.join(dir, "index-log"), Buffer.from([0xff, 0, 0, 0, 1, 2, 3]))
  if (leftovers) {
    fs.writeFileSync(path.join(dir, "data-old-deadbeef"), "zz")
    fs.writeFileSync(path.join(dir, "index.123.tmp"), "tmp")
  }
  return { dir, ids, dataId: dataId ?? "" }
}

/** a site with a store in .cache/data/logfile, the cache's version files and plugin-cache junk */
export async function makeSite(
  root: string,
  options: MakeStoreOptions & { version?: string; generation?: boolean } = {},
): Promise<MadeStore & { site: string; cache: string }> {
  const cache = path.join(root, ".cache")
  const made = await makeStore(path.join(cache, "data", "logfile"), options)
  fs.writeFileSync(
    path.join(cache, "little-gatsby-cache.json"),
    JSON.stringify({ cacheKey: "k", version: options.version ?? "9.8.7" }),
  )
  if (options.generation !== false)
    fs.writeFileSync(path.join(cache, "data", "nodes-generation"), "1")
  fs.mkdirSync(path.join(cache, "caches", "plugin-x"), { recursive: true })
  fs.writeFileSync(path.join(cache, "caches", "plugin-x", "blob.json"), "{}".repeat(1000))
  fs.writeFileSync(path.join(cache, "caches", "plugin-x", "data.bin"), "junk")
  fs.writeFileSync(path.join(cache, "caches.sqlite"), "SQLite format 3\0")
  return { ...made, site: root, cache }
}

export type Snapshot = Record<string, string>

/** every file and directory below `target` (or the file itself): size, mtime, ctime, sha256 */
export function snapshot(target: string): Snapshot {
  const out: Snapshot = {}
  const visit = (file: string, rel: string) => {
    const stat = fs.lstatSync(file)
    const times = `${stat.mtimeMs}/${stat.ctimeMs}`
    if (stat.isDirectory()) {
      out[`${rel}/`] = times
      for (const name of fs.readdirSync(file).sort())
        visit(path.join(file, name), rel ? `${rel}/${name}` : name)
    } else if (stat.isFile()) {
      const hash = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")
      out[rel] = `${stat.size}/${times}/${hash}`
    } else out[rel] = `other/${times}`
  }
  visit(target, "")
  return out
}

/** asserts that nothing below `target` changed since `before` */
export function expectUnchanged(before: Snapshot, target: string): void {
  expect(snapshot(target)).toEqual(before)
}
