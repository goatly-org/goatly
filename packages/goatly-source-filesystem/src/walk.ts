import fs from "node:fs"
import path from "node:path"

export interface Entry {
  path: string
  stats: fs.Stats
}

/**
 * The files and directories under `root` (and `root` itself) that are not ignored, in the order
 * chokidar 3's first scan reports them to gatsby-source-filesystem: a directory before what it
 * holds. Symbolic links are followed (broken ones skipped); a link to a directory that contains
 * it is not followed again.
 */
export function walk(root: string, isIgnored: (p: string, stats?: fs.Stats) => boolean): Entry[] {
  const entries: Entry[] = []
  let stats: fs.Stats
  try {
    stats = fs.statSync(root)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return entries
    throw e
  }
  if (isIgnored(root, stats)) return entries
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

/** `realDir`: the real path of `dir`; `ancestors`: the real paths of `dir` and of its parents */
function scan(
  dir: string,
  realDir: string,
  ancestors: Set<string>,
  isIgnored: (p: string, stats?: fs.Stats) => boolean,
  entries: Entry[],
) {
  let dirents: fs.Dirent[]
  try {
    dirents = fs.readdirSync(dir, { withFileTypes: true })
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "EACCES" || code === "EPERM" || code === "ENOTDIR") return
    throw e
  }
  for (const dirent of dirents) {
    const full = path.join(dir, dirent.name)
    const link = dirent.isSymbolicLink()
    if (!link && !dirent.isFile() && !dirent.isDirectory()) continue
    // (stats only for links, like chokidar: they decide what the link is)
    let stats: fs.Stats | undefined
    if (link) {
      try {
        stats = fs.statSync(full)
      } catch {
        continue
      }
      if (!stats.isFile() && !stats.isDirectory()) continue
    }
    if (isIgnored(full, stats)) continue
    try {
      stats ??= fs.statSync(full)
    } catch {
      continue // deleted while scanning
    }
    if (stats.isDirectory()) {
      const real = link ? realpath(full) : path.join(realDir, dirent.name)
      if (ancestors.has(real)) continue
      entries.push({ path: full, stats })
      ancestors.add(real)
      scan(full, real, ancestors, isIgnored, entries)
      ancestors.delete(real)
    } else entries.push({ path: full, stats })
  }
}
