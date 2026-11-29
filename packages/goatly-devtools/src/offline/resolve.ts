import fs from "node:fs"
import path from "node:path"
import { OpenError, SQLITE_MESSAGE } from "./errors"

// Finding the logfile store a path names: a store file, a store directory, a .cache directory or a
// site. Reads only (magic bytes through "r" fds, stat, readdir); gatsby-config is never executed
// (a custom `logFileDataStore({ dir })` is reached by its dir). Archives are refused.

export type StoreHit =
  | { kind: "logfile"; dir: string; cacheRoot: string | null; mtimeMs: number }
  /** recognised to say so: the offline tools read logfile stores only */
  | { kind: "sqlite"; file: string; cacheRoot: string | null; mtimeMs: number }
export type LogFileHit = Extract<StoreHit, { kind: "logfile" }>

export type FileKind =
  | "gzip"
  | "zip"
  | "tar"
  | "sqlite"
  | "logfile-index"
  | "logfile-log"
  | "logfile-data"
  | null

const INDEX_MAGIC = "GOATLYLOG"
const LOG_MAGIC = "GOATLYLOGD"
/** a segmented store (the "partitioned" cache layout): its index and index log files */
const SEGMENTED_INDEX_MAGIC = "GOATLYSEG"
const SEGMENTED_LOG_MAGIC = "GOATLYSEGD"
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

/** a data or segment file's name (core's `data-<id>`, `segment-<id>`: no dots) */
const DATA_NAME = /^(data|segment)-[0-9a-z][0-9a-z-]*$/i
const isDataName = (name: string) => /^(data|segment)-./.test(name)
/** a segmented store's index log file: `index-log-<seq>-<snapshot id>` */
const isLogName = (name: string) => name === "index-log" || /^index-log-\d+-[^.]+$/.test(name)

/**
 * what a file is: a data file by its name (its first bytes are a record's length: anything,
 * archive magic too), then by its magic bytes, then by its name
 */
export function sniffFile(file: string): FileKind {
  const head = readHead(file, 512 + 8)
  const name = path.basename(file)
  if (DATA_NAME.test(name)) return "logfile-data"
  if (startsWith(head, [0x1f, 0x8b])) return "gzip"
  if (startsWith(head, "PK\x03\x04") || startsWith(head, "PK\x05\x06")) return "zip"
  if (head.toString("latin1", 257, 262) === "ustar") return "tar"
  if (startsWith(head, SQLITE_MAGIC)) return "sqlite"
  if (startsWith(head, LOG_MAGIC) || startsWith(head, SEGMENTED_LOG_MAGIC)) return "logfile-log"
  if (startsWith(head, INDEX_MAGIC) || startsWith(head, SEGMENTED_INDEX_MAGIC))
    return "logfile-index"
  if (/\.(tgz|gz)$/i.test(name)) return "gzip"
  if (/\.zip$/i.test(name)) return "zip"
  if (/\.tar$/i.test(name)) return "tar"
  if (isDataName(name)) return "logfile-data"
  return null
}

/** the .cache directory of a store in its default place (`<cacheRoot>/data/logfile`) */
function cacheRootOf(dir: string) {
  return path.basename(dir) === "logfile" && path.basename(path.dirname(dir)) === "data"
    ? path.dirname(path.dirname(dir))
    : null
}

const isFile = (file: string) => {
  try {
    return fs.statSync(file).isFile()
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

/**
 * a logfile store directory: an index file, or data (or segment) files and an index log (never
 * persisted)
 */
function logfileHit(dir: string) {
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return null
  }
  const index = path.join(dir, "index")
  let head: Buffer | null = null
  if (names.includes("index") && isFile(index))
    try {
      head = readHead(index, LOG_MAGIC.length)
    } catch (error) {
      throw unreadable(index, error)
    }
  const hasIndex =
    !!head &&
    (startsWith(head, INDEX_MAGIC) || startsWith(head, SEGMENTED_INDEX_MAGIC)) &&
    !startsWith(head, LOG_MAGIC) &&
    !startsWith(head, SEGMENTED_LOG_MAGIC)
  const data = names.filter((n) => isDataName(n) && isFile(path.join(dir, n)))
  const logs = names.filter((n) => isLogName(n) && isFile(path.join(dir, n)))
  if (!hasIndex && !(data.length && logs.length)) return null
  let mtimeMs = 0
  for (const name of [...(hasIndex ? ["index"] : []), ...logs, ...data]) {
    try {
      mtimeMs = Math.max(mtimeMs, fs.lstatSync(path.join(dir, name)).mtimeMs)
    } catch {}
  }
  return { kind: "logfile", dir, cacheRoot: cacheRootOf(dir), mtimeMs } satisfies StoreHit
}

function sqliteHit(file: string) {
  if (!isFile(file)) return null
  const dir = path.dirname(file)
  return {
    kind: "sqlite",
    file,
    cacheRoot: path.basename(dir) === "data" ? path.dirname(dir) : null,
    mtimeMs: fs.lstatSync(file).mtimeMs,
  } satisfies StoreHit
}

/** the store(s) an input names. Throws OpenError NOT_FOUND / NOT_A_STORE / ARCHIVE. */
export function resolveStoreInput(input: string): StoreHit[] {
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
  if (stat.isDirectory()) return findInDirectory(abs)
  if (!stat.isFile())
    throw new OpenError("NOT_A_STORE", `${abs}: not a file or directory (a device, socket or pipe)`)
  return resolveFile(abs)
}

/** how to unpack an archive (for the ARCHIVE message) */
const UNPACK = { gzip: "tar xzf", tar: "tar xf", zip: "unzip" } as const

function resolveFile(file: string): StoreHit[] {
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
      throw new OpenError(
        "ARCHIVE",
        `${file}: an archive (${kind}): the offline tools read a directory or store file: unpack it first (e.g. ${UNPACK[kind]} ${JSON.stringify(path.basename(file))}) and pass the folder`,
      )
    case "sqlite":
      if (path.basename(file) === "caches.sqlite")
        throw new OpenError(
          "NOT_A_STORE",
          `${file}: this is goatly's plugin cache (caches.sqlite), not the node store`,
        )
      return [sqliteHit(file)!]
    case "logfile-index":
    case "logfile-log":
    case "logfile-data":
      return [
        logfileHit(dir) ?? {
          kind: "logfile",
          dir,
          cacheRoot: cacheRootOf(dir),
          mtimeMs: fs.statSync(file).mtimeMs,
        },
      ]
  }
  throw new OpenError(
    "NOT_A_STORE",
    `${file}: not a logfile store file (index, index-log*, data-*, segment-*), a store directory, a .cache or a site`,
  )
}

/** the stores in the known places of a directory (symlinks followed: the user's own paths) */
function findInDirectory(dir: string): StoreHit[] {
  const places = [
    dir,
    path.join(dir, "data", "logfile"),
    path.join(dir, ".cache", "data", "logfile"),
  ]
  const hits: StoreHit[] = []
  for (const hit of [
    ...places.map(logfileHit),
    ...[dir, path.join(dir, "data"), path.join(dir, ".cache", "data")].map((d) =>
      sqliteHit(path.join(d, "nodes.sqlite")),
    ),
  ])
    if (hit) hits.push(hit)
  if (hits.length) return hits
  const cache = [path.join(dir, ".cache"), dir].find(
    (d) => isDir(d) && (path.basename(d) === ".cache" || isFile(path.join(d, "goatly-cache.json"))),
  )
  if (cache)
    throw new OpenError(
      "NOT_A_STORE",
      `${cache}: the cache holds no node store (cleaned, or a store without files)`,
    )
  throw new OpenError(
    "NOT_A_STORE",
    `no logfile store found: looked for an index file (or data-* or segment-* and index-log files) in ${places.join(", ")}`,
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
