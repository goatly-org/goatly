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
  /** the main thread created the page's directories (see createDirectoriesAhead) */
  dirsMade?: boolean
}

/**
 * The directories `tasks` write into that may not exist yet: a page's HTML and page-data
 * directories – unless the page was built before: its page-data.json was read (its result is
 * cached), or an earlier build wrote its files (so do pages whose result the renderer reads). Then
 * both are there (if not, the renderer creates them when the write fails), and its page-data.json is
 * written again only if its static queries changed. Nor those the main thread created already.
 */
export function outputDirs(tasks: Iterable<OutputFiles>): string[] {
  const dirs = new Set<string>()
  for (const task of tasks) {
    if (task.pageDataStaticQueryHashes !== undefined || task.filesExist || task.dirsMade) continue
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

/** items whose directories are made ahead of the next one handed out to the query workers */
const AHEAD_ITEMS = 512
/**
 * the main thread makes directories until this long (ms) has passed, then other work gets a turn:
 * a worker has one batch at a time, and one that finishes it meanwhile waits for the next (with 2
 * ms, builds of large pages were no faster than with the workers' own mkdirs)
 */
const AHEAD_SLICE_MS = 0.5
/**
 * the items whose directories are asked for at a time: through the thread pool, they are made
 * together (MKDIR_CONCURRENCY at a time), and the next ones wait for them
 */
const AHEAD_CHUNK = 8

/**
 * Creates the output directories of the pages query workers are about to build, in the main
 * thread and ahead of handing the pages out, instead of in the workers. A large site writes all
 * its pages into a few directories (`public/posts/<slug>/`, `public/page-data/posts/<slug>/`), and a
 * mkdir holds its parent directory's lock: workers that create their pages' directories in the
 * same parent at the same time wait for each other. On ext4, a mkdir took 17–19 µs of CPU from one
 * thread and 31–35 µs from three (210,000 directories: 6.5–7.4 s of CPU instead of 3.5–3.9 s), and
 * the slow ones (50 µs and more) made the workers hand their mkdirs to the thread pool and wait for
 * them. The main thread mostly waits for the workers meanwhile, and makes them alone.
 *
 * `handedOut(next)`: the items before `next` were handed out – the directories of the items up to
 * AHEAD_ITEMS after it are made, a slice of about AHEAD_SLICE_MS at a time (the main thread
 * hands out pages in between). `made(item)` is told for each item whose directories exist: the
 * worker that renders it doesn't make them. An item handed out before is not told, and its worker
 * makes them as before. Synchronous mkdirs while the disk is fast; on a slow one through the
 * thread pool, as createDirectoryMaker does it (and a directory it can't create is left to the
 * renderer: it creates missing directories when a write fails). Then the next directories wait
 * until those are made: the maker tries the disk again with synchronous mkdirs now and then, and
 * one that waits for the parent directory's lock behind the pool's own mkdirs is slow. The main
 * thread loses its CPU to the workers on a machine with few cores, and then finds mkdirs slow: on 2
 * CPUs, a fifth to a quarter of a site's pages had their directories made through the pool while
 * the tries didn't wait, and 6–8% since.
 */
export function createDirectoriesAhead<T>(
  root: string,
  items: readonly T[],
  options: {
    /** the directories the item's page writes into that may not exist (none: nothing to make) */
    dirsOf(item: T): readonly string[] | undefined
    made(item: T): void
    /** (tests: the clock, the synchronous mkdir of a disk, and how the next slice runs) */
    now?: () => number
    mkdirSync?: (dir: string, options?: { recursive: true }) => unknown
    schedule?: (next: () => void) => void
  },
) {
  const now = options.now ?? (() => performance.now())
  const schedule = options.schedule ?? ((next: () => void) => void setImmediate(next))
  const maker = createDirectoryMaker(root, { sync: true, now, mkdirSync: options.mkdirSync })
  /** the next item whose directories are made, and the item before which they are */
  let at = 0
  let until = 0
  let scheduled = false
  let stopped = false
  /** directories are being made through the thread pool: the next ones wait for them */
  let waiting = false
  const next = () => {
    if (at < until && !scheduled && !waiting && !stopped) {
      scheduled = true
      schedule(step)
    }
  }
  const step = () => {
    scheduled = false
    if (stopped) return
    const deadline = now() + AHEAD_SLICE_MS
    while (at < until) {
      const chunk: T[] = []
      const dirs: string[] = []
      for (const end = Math.min(until, at + AHEAD_CHUNK); at < end;) {
        const item = items[at++]!
        const of = options.dirsOf(item)
        if (!of?.length) continue
        chunk.push(item)
        dirs.push(...of)
      }
      const pending = dirs.length ? maker.ensure(dirs) : undefined
      if (pending) {
        waiting = true
        void pending.then(() => {
          waiting = false
          if (stopped) return
          for (const item of chunk) options.made(item)
          next()
        })
        return
      }
      for (const item of chunk) options.made(item)
      if (now() >= deadline) break
    }
    next()
  }
  return {
    handedOut(handed: number) {
      // (those handed out already are their workers' to make)
      at = Math.max(at, handed)
      until = Math.max(until, Math.min(items.length, handed + AHEAD_ITEMS))
      next()
    },
    /** no more directories are made (the run ended) */
    stop() {
      stopped = true
    },
  }
}
