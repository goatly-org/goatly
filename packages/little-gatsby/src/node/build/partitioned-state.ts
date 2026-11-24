import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import type { QueryState } from "./incremental"

/**
 * The build state in the `"partitioned"` cache layout (see `cache-layout.ts`): a directory with a
 * small head file and the large maps split by a hash of their keys into partition files. A build
 * that changes a few entries writes a few partitions, not the whole map: when `.cache` travels as
 * image layers, overlayfs copies every modified file into the new layer as a whole.
 *
 * - Partition files are immutable and content-addressed (`nodes-07-<hash>.json`): new content goes
 *   to a new file, an unchanged partition is not touched.
 * - The head lists the partition files and is written last (tmp + rename): until then the previous
 *   head and the files it lists are intact, so a crash leaves the previous state.
 * - Files the head does not list are deleted after it is written (by the next completed write when
 *   a write leaves them, see `keepUnlisted`).
 * - Reading verifies every listed file against the hash in its name. Any problem: no state.
 */

/** partitions per map: a changed entry rewrites about 1/64 of the map */
export const PARTITION_COUNT = 64
const HEAD_FILE = "head.json"
const PARTITION_FILE = /^([a-z]+)-([0-9a-f]{2})-([0-9a-f]{16})\.json$/
const TMP_PREFIX = ".tmp-"

/** names of a map's partition files by partition (null: no entries) */
export type PartitionNames = Array<string | null>

/** the directory of the partitioned query state (`<cacheDir>/data/query-state`) */
export const QUERY_STATE_DIR = "query-state"
/** the directory of the partitioned HTML state (`<cacheDir>/html-state`) */
export const HTML_STATE_DIR = "html-state"

/**
 * Partition files that were verified (read) or written by this process. They are not compared with
 * their content again: a file the head lists that failed to read is, and gets rewritten.
 */
const verified = new Set<string>()
let tmpCounter = 0

/** FNV-1a of the UTF-16 code units: stable across runs and runtimes, cheaper than a digest */
function partitionOf(key: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193)
  return (h >>> 0) % PARTITION_COUNT
}

function contentHash(data: string): string {
  return crypto.createHash("sha1").update(data).digest("hex").slice(0, 16)
}

/** writes via a temporary file and a rename: `file` has either its old or its new content */
function writeAtomic(file: string, data: string) {
  const tmp = path.join(path.dirname(file), `${TMP_PREFIX}${process.pid}-${tmpCounter++}`)
  fs.writeFileSync(tmp, data)
  fs.renameSync(tmp, file)
}

/** `writeAtomic` unless the file already has this content (a rewrite changes it for a layer diff) */
function writeAtomicIfChanged(file: string, data: string): boolean {
  try {
    if (fs.readFileSync(file, "utf8") === data) return false
  } catch {}
  writeAtomic(file, data)
  return true
}

/** writes a content-addressed partition file unless it exists with this content */
function writePartitionFile(file: string, data: string) {
  if (verified.has(file) && fs.existsSync(file)) return
  writeAtomicIfChanged(file, data)
  verified.add(file)
}

/**
 * Writes the partitions of `entries` that do not exist yet. Keys are sorted within a partition:
 * the same entries give the same files whatever order the map was built in.
 */
export function writePartitions(
  dir: string,
  map: string,
  entries: Record<string, unknown>,
): PartitionNames {
  const buckets: string[][] = Array.from({ length: PARTITION_COUNT }, () => [])
  for (const key in entries) buckets[partitionOf(key)]!.push(key)
  return buckets.map((keys, i) => {
    if (!keys.length) return null
    keys.sort()
    // (integer-like keys come first in an object, in a fixed order too; without prototype:
    // "__proto__" is a plain key)
    const partition: Record<string, unknown> = Object.create(null)
    for (const key of keys) partition[key] = entries[key]
    const data = JSON.stringify(partition)
    const name = `${map}-${i.toString(16).padStart(2, "0")}-${contentHash(data)}.json`
    writePartitionFile(path.join(dir, name), data)
    return name
  })
}

/** the entries of the listed partitions (without prototype), or null when one is missing or broken */
export function readPartitions<T>(
  dir: string,
  map: string,
  names: unknown,
): Record<string, T> | null {
  if (!Array.isArray(names) || names.length !== PARTITION_COUNT) return null
  const bodies: string[] = []
  const files: string[] = []
  for (let i = 0; i < PARTITION_COUNT; i++) {
    const name: unknown = names[i]
    if (name === null) continue
    const match = typeof name === "string" ? PARTITION_FILE.exec(name) : null
    if (!match || match[1] !== map || parseInt(match[2]!, 16) !== i) return null
    const file = path.join(dir, name as string)
    let data: string
    try {
      data = fs.readFileSync(file, "utf8")
    } catch {
      return null
    }
    if (contentHash(data) !== match[3] || data[0] !== "{" || data[data.length - 1] !== "}") {
      // (written again by the next write of this content)
      verified.delete(file)
      return null
    }
    if (data.length > 2) bodies.push(data.slice(1, -1))
    files.push(file)
  }
  let entries: Record<string, T>
  try {
    // one object parsed at once: merging the partitions' objects cost more than parsing them
    // (the keys of different partitions differ)
    entries = JSON.parse(`{${bodies.join(",")}}`)
  } catch {
    return null
  }
  // (an id like "constructor" must not be found in Object.prototype)
  Object.setPrototypeOf(entries, null)
  for (const file of files) verified.add(file)
  return entries
}

function readHead(dir: string): Record<string, unknown> | null {
  try {
    const head = JSON.parse(fs.readFileSync(path.join(dir, HEAD_FILE), "utf8"))
    return head && typeof head === "object" ? head : null
  } catch {
    return null
  }
}

/** writes the head (when it changed) and deletes the files it does not list */
function commitHead(dir: string, head: Record<string, unknown>, keepUnlisted = false) {
  writeAtomicIfChanged(path.join(dir, HEAD_FILE), JSON.stringify(head))
  if (keepUnlisted) return
  const listed = new Set<string>()
  for (const value of Object.values(head))
    if (Array.isArray(value))
      for (const name of value) if (typeof name === "string") listed.add(name)
  for (const entry of fs.readdirSync(dir)) {
    if (listed.has(entry) || !(PARTITION_FILE.test(entry) || entry.startsWith(TMP_PREFIX))) continue
    fs.rmSync(path.join(dir, entry), { force: true })
    verified.delete(path.join(dir, entry))
  }
}

// ---- query state (`.cache/data/query-state/`) ----------------------------------------------------

const QUERY_HEAD_VERSION = 1

export function readPartitionedQueryState(dir: string, version: number): QueryState | null {
  const head = readHead(dir)
  if (head?.version !== QUERY_HEAD_VERSION || head.stateVersion !== version) return null
  if (typeof head.schemaHash !== "string") return null
  const nodes = readPartitions<[string, string]>(dir, "nodes", head.nodes)
  const pages = nodes && readPartitions<QueryState["pages"][string]>(dir, "pages", head.pages)
  if (!nodes || !pages) return null
  return {
    version,
    generation: typeof head.generation === "string" ? head.generation : undefined,
    schemaHash: head.schemaHash,
    nodes,
    nodeCount: typeof head.nodeCount === "number" ? head.nodeCount : undefined,
    pages,
  }
}

/**
 * `keepUnlisted`: the files of the previous head stay (the pending state written before rendering:
 * the final state usually lists most of them again, and a file deleted and written again within a
 * build is in its layer diff).
 */
export function writePartitionedQueryState(
  dir: string,
  state: QueryState,
  options: { keepUnlisted?: boolean } = {},
) {
  fs.mkdirSync(dir, { recursive: true })
  // (the generation changes with every build: in the head only)
  commitHead(
    dir,
    {
      version: QUERY_HEAD_VERSION,
      stateVersion: state.version,
      generation: state.generation,
      schemaHash: state.schemaHash,
      nodeCount: state.nodeCount,
      nodes: writePartitions(dir, "nodes", state.nodes),
      pages: writePartitions(dir, "pages", state.pages),
    },
    options.keepUnlisted,
  )
}

// ---- HTML state (`.cache/html-state/`) -----------------------------------------------------------

export interface HtmlState {
  ssrHash: string
  pages: Record<string, string>
}

const HTML_HEAD_VERSION = 1
/**
 * Marks the state as in progress: a build writing pages (see `markHtmlStatePending`). The head is
 * left as it is, so an unchanged build ends with the files it started with.
 */
const PENDING_FILE = "pending.json"

function readPending(dir: string): string[] | null | undefined {
  let data: string
  try {
    data = fs.readFileSync(path.join(dir, PENDING_FILE), "utf8")
  } catch {
    return undefined
  }
  try {
    const pending = JSON.parse(data)
    return Array.isArray(pending?.paths) ? pending.paths : null
  } catch {
    return null
  }
}

/** the single layout's `html-state.json`: undefined when missing, null when unreadable */
function readLegacyHtmlState(file: string): HtmlState | null | undefined {
  let data: string
  try {
    data = fs.readFileSync(file, "utf8")
  } catch {
    return undefined
  }
  try {
    const legacy = JSON.parse(data)
    if (typeof legacy?.ssrHash !== "string" || !legacy.pages) return null
    return { ssrHash: legacy.ssrHash, pages: Object.assign(Object.create(null), legacy.pages) }
  } catch {
    return null
  }
}

/**
 * Both layouts' states on disk (a build that switched layouts and crashed before removing the
 * other's): neither is known to describe the output, so every page is rendered again and the paths
 * of both are cleaned up, like after a failed build.
 */
export function mergeHtmlStates(a: HtmlState, b: HtmlState): HtmlState {
  const pages: Record<string, string> = Object.create(null)
  for (const p of Object.keys(a.pages)) pages[p] = ""
  for (const p of Object.keys(b.pages)) pages[p] = ""
  return { ssrHash: "", pages }
}

function readCommittedHtmlState(dir: string, legacyFile?: string): HtmlState | null {
  // (the state the single layout left, until the first write in this layout)
  const legacy = legacyFile ? readLegacyHtmlState(legacyFile) : undefined
  const head = readHead(dir)
  if (!head) return legacy ?? null
  if (head.version !== HTML_HEAD_VERSION || typeof head.ssrHash !== "string") return null
  const pages = readPartitions<string>(dir, "pages", head.pages)
  const committed = pages && { ssrHash: head.ssrHash, pages }
  if (legacy === undefined) return committed
  return committed && legacy && mergeHtmlStates(committed, legacy)
}

/**
 * The HTML state; while a build is in progress (or failed) it has no ssrHash and also lists the
 * paths that build may have written, like the single layout's mid-build state.
 */
export function readPartitionedHtmlState(dir: string, legacyFile?: string): HtmlState | null {
  const committed = readCommittedHtmlState(dir, legacyFile)
  const pending = readPending(dir)
  if (pending === undefined) return committed
  const pages: Record<string, string> = Object.create(null)
  // (an unreadable marker still marks the state as in progress)
  for (const p of pending ?? []) if (typeof p === "string") pages[p] = ""
  if (committed) Object.assign(pages, committed.pages)
  return { ssrHash: "", pages }
}

/**
 * Marks the state as in progress before pages are written, with the paths the build may write that
 * the state does not list (`added`; kept with those of an earlier unfinished build).
 */
export function markHtmlStatePending(dir: string, added: Iterable<string>) {
  fs.mkdirSync(dir, { recursive: true })
  const paths = new Set(readPending(dir) ?? [])
  for (const p of added) paths.add(p)
  writeAtomic(path.join(dir, PENDING_FILE), JSON.stringify({ paths: [...paths].sort() }))
}

/** the state of a completed build: written, then the in-progress marker removed */
export function writePartitionedHtmlState(dir: string, state: HtmlState, legacyFile?: string) {
  fs.mkdirSync(dir, { recursive: true })
  commitHead(dir, {
    version: HTML_HEAD_VERSION,
    ssrHash: state.ssrHash,
    pages: writePartitions(dir, "pages", state.pages),
  })
  fs.rmSync(path.join(dir, PENDING_FILE), { force: true })
  if (legacyFile) fs.rmSync(legacyFile, { force: true })
}
