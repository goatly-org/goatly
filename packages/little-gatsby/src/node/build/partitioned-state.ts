import fs from "node:fs"
import path from "node:path"
import { TMP_PREFIX, writeFileIfChanged } from "../cache-layout"
import { partitionHash } from "../utils/partition-hash"
import { hashString, QUERY_STATE_VERSION, type QueryState } from "./incremental"

/**
 * The build state in the `"partitioned"` cache layout (see `cache-layout.ts`): a directory with a
 * small head file and the large maps split by a hash of their keys into partition files. A build
 * that changes a few entries writes a few partitions, not the whole map: when `.cache` travels as
 * image layers, overlayfs copies every modified file into the new layer as a whole.
 *
 * - Partition files are immutable and content-addressed (`nodes-07-<hash>.json`): new content goes
 *   to a new file, an unchanged partition is not touched.
 * - A map has a power of two of partitions (at least 64), about 256 KB each: the count follows the
 *   map's size (see `targetBytes`), a change of it writes every partition again under a new head.
 * - The head lists the partition files and is written last (tmp + rename): until then the previous
 *   head and the files it lists are intact, so a crash leaves the previous state.
 * - Files the head does not list are deleted after it is written (by the next completed write when
 *   a write leaves them, see `keepUnlisted`).
 * - Reading verifies every listed file against the hash in its name. Any problem: no state.
 */

/** the fewest partitions per map; their count is a power of two (a changed entry rewrites one) */
export const MIN_PARTITION_COUNT = 64
/** (indexes in file names have at most 4 hex digits) */
const MAX_PARTITION_COUNT = 1 << 16
const HEAD_FILE = "head.json"
const PARTITION_FILE = /^([a-z]+)-([0-9a-f]{2,4})-([0-9a-f]{16})\.json$/

/**
 * The partition size a map aims at, so a changed entry rewrites about this much however large the
 * map grows. The count changes (and every partition is written again, once) only when the average
 * leaves [target / 2, target * 2], to the count that puts it within a factor of √2 of the target
 * (halfway to either bound): a map that stays near a bound does not switch back and forth.
 */
let targetBytes = 256 * 1024

/** @internal (exported for tests) */
export function setPartitionTargetBytes(bytes: number) {
  targetBytes = bytes
}

function isPartitionCount(n: number): boolean {
  return n >= MIN_PARTITION_COUNT && n <= MAX_PARTITION_COUNT && (n & (n - 1)) === 0
}

/** @internal (exported for tests) the partition count for `bytes` of a map written with `count` */
export function partitionCountFor(bytes: number, count: number): number {
  const average = bytes / count
  if (average >= targetBytes / 2 && average <= targetBytes * 2) return count
  let next = MIN_PARTITION_COUNT
  while (next < MAX_PARTITION_COUNT && bytes / next > targetBytes * Math.SQRT2) next *= 2
  return next
}

interface Partition {
  /** in the map's order */
  keys: string[]
  values: unknown[]
  name: string
  bytes: number
  /** the content until it is written */
  data?: string
}
/**
 * The partitions each map (by directory) was last written with. A partition with the same keys and
 * values (by identity: entries are replaced, never changed in place) is not serialized again: a
 * build writes the large node map two or three times.
 */
const lastWritten = new Map<string, Array<Partition | null>>()

function sameItems(a: unknown[], b: unknown[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/** `entries` split into `count` partitions; `previous` are reused, new ones are not written yet */
function split(
  dir: string,
  map: string,
  entries: Record<string, unknown>,
  count: number,
  previous: Array<Partition | null> | undefined,
): Array<Partition | null> {
  const buckets: string[][] = Array.from({ length: count }, () => [])
  for (const key in entries) buckets[partitionHash(key) % count]!.push(key)
  if (previous?.length !== count) previous = undefined
  const digits = Math.max(2, (count - 1).toString(16).length)
  return buckets.map((keys, i): Partition | null => {
    if (!keys.length) return null
    const values = keys.map((key) => entries[key])
    const before = previous?.[i]
    if (
      before &&
      sameItems(before.keys, keys) &&
      sameItems(before.values, values) &&
      fs.existsSync(path.join(dir, before.name))
    )
      return before
    // (integer-like keys come first in an object, in a fixed order too; without prototype:
    // "__proto__" is a plain key)
    const partition: Record<string, unknown> = Object.create(null)
    for (const key of [...keys].sort()) partition[key] = entries[key]
    const data = JSON.stringify(partition)
    const name = `${map}-${i.toString(16).padStart(digits, "0")}-${hashString(data)}.json`
    return { keys, values, name, bytes: Buffer.byteLength(data), data }
  })
}

/**
 * Writes the partitions of `entries` that do not exist yet; returns their names by partition (null:
 * no entries). Keys are sorted within a partition: the same entries give the same files whatever
 * order the map was built in. `previous`: the names the map was last written with, whose count is
 * kept while the map's size stays in its range (see `targetBytes`).
 */
export function writePartitions(
  dir: string,
  map: string,
  entries: Record<string, unknown>,
  previous?: unknown,
): Array<string | null> {
  const last = lastWritten.get(path.join(dir, map))
  const count =
    Array.isArray(previous) && isPartitionCount(previous.length)
      ? previous.length
      : MIN_PARTITION_COUNT
  let partitions = split(dir, map, entries, count, last)
  // (sized by the content being written, before any file is: a cold build of a large site starts
  // with the right count, and no files of the other count are left)
  const bytes = partitions.reduce((sum, p) => sum + (p?.bytes ?? 0), 0)
  const next = partitionCountFor(bytes, count)
  if (next !== count) partitions = split(dir, map, entries, next, last)
  for (const p of partitions)
    if (p?.data !== undefined) {
      writeFileIfChanged(path.join(dir, p.name), p.data, { atomic: true, contentAddressed: true })
      delete p.data
    }
  lastWritten.set(path.join(dir, map), partitions)
  return partitions.map((p) => p?.name ?? null)
}

/** the entries of the listed partitions (without prototype), or null when one is missing or broken */
export function readPartitions<T>(
  dir: string,
  map: string,
  names: unknown,
): Record<string, T> | null {
  if (!Array.isArray(names) || !isPartitionCount(names.length)) return null
  const bodies: string[] = []
  for (let i = 0; i < names.length; i++) {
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
    if (hashString(data) !== match[3] || data[0] !== "{" || data[data.length - 1] !== "}") {
      // (written again by the next write of this content, which only compares sizes)
      fs.rmSync(file, { force: true })
      return null
    }
    if (data.length > 2) bodies.push(data.slice(1, -1))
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
  writeFileIfChanged(path.join(dir, HEAD_FILE), JSON.stringify(head), { atomic: true })
  if (keepUnlisted) return
  const listed = new Set<string>()
  for (const value of Object.values(head))
    if (Array.isArray(value))
      for (const name of value) if (typeof name === "string") listed.add(name)
  for (const entry of fs.readdirSync(dir))
    if (!listed.has(entry) && (PARTITION_FILE.test(entry) || entry.startsWith(TMP_PREFIX)))
      fs.rmSync(path.join(dir, entry), { force: true })
}

// ---- query state (`.cache/data/query-state/`) ----------------------------------------------------

/** (2: partitions by `partitionHash`) */
const QUERY_HEAD_VERSION = 2

export function readPartitionedQueryState(dir: string): QueryState | null {
  const head = readHead(dir)
  if (head?.version !== QUERY_HEAD_VERSION || head.stateVersion !== QUERY_STATE_VERSION) return null
  if (typeof head.schemaHash !== "string") return null
  const nodes = readPartitions<[string, string]>(dir, "nodes", head.nodes)
  const pages = nodes && readPartitions<QueryState["pages"][string]>(dir, "pages", head.pages)
  if (!nodes || !pages) return null
  return {
    version: QUERY_STATE_VERSION,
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
  const previous = readHead(dir)
  // (the generation changes with every build: in the head only)
  commitHead(
    dir,
    {
      version: QUERY_HEAD_VERSION,
      stateVersion: state.version,
      generation: state.generation,
      schemaHash: state.schemaHash,
      nodeCount: state.nodeCount,
      nodes: writePartitions(dir, "nodes", state.nodes, previous?.nodes),
      pages: writePartitions(dir, "pages", state.pages, previous?.pages),
    },
    options.keepUnlisted,
  )
}

// ---- HTML state (`.cache/html-state/`) -----------------------------------------------------------

export interface HtmlState {
  ssrHash: string
  pages: Record<string, string>
}

/** (2: partitions by `partitionHash`) */
const HTML_HEAD_VERSION = 2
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

function readCommittedHtmlState(dir: string): HtmlState | null {
  const head = readHead(dir)
  if (head?.version !== HTML_HEAD_VERSION || typeof head.ssrHash !== "string") return null
  const pages = readPartitions<string>(dir, "pages", head.pages)
  return pages && { ssrHash: head.ssrHash, pages }
}

/**
 * The HTML state; while a build is in progress (or failed) it has no ssrHash and also lists the
 * paths that build may have written, like the single layout's mid-build state.
 */
export function readPartitionedHtmlState(dir: string): HtmlState | null {
  const committed = readCommittedHtmlState(dir)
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
  const paths = new Set(readPending(dir) ?? [])
  for (const p of added) paths.add(p)
  const data = JSON.stringify({ paths: [...paths].sort() })
  writeFileIfChanged(path.join(dir, PENDING_FILE), data, { atomic: true })
}

/** the state of a completed build: written, then the in-progress marker removed */
export function writePartitionedHtmlState(dir: string, state: HtmlState) {
  fs.mkdirSync(dir, { recursive: true })
  commitHead(dir, {
    version: HTML_HEAD_VERSION,
    ssrHash: state.ssrHash,
    pages: writePartitions(dir, "pages", state.pages, readHead(dir)?.pages),
  })
  fs.rmSync(path.join(dir, PENDING_FILE), { force: true })
}
