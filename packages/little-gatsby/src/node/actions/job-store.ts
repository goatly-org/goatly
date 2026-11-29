import crypto from "node:crypto"
import fs from "node:fs"
import { isMainThread } from "node:worker_threads"
import { getCache, onPersistCaches } from "../cache"
import { createContentDigest } from "../utils/content-digest"

/**
 * Completed jobs (createJobV2), kept between builds – like Gatsby's persisted `jobsV2` state, so a
 * page query that runs again (e.g. after a template change) does not process its images again.
 *
 * Stored in the plugin cache (`getCache`), not in a file of its own: it is the one store that every
 * query worker thread reads and writes (jobs run in the thread whose query created them), it exists
 * in both cache layouts, it is deleted with the other caches whenever they are invalidated, and its
 * writes become permanent with the run's nodes (a record of an interrupted run is reverted with
 * them, like the rest of the run's cache writes).
 *
 * A record is keyed by the job without its inputs' contents (name, input paths, output directory,
 * args, plugin name), and holds the content digest it completed with: a job whose input changed
 * replaces the record of its earlier version instead of adding one. Records whose inputs or output
 * directory are gone are deleted at the start of the next run (`pruneCompletedJobs`), from an index
 * the main thread keeps (query workers report their records to it, see `takeReportedJobs`).
 */
const JOBS_CACHE = "little-gatsby-jobs"
const INDEX_KEY = "index"

export interface JobRecord {
  /** the job's content digest (with its inputs' contents) */
  digest: string
  result: unknown
}

/** [record key, output directory, ...input paths] */
export type JobIndexEntry = string[]

/** the main thread's index, once read (`pruneCompletedJobs`) */
let index: Map<string, JobIndexEntry> | undefined
let indexChanged = false
/** entries reported before the index was read (main thread), or not yet reported (workers) */
let unindexed: JobIndexEntry[] = []

// (written with the other buffered cache writes: before a node persist commits them)
onPersistCaches(() => {
  if (!index || !isMainThread) return
  for (const entry of unindexed) index.set(entry[0]!, entry)
  unindexed = []
  if (!indexChanged) return
  indexChanged = false
  void getCache(JOBS_CACHE).set(INDEX_KEY, [...index.values()])
})

const cache = () => getCache(JOBS_CACHE)

export function jobRecordKey(job: {
  name: string
  inputPaths: string[]
  outputDir: string
  args: unknown
  plugin: string
}): string {
  return createContentDigest(job)
}

export async function readJobRecord(key: string): Promise<JobRecord | undefined> {
  try {
    const record = await cache().get<JobRecord>(key)
    return record && typeof record.digest === "string" ? record : undefined
  } catch {
    return undefined
  }
}

export async function writeJobRecord(key: string, record: JobRecord): Promise<void> {
  try {
    await cache().set(key, record)
  } catch {
    // (a result the cache can't encode: the job runs again next time)
  }
}

/** a record was written or reused: kept in the index (main thread) or reported to it (workers) */
export function indexJobRecord(entry: JobIndexEntry) {
  if (isMainThread) addJobIndexEntries([entry])
  else unindexed.push(entry)
}

/** a query worker's records since it last reported them (sent to the main thread) */
export function takeReportedJobs(): JobIndexEntry[] | undefined {
  if (!unindexed.length) return undefined
  const entries = unindexed
  unindexed = []
  return entries
}

/** the main thread: records written or reused (by a query worker) */
export function addJobIndexEntries(entries: JobIndexEntry[]) {
  if (!index) {
    unindexed.push(...entries)
    return
  }
  for (const entry of entries) index.set(entry[0]!, entry)
  if (entries.length) indexChanged = true
}

/**
 * Reads the index and deletes the records whose output directory or inputs no longer exist (main
 * thread, once the cache is initialized at the start of a run). Returns the number deleted.
 */
export async function pruneCompletedJobs(): Promise<number> {
  index = undefined
  const c = cache()
  let stored: unknown
  try {
    stored = await c.get(INDEX_KEY)
  } catch {}
  const next = new Map<string, JobIndexEntry>()
  let pruned = 0
  for (const entry of Array.isArray(stored) ? (stored as JobIndexEntry[]) : []) {
    if (!Array.isArray(entry) || entry.length < 2) continue
    const [key, ...paths] = entry
    if (paths.every((p) => fs.existsSync(p))) next.set(key!, entry)
    else {
      await c.del(key!)
      pruned++
    }
  }
  index = next
  indexChanged = pruned > 0
  addJobIndexEntries(unindexed.splice(0))
  return pruned
}

/** the content hashes of input files, by path (valid while size and mtime are the same) */
const fileHashes = new Map<string, { size: number; mtimeMs: number; hash: Promise<string> }>()

/**
 * The digest of an input file's content (Gatsby's `createFileHash`: sha1), so a file that was only
 * touched is not processed again. Hashed once per process while its size and mtime stay the same.
 * A path that can't be read (missing, a directory) gets the digest of the path.
 */
export function inputFileDigest(file: string): Promise<string> {
  let stat: fs.Stats
  try {
    stat = fs.statSync(file)
  } catch {
    fileHashes.delete(file)
    return Promise.resolve(createContentDigest(file))
  }
  const known = fileHashes.get(file)
  if (known && known.size === stat.size && known.mtimeMs === stat.mtimeMs) return known.hash
  const hash = new Promise<string>((resolve, reject) => {
    const h = crypto.createHash("sha1")
    fs.createReadStream(file)
      .on("error", reject)
      .on("data", (chunk) => h.update(chunk))
      .on("end", () => resolve(h.digest("hex")))
  }).catch(() => {
    if (fileHashes.get(file)?.hash === hash) fileHashes.delete(file)
    return createContentDigest(file)
  })
  fileHashes.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, hash })
  return hash
}
