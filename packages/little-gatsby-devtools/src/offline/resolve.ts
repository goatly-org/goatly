import fs from "node:fs"
import path from "node:path"
import { OpenError, SQLITE_MESSAGE } from "./errors"

// Finding the logfile store a path names: a store file, a store directory, a .cache directory, a
// site, or an archive of any of those. Reads only (magic bytes through "r" fds, stat, readdir);
// gatsby-config is never executed (a custom `logFileDataStore({ dir })` is reached by its dir).

export type StoreHit =
  | { kind: "logfile"; dir: string; cacheRoot: string | null; mtimeMs: number }
  /** recognised to say so: the offline tools read logfile stores only */
  | { kind: "sqlite"; file: string; cacheRoot: string | null; mtimeMs: number }
export type LogFileHit = Extract<StoreHit, { kind: "logfile" }>
export type ResolvedInput =
  | { archive: string; hits?: never }
  | { archive?: never; hits: StoreHit[] }

export type FileKind =
  | "gzip"
  | "zip"
  | "tar"
  | "sqlite"
  | "logfile-index"
  | "logfile-log"
  | "logfile-data"
  | null

/** depth of the search in an extracted archive */
export const MAX_DEPTH = 6

const INDEX_MAGIC = "LGLOG"
const LOG_MAGIC = "LGLOGD"
const SQLITE_MAGIC = "SQLite format 3\0"

/** the first bytes of a file (fewer when it is shorter) */
export function readHead(file: string, length: number): Buffer {
  const fd = fs.openSync(file, "r")
  try {
    const head = Buffer.alloc(length)
    const n = fs.readSync(fd, head, 0, length, 0)
    return head.subarray(0, n)
  } finally {
    fs.closeSync(fd)
  }
}

const startsWith = (head: Buffer, magic: string | number[]) =>
  head.length >= magic.length &&
  (typeof magic === "string"
    ? head.toString("latin1", 0, magic.length) === magic
    : magic.every((b, i) => head[i] === b))

/** a data file's name (as the extractor writes them) */
const DATA_NAME = /^data-[0-9a-z][0-9a-z-]*$/i

/**
 * what a file is, by its name for data files (their first bytes are a record's length: anything,
 * archive magic too), then by its magic bytes (and the name for old tars)
 */
export function sniffFile(file: string): FileKind {
  const head = readHead(file, 512 + 8)
  if (DATA_NAME.test(path.basename(file))) return "logfile-data"
  if (startsWith(head, [0x1f, 0x8b])) return "gzip"
  if (startsWith(head, "PK\x03\x04") || startsWith(head, "PK\x05\x06")) return "zip"
  if (head.toString("latin1", 257, 262) === "ustar") return "tar"
  if (startsWith(head, SQLITE_MAGIC)) return "sqlite"
  if (startsWith(head, LOG_MAGIC)) return "logfile-log"
  if (startsWith(head, INDEX_MAGIC)) return "logfile-index"
  const name = path.basename(file)
  if (/^data-./.test(name)) return "logfile-data"
  if (/\.tar$/i.test(name)) return "tar"
  return null
}

/** the .cache directory of a store in its default place (`<cacheRoot>/data/logfile`) */
function cacheRootOf(dir: string) {
  return path.basename(dir) === "logfile" && path.basename(path.dirname(dir)) === "data"
    ? path.dirname(path.dirname(dir))
    : null
}

const isFile = (file: string, follow: boolean) => {
  try {
    return (follow ? fs.statSync(file) : fs.lstatSync(file)).isFile()
  } catch {
    return false
  }
}

const isDir = (dir: string) => {
  try {
    return fs.statSync(dir).isDirectory()
  } catch {
    return false
  }
}

/** an fs error as an OpenError NOT_FOUND ("cannot be read") */
function unreadable(file: string, error: unknown): OpenError {
  return new OpenError(
    "NOT_FOUND",
    `${file}: cannot be read (${(error as NodeJS.ErrnoException).code ?? (error as Error).message})`,
    { cause: error },
  )
}

/** a logfile store directory: an index file, or data files and an index log (never persisted) */
function logfileHit(dir: string, follow: boolean) {
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return null
  }
  const index = path.join(dir, "index")
  let head: Buffer | null = null
  if (names.includes("index") && isFile(index, follow))
    try {
      head = readHead(index, 6)
    } catch (error) {
      throw unreadable(index, error)
    }
  const hasIndex = !!head && startsWith(head, INDEX_MAGIC) && !startsWith(head, LOG_MAGIC)
  const data = names.filter((n) => /^data-./.test(n) && isFile(path.join(dir, n), follow))
  if (!hasIndex && !(data.length && names.includes("index-log"))) return null
  let mtimeMs = 0
  for (const name of [hasIndex ? "index" : "", "index-log", ...data]) {
    if (!name || !names.includes(name)) continue
    try {
      mtimeMs = Math.max(mtimeMs, fs.lstatSync(path.join(dir, name)).mtimeMs)
    } catch {}
  }
  return { kind: "logfile", dir, cacheRoot: cacheRootOf(dir), mtimeMs } satisfies StoreHit
}

function sqliteHit(file: string, follow: boolean) {
  if (!isFile(file, follow)) return null
  const dir = path.dirname(file)
  let mtimeMs: number
  try {
    mtimeMs = fs.lstatSync(file).mtimeMs
  } catch (error) {
    throw unreadable(file, error)
  }
  return {
    kind: "sqlite",
    file,
    cacheRoot: path.basename(dir) === "data" ? path.dirname(dir) : null,
    mtimeMs,
  } satisfies StoreHit
}

/**
 * The store(s) an input names, or the archive to extract first. `deep`: also search
 * subdirectories (an extracted archive: depth ≤ MAX_DEPTH, symlinks never followed, node_modules
 * skipped). Throws OpenError NOT_FOUND / NOT_A_STORE.
 */
export function resolveStoreInput(input: string, options: { deep?: boolean } = {}): ResolvedInput {
  const abs = path.resolve(input)
  let stat: fs.Stats
  try {
    stat = fs.statSync(abs)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    throw new OpenError(
      "NOT_FOUND",
      code === "ENOENT" ? `${abs}: no such file or directory` : `${abs}: cannot be read (${code})`,
      { cause: error },
    )
  }
  if (stat.isDirectory()) return { hits: findInDirectory(abs, options.deep === true) }
  if (!stat.isFile())
    throw new OpenError("NOT_A_STORE", `${abs}: not a file or directory (a device, socket or pipe)`)
  return resolveFile(abs)
}

function resolveFile(file: string): ResolvedInput {
  let kind: FileKind
  try {
    kind = sniffFile(file)
  } catch (error) {
    throw unreadable(file, error)
  }
  const dir = path.dirname(file)
  switch (kind) {
    case "gzip":
    case "zip":
    case "tar":
      return { archive: file }
    case "sqlite":
      if (path.basename(file) === "caches.sqlite")
        throw new OpenError(
          "NOT_A_STORE",
          `${file}: this is little-gatsby's plugin cache (caches.sqlite), not the node store`,
        )
      return { hits: [sqliteHit(file, true)!] }
    case "logfile-index":
    case "logfile-log":
    case "logfile-data":
      return {
        hits: [
          logfileHit(dir, true) ?? {
            kind: "logfile",
            dir,
            cacheRoot: cacheRootOf(dir),
            mtimeMs: fs.statSync(file).mtimeMs,
          },
        ],
      }
  }
  throw new OpenError(
    "NOT_A_STORE",
    `${file}: not a logfile store file (index, index-log, data-*) or a .tar, .tar.gz/.tgz or .zip archive`,
  )
}

function findInDirectory(dir: string, deep: boolean): StoreHit[] {
  const hits: StoreHit[] = []
  const add = (hit: StoreHit | null) => {
    if (!hit) return
    const key = hit.kind === "logfile" ? hit.dir : hit.file
    if (!hits.some((h) => (h.kind === "logfile" ? h.dir : h.file) === key)) hits.push(hit)
  }
  // the given directory follows symlinks (the user's own paths); the search of an extraction never
  if (!deep) {
    add(logfileHit(dir, true))
    add(logfileHit(path.join(dir, "data", "logfile"), true))
    add(logfileHit(path.join(dir, ".cache", "data", "logfile"), true))
    add(sqliteHit(path.join(dir, "nodes.sqlite"), true))
    add(sqliteHit(path.join(dir, "data", "nodes.sqlite"), true))
    add(sqliteHit(path.join(dir, ".cache", "data", "nodes.sqlite"), true))
  } else {
    const queue: [string, number][] = [[dir, 0]]
    for (let next = 0; next < queue.length; next++) {
      const [current, depth] = queue[next]!
      add(logfileHit(current, false))
      add(sqliteHit(path.join(current, "nodes.sqlite"), false))
      if (depth >= MAX_DEPTH) continue
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(current, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name)))
        if (entry.isDirectory() && entry.name !== "node_modules")
          queue.push([path.join(current, entry.name), depth + 1])
    }
  }
  if (hits.length) return hits
  const cache = [path.join(dir, ".cache"), dir].find(
    (d) =>
      isDir(d) &&
      (path.basename(d) === ".cache" || isFile(path.join(d, "little-gatsby-cache.json"), true)),
  )
  if (cache)
    throw new OpenError(
      "NOT_A_STORE",
      `${cache}: the cache holds no node store (cleaned, or a store without files)`,
    )
  const looked = deep
    ? `${dir} and its subdirectories (depth ≤ ${MAX_DEPTH})`
    : [dir, path.join(dir, "data", "logfile"), path.join(dir, ".cache", "data", "logfile")].join(
        ", ",
      )
  throw new OpenError(
    "NOT_A_STORE",
    `no logfile store found: looked for an index file (or data-* and index-log files) in ${looked}`,
  )
}

/**
 * The logfile store to open: the newest when there are several (with a note). Throws OpenError
 * SQLITE when only a SQLite node store was found.
 */
export function pickStore(hits: StoreHit[]): { hit: LogFileHit; notes: string[] } {
  const logfiles = hits
    .filter((h): h is LogFileHit => h.kind === "logfile")
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
  const sqlite = hits.filter((h) => h.kind === "sqlite")
  if (!logfiles.length) {
    if (sqlite.length) throw new OpenError("SQLITE", `${sqlite[0]!.file}: ${SQLITE_MESSAGE}`)
    throw new OpenError("NOT_A_STORE", "no logfile store found")
  }
  const notes: string[] = []
  const hit = logfiles[0]!
  if (logfiles.length > 1)
    notes.push(
      `${logfiles.length} logfile stores found: opened the newest (${hit.dir}); the others: ${logfiles
        .slice(1)
        .map((h) => h.dir)
        .join(", ")}`,
    )
  for (const h of sqlite)
    notes.push(
      `a SQLite node store was also found (${h.file}): the offline tools read logfile stores only`,
    )
  return { hit, notes }
}
