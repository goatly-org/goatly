import fs from "node:fs"
import path from "node:path"

/** mkdirs in flight at a time (each one is a round trip through the libuv threadpool) */
const MKDIR_CONCURRENCY = 16

/** directories remembered as created (bounded: the pages of a large site have more) */
const MAX_KNOWN = 16_384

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
 */
export function createDirectoryMaker(root: string) {
  root = path.resolve(root)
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
  return {
    /** creates `dirs` (and their parents under the root); never rejects */
    async ensure(dirs: Iterable<string>): Promise<void> {
      const all: Array<Promise<void>> = []
      for (const dir of dirs) all.push(make(path.resolve(dir)))
      await Promise.all(all)
    },
  }
}
