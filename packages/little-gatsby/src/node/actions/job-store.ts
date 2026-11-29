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
 * replaces the record of its earlier version instead of adding one. The main thread keeps an index
 * of the records (query workers report theirs to it, see `takeReportedJobs`), each with the run
 * that last wrote or reused it. At the start of the next run (`pruneCompletedJobs`) it deletes the
 * records whose inputs or output directory are gone, and those superseded: a job of the same name,
 * inputs, output directory and plugin with other args (e.g. another image width) was used in a
 * later run. (A page that uses the same image with other args, and whose query did not run again,
 * loses its record that way: it is processed again once its query runs – never a stale result.)
 */
const JOBS_CACHE = "little-gatsby-jobs"
const INDEX_KEY = "index"

export interface JobRecord {
  /** the job's content digest (with its inputs' contents) */
  digest: string
  result: unknown
}

export interface JobIndexEntry {
  /** the record's key (`jobRecordKey`) */
  key: string
  /** the job without its args (`jobGroupKey`): a later run's record of the group supersedes it */
  group: string
  /** the output directory and the input paths: the record is deleted once one of them is gone */
  paths: string[]
  /** the run that last wrote or reused it (set by the main thread) */
  run?: number
}

interface StoredIndex {
  run: number
  entries: JobIndexEntry[]
}

/** the main thread's index, once read (`pruneCompletedJobs`) */
let index: Map<string, JobIndexEntry> | undefined
/** the current run's number (main thread, once the index was read) */
let run = 0
let indexChanged = false
/** entries reported before the index was read (main thread), or not yet reported (workers) */
let unindexed: JobIndexEntry[] = []

// (written with the other buffered cache writes: before a node persist commits them)
onPersistCaches(() => {
  if (!index || !isMainThread) return
  addJobIndexEntries(unindexed.splice(0))
  if (!indexChanged) return
  indexChanged = false
  const stored: StoredIndex = { run, entries: [...index.values()] }
  void getCache(JOBS_CACHE).set(INDEX_KEY, stored)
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

export function jobGroupKey(job: {
  name: string
  inputPaths: string[]
  outputDir: string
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
  for (const entry of entries) index.set(entry.key, { ...entry, run })
  if (entries.length) indexChanged = true
}

/**
 * Reads the index and deletes the records whose output directory or inputs no longer exist, or
 * that are superseded (main thread, once the cache is initialized at the start of a run). Returns
 * the number deleted.
 */
export async function pruneCompletedJobs(): Promise<number> {
  index = undefined
  const c = cache()
  let stored: Partial<StoredIndex> | undefined
  try {
    stored = await c.get<StoredIndex>(INDEX_KEY)
  } catch {}
  const entries = (Array.isArray(stored?.entries) ? stored.entries : []).filter(
    (e) => e && typeof e.key === "string" && Array.isArray(e.paths),
  )
  const latest = new Map<string, number>()
  for (const e of entries) latest.set(e.group, Math.max(latest.get(e.group) ?? 0, e.run ?? 0))
  const next = new Map<string, JobIndexEntry>()
  let pruned = 0
  for (const entry of entries) {
    if ((entry.run ?? 0) >= latest.get(entry.group)! && entry.paths.every((p) => fs.existsSync(p)))
      next.set(entry.key, entry)
    else {
      await c.del(entry.key)
      pruned++
    }
  }
  index = next
  run = (typeof stored?.run === "number" ? stored.run : 0) + 1
  indexChanged = pruned > 0
  addJobIndexEntries(unindexed.splice(0))
  return pruned
}

/** the content hashes of input files, by path (valid while size and mtime are the same) */
const fileHashes = new Map<string, { size: number; mtimeMs: number; hash: Promise<string> }>()

// (each hash holds a file open: thousands of jobs at once would run out of file descriptors)
const MAX_HASHING = 8
let hashing = 0
const hashQueue: Array<() => void> = []

async function hashFile(file: string): Promise<string> {
  if (hashing >= MAX_HASHING) await new Promise<void>((resolve) => hashQueue.push(resolve))
  else hashing++
  try {
    return await new Promise<string>((resolve, reject) => {
      const h = crypto.createHash("sha1")
      let digest: string | undefined
      // (resolved once the file is closed: the next one is opened only then)
      fs.createReadStream(file)
        .on("error", reject)
        .on("data", (chunk) => h.update(chunk))
        .on("end", () => (digest = h.digest("hex")))
        .on("close", () => (digest ? resolve(digest) : reject(new Error(`${file}: not read`))))
    })
  } finally {
    // (the slot passes to the next file waiting, if any)
    const next = hashQueue.shift()
    if (next) next()
    else hashing--
  }
}

/**
 * The digest of an input file's content (Gatsby's `createFileHash`: sha1), so a file that was only
 * touched is not processed again. Hashed once per process while its size and mtime stay the same.
 * `undefined` for a path whose content can't be hashed (missing, a directory, unreadable, or an
 * error such as EMFILE): such a job is neither reused from an earlier build nor recorded for a
 * later one (`fallbackDigest` dedupes it within the process).
 */
export function inputFileDigest(file: string): Promise<string | undefined> {
  let stat: fs.Stats
  try {
    stat = fs.statSync(file)
  } catch {
    fileHashes.delete(file)
    return Promise.resolve(undefined)
  }
  if (!stat.isFile()) return Promise.resolve(undefined)
  const known = fileHashes.get(file)
  if (known && known.size === stat.size && known.mtimeMs === stat.mtimeMs) return known.hash
  const hash = hashFile(file)
  fileHashes.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, hash })
  // (a failed hash is not remembered: tried again by the next job)
  return hash.catch(() => {
    if (fileHashes.get(file)?.hash === hash) fileHashes.delete(file)
    return undefined
  })
}

/** the digest of an input `inputFileDigest` can't hash, for this process: path, size and mtime */
export function fallbackDigest(file: string): string {
  try {
    const { size, mtimeMs } = fs.statSync(file)
    return createContentDigest({ file, size, mtimeMs })
  } catch {
    return createContentDigest(file)
  }
}
