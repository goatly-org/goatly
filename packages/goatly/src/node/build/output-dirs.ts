import fs from "node:fs"
import path from "node:path"
import { performance } from "node:perf_hooks"

/** mkdirs in flight at a time (each one is a round trip through the libuv threadpool) */
const MKDIR_CONCURRENCY = 16

/** directories remembered as created (bounded: the pages of a large site have more) */
const MAX_KNOWN = 16_384

/**
 * A synchronous mkdir is slow when it takes this long (ms): on a local disk it takes 5–10 µs; on a
 * bind mount of Docker Desktop or a network drive milliseconds; in a container at its memory limit
 * a tenth of a millisecond and more (the kernel frees memory for the directory first). From there
 * on the thread pool is the faster way: it runs 16 at a time, on CPUs the thread doesn't use.
 */
const SLOW_MKDIR_MS = 0.05
/**
 * The disk is slow when SLOW_MKDIRS of MKDIRS_MEASURED mkdirs in a row are (one that takes long
 * now and then is the thread losing its CPU, not the disk)
 */
const MKDIRS_MEASURED = 32
const SLOW_MKDIRS = 8
/**
 * While the mkdirs go through the pool, the disk is tried again after this many directories, with
 * synchronous ones, like a page's file (see createPageWriter): MKDIRS_MEASURED of them without
 * SLOW_MKDIRS_TRIED slow ones make them synchronous again; otherwise the next try comes after
 * twice as many directories (at most PROBE_EVERY_MAX).
 */
const PROBE_EVERY = 1024
const PROBE_EVERY_MAX = 65_536
const SLOW_MKDIRS_TRIED = 2

/** The files of a render task, as far as creating their directories is concerned. */
export interface OutputFiles {
  htmlFile: string
  pageDataFile: string
  pageDataStaticQueryHashes?: string
  /** an earlier build wrote the page's files (see writePageFile) */
  filesExist?: boolean
}

/**
 * The directories `tasks` write into that may not exist yet: a page's HTML and page-data
 * directories – unless the page was built before: its page-data.json was read (its result is
 * cached), or an earlier build wrote its files (so do pages whose result the renderer reads). Then
 * both are there (if not, the renderer creates them when the write fails), and its page-data.json is
 * written again only if its static queries changed.
 */
export function outputDirs(tasks: Iterable<OutputFiles>): string[] {
  const dirs = new Set<string>()
  for (const task of tasks) {
    if (task.pageDataStaticQueryHashes !== undefined || task.filesExist) continue
    dirs.add(path.dirname(task.htmlFile))
    dirs.add(path.dirname(task.pageDataFile))
  }
  return [...dirs]
}

/**
 * Creates the output directories of pages before they are rendered (instead of a recursive mkdir
 * per file in the renderer): each directory once, its parent first, with a plain mkdir – a
 * recursive one walks up the path when the directory is new. Directories under `root` only (the
 * public directory, created first); others are created recursively.
 *
 * `sync` (the thread renders the pages itself, and waits for the directories): they are created
 * synchronously while that is fast. A mkdir through libuv's thread pool costs the thread that asks
 * for it more than making the directory itself – 30 µs to hand it over and take the answer, on a
 * machine whose cores are busy, against 5–10 µs – and the thread waits for the answers of a batch
 * with nothing else to do: 5% of a query worker's time, and 2% idle. While the disk is slow (see
 * SLOW_MKDIR_MS: every synchronous mkdir is measured) the mkdirs go through the pool, 16 at a
 * time, as without `sync`.
 */
export function createDirectoryMaker(
  root: string,
  options: {
    sync?: boolean
    /** (tests: the clock and the synchronous mkdir of a disk) */
    now?: () => number
    mkdirSync?: (dir: string, options?: { recursive: true }) => unknown
  } = {},
) {
  root = path.resolve(root)
  const now = options.now ?? (() => performance.now())
  const mkdirSync = options.mkdirSync ?? fs.mkdirSync
  /** created (or being created): a directory's children wait for it */
  const known = new Map<string, Promise<void>>()
  let active = 0
  const waiting: Array<() => void> = []
  const limited = async (mkdir: () => Promise<unknown>) => {
    // (a finished mkdir hands its slot to the next one waiting: `active` stays as it is)
    if (active >= MKDIR_CONCURRENCY) await new Promise<void>((resolve) => waiting.push(resolve))
    else active++
    try {
      await mkdir()
    } catch (e) {
      // (left to the renderer: it creates the directory when the write fails, or reports why not)
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e
    } finally {
      const next = waiting.shift()
      if (next) next()
      else active--
    }
  }
  const make = (dir: string): Promise<void> => {
    let made = known.get(dir)
    if (made) return made
    if (known.size >= MAX_KNOWN) known.clear()
    const parent = path.dirname(dir)
    const inRoot = parent === root || parent.startsWith(root + path.sep)
    made =
      dir === root || !inRoot
        ? limited(() => fs.promises.mkdir(dir, { recursive: true }))
        : make(parent).then(() => limited(() => fs.promises.mkdir(dir)))
    // (a failed directory is tried again by the next page that needs it)
    made = made.catch(() => {
      known.delete(dir)
    })
    known.set(dir, made)
    return made
  }
  /** `sync`: the directories made synchronously */
  const done = new Set<string>()
  /** whether mkdirs are synchronous now (`sync`, and the disk is fast) */
  let sync = options.sync === true
  /** the synchronous mkdirs being measured: how many, and how many of them were slow */
  let measured = 0
  let slow = 0
  /** the disk is being tried again (see PROBE_EVERY) */
  let trying = false
  /** through the pool: directories since the disk was tried, and how many until the next try */
  let sinceProbe = 0
  let probeEvery = PROBE_EVERY
  const makeSync = (dir: string) => {
    if (done.size >= MAX_KNOWN) done.clear()
    try {
      mkdirSync(dir)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === "ENOENT") {
        // (its parent is new, too: the first page of a directory)
        try {
          mkdirSync(dir, { recursive: true })
        } catch {
          // (left to the renderer: it creates the directory when the write fails, or reports why not)
          return
        }
      } else if (code !== "EEXIST") return
    }
    done.add(dir)
  }
  /** a synchronous mkdir took `ms` */
  const measure = (ms: number) => {
    if (ms >= SLOW_MKDIR_MS && ++slow >= (trying ? SLOW_MKDIRS_TRIED : SLOW_MKDIRS)) {
      // slow: through the pool from here on
      sync = trying = false
      sinceProbe = measured = slow = 0
    } else if (++measured >= MKDIRS_MEASURED) {
      // (fast: when it gets slow again, the first try comes as soon as it did the first time)
      if (trying) probeEvery = PROBE_EVERY
      trying = false
      measured = slow = 0
    }
  }
  const ensureAsync = async (dirs: Iterable<string>): Promise<void> => {
    const all: Array<Promise<void>> = []
    for (const dir of dirs) all.push(make(path.resolve(dir)))
    await Promise.all(all)
  }
  return {
    /**
     * Creates `dirs` (and their parents under the root); never rejects. Undefined: they are
     * created (`sync`), there is nothing to wait for.
     */
    ensure(dirs: Iterable<string>): Promise<void> | undefined {
      if (options.sync !== true) return ensureAsync(dirs)
      /** the directories that go through the pool (the disk is slow) */
      let pooled: string[] | undefined
      for (const dir of dirs) {
        const resolved = path.resolve(dir)
        if (done.has(resolved)) continue
        if (!sync) {
          if (++sinceProbe < probeEvery) {
            ;(pooled ??= []).push(resolved)
            continue
          }
          // (the disk is tried again; still slow, the next try comes later)
          sync = trying = true
          measured = slow = 0
          probeEvery = Math.min(PROBE_EVERY_MAX, 2 * probeEvery)
        }
        const start = now()
        makeSync(resolved)
        measure(now() - start)
      }
      if (!pooled) return undefined
      const made = pooled
      // (made, they need not be asked for again – unless one failed: see `make`)
      return ensureAsync(made).then(() => {
        for (const dir of made) if (known.has(dir)) done.add(dir)
      })
    },
  }
}
