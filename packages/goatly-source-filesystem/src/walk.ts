import fs from "node:fs"
import path from "node:path"
import type { IgnoreMatcher } from "./ignore"

export interface Entry {
  path: string
  stats: fs.Stats
}

/**
 * The files and directories under `root` (and `root` itself) that are not ignored, in the order
 * chokidar 3's first scan reports them to gatsby-source-filesystem: a directory before what it
 * holds. Symbolic links are followed (broken ones skipped); a link to a directory that contains
 * it is not followed again. Files that chokidar 3 skips are skipped: those that their owner can't
 * read. So are FIFOs, sockets and devices (gatsby-source-filesystem waits for a FIFO's end forever).
 */
export function walk(root: string, isIgnored: IgnoreMatcher): Entry[] {
  const entries: Entry[] = []
  let stats: fs.Stats
  try {
    stats = fs.statSync(root)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return entries
    throw e
  }
  if (isIgnored.scan(root, undefined, stats)) return entries
  entries.push({ path: root, stats })
  if (stats.isDirectory()) {
    const real = realpath(root)
    scan(root, real, new Set([real]), isIgnored, entries)
  }
  return entries
}

function realpath(dir: string): string {
  try {
    return fs.realpathSync(dir)
  } catch {
    return dir
  }
}

/** chokidar 3's test of a file's permissions: the read bit of the first digit of its octal mode */
function readable({ mode }: fs.Stats): boolean {
  const digit = Number.parseInt((mode & 0o777).toString(8)[0]!, 10)
  return (digit & 4) !== 0
}

/** `realDir`: the real path of `dir`; `ancestors`: the real paths of `dir` and of its parents */
function scan(
  dir: string,
  realDir: string,
  ancestors: Set<string>,
  isIgnored: IgnoreMatcher,
  entries: Entry[],
) {
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "EACCES" || code === "EPERM" || code === "ENOTDIR") return
    throw e
  }
  for (const name of names) {
    const full = path.join(dir, name)
    let lstat: fs.Stats
    let stats: fs.Stats
    try {
      lstat = fs.lstatSync(full)
      stats = lstat.isSymbolicLink() ? fs.statSync(full) : lstat
    } catch {
      continue // deleted while scanning, or a broken link
    }
    if (!stats.isFile() && !stats.isDirectory()) continue
    const link = lstat !== stats
    if (!link && stats.isFile() && !readable(lstat)) continue
    if (isIgnored.scan(full, lstat, stats)) continue
    if (stats.isDirectory()) {
      const real = link ? realpath(full) : path.join(realDir, name)
      if (ancestors.has(real)) continue
      entries.push({ path: full, stats })
      ancestors.add(real)
      scan(full, real, ancestors, isIgnored, entries)
      ancestors.delete(real)
    } else entries.push({ path: full, stats })
  }
}
