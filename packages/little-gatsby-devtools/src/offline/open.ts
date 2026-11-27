import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { pathToFileURL } from "node:url"
import type { LogFileDataStore } from "little-gatsby/node"
import { createHandlers, listStoreFiles, type DatastoreHandlers } from "../handlers"
import type { SourceInfo } from "../protocol"
import { OpenError } from "./errors"
import { pickStore, readHead, resolveStoreInput } from "./resolve"

// Opening a logfile store saved on disk, read-only: the store's files are never written (core's
// `readonly: true`: no truncation of a torn index-log tail or unpersisted data, no writes).

export type OfflineSource = Extract<SourceInfo, { mode: "offline" }>

export interface OpenOptions {
  /** decoded nodes kept in memory (default 2,000) */
  cacheSize?: number
  /**
   * load `little-gatsby/node` from this directory's installation (little-gatsby, or `gatsby`
   * installed as little-gatsby) instead of next to this package, the site or the cwd
   */
  core?: string
}

export interface OfflineStore {
  /** the read-only store */
  store: LogFileDataStore
  source: OfflineSource
  /** the panel's handlers over the store */
  handlers: DatastoreHandlers
  /** the version of the little-gatsby that opened it */
  coreVersion: string | null
  /** closes the store (idempotent) */
  close(): void
}

const DEFAULT_CACHE_SIZE = 2_000
/** the index's magic: one data file, or segment files (the "partitioned" cache layout) */
const INDEX_MAGIC = "LGLOG"
const SEGMENTED_INDEX_MAGIC = "LGSEG"

type Core = {
  LogFileDataStore: new (options: {
    dir: string
    readonly: true
    segmented?: boolean
    cacheSize?: number
  }) => LogFileDataStore
  version: string | null
}

/**
 * the little-gatsby package of an installation: the directory itself, or its node_modules (up),
 * as little-gatsby or as `gatsby` (a site's drop-in install: its package.json names little-gatsby)
 */
function findCorePackage(dir: string): string | null {
  const isCore = (pkgDir: string) => {
    try {
      return (
        JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")).name ===
        "little-gatsby"
      )
    } catch {
      return false
    }
  }
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (isCore(d)) return d
    for (const name of ["little-gatsby", "gatsby"])
      if (isCore(path.join(d, "node_modules", name))) return path.join(d, "node_modules", name)
    if (path.dirname(d) === d) return null
  }
}

/** the version in a package.json (null: unknown) */
function versionAt(file: () => string): string | null {
  try {
    const { version } = JSON.parse(fs.readFileSync(file(), "utf8"))
    return typeof version === "string" ? version : null
  } catch {
    return null
  }
}

/** the core of a module (throws NO_CORE without the read-only inspection API) */
function coreOf(mod: { LogFileDataStore?: unknown }, version: string | null): Core {
  const Store = mod.LogFileDataStore as Core["LogFileDataStore"] | undefined
  if (typeof Store !== "function") throw new Error("no LogFileDataStore export")
  if (typeof Store.prototype?.inspect !== "function")
    throw new OpenError(
      "NO_CORE",
      `little-gatsby ${version ?? "(unknown version)"} has no read-only inspection API: install a little-gatsby with it (LogFileDataStore inspect, readonly)`,
    )
  return { LogFileDataStore: Store, version }
}

/** loads the core of a package directory found by findCorePackage */
async function loadCoreFrom(pkgDir: string): Promise<Core> {
  const pkgJson = path.join(pkgDir, "package.json")
  let mod: { LogFileDataStore?: unknown }
  try {
    // (the package's own exports, through a self-reference)
    mod = await import(pathToFileURL(createRequire(pkgJson).resolve("little-gatsby/node")).href)
  } catch (error) {
    throw new OpenError(
      "NO_CORE",
      `little-gatsby could not be loaded from ${pkgDir} (${(error as Error).message})`,
      { cause: error },
    )
  }
  try {
    return coreOf(
      mod,
      versionAt(() => pkgJson),
    )
  } catch (error) {
    if (error instanceof OpenError) throw error
    throw new OpenError("NO_CORE", `${pkgDir}: ${(error as Error).message}`, { cause: error })
  }
}

/**
 * little-gatsby: from `dir` (--core) only; else this package's peer, then the installation of
 * `search` (the site) and of the cwd (as little-gatsby or as `gatsby`). Throws NO_CORE.
 */
export async function loadCore(
  dir: string | undefined,
  search: string[] = [],
  peer: () => Promise<{ LogFileDataStore?: unknown }> = () => import("little-gatsby/node"),
): Promise<Core> {
  const where = "(as little-gatsby, or as gatsby installed as little-gatsby)"
  // (found by hand: require's resolution would also search NODE_PATH and global folders)
  if (dir) {
    const pkgDir = findCorePackage(dir)
    if (!pkgDir)
      throw new OpenError(
        "NO_CORE",
        `little-gatsby could not be found in ${path.resolve(dir)} ${where}`,
      )
    return loadCoreFrom(pkgDir)
  }
  let peerError: unknown
  try {
    const own = () => createRequire(import.meta.url).resolve("little-gatsby/package.json")
    return coreOf(await peer(), versionAt(own))
  } catch (error) {
    peerError = error
  }
  const places = [...new Set([...search, process.cwd()].map((d) => path.resolve(d)))]
  for (const place of places) {
    const pkgDir = findCorePackage(place)
    if (pkgDir) return loadCoreFrom(pkgDir)
  }
  // (a peer without the inspection API: said so)
  if (peerError instanceof OpenError) throw peerError
  throw new OpenError(
    "NO_CORE",
    `little-gatsby could not be found next to little-gatsby-devtools or in ${places.join(", ")} ${where}: install little-gatsby (the version that wrote the store), or pass --core <dir> (${(peerError as Error)?.message ?? peerError})`,
    { cause: peerError },
  )
}

function readWriterVersion(cacheRoot: string | null): string | null {
  if (!cacheRoot) return null
  try {
    const json = JSON.parse(
      fs.readFileSync(path.join(cacheRoot, "little-gatsby-cache.json"), "utf8"),
    )
    return typeof json?.version === "string" ? json.version : null
  } catch {
    return null
  }
}

/**
 * the mode and the format version in the index's header (null: not a logfile store index). Both
 * magics have the same length; an index log's magic is one character longer, and the version after
 * an index's magic starts with a byte that is not its last character.
 */
function indexFormat(dir: string): { segmented: boolean; version: number } | null {
  let head: Buffer
  try {
    head = readHead(path.join(dir, "index"), INDEX_MAGIC.length + 4)
  } catch {
    return null
  }
  if (head.length !== INDEX_MAGIC.length + 4) return null
  const magic = head.toString("latin1", 0, INDEX_MAGIC.length)
  if (magic !== INDEX_MAGIC && magic !== SEGMENTED_INDEX_MAGIC) return null
  if (head[INDEX_MAGIC.length] === "D".charCodeAt(0)) return null
  return {
    segmented: magic === SEGMENTED_INDEX_MAGIC,
    version: head.readUInt32LE(INDEX_MAGIC.length),
  }
}

/** bytes of the data file past the persisted length (segmented: of each segment; null: unknown) */
function unpersistedBytes(dir: string, store: LogFileDataStore): number | null {
  const inspection = store.inspect()
  if (inspection.segmented === true)
    return inspection.segments.reduce((n, s) => n + Math.max(0, s.size - s.length), 0)
  try {
    const size = fs.statSync(path.join(dir, `data-${inspection.dataId}`)).size
    return Math.max(0, size - inspection.fileEnd)
  } catch {
    return null
  }
}

/** segmented: notes on files the persisted index does not use */
function segmentedNotes(dir: string, store: LogFileDataStore): string[] {
  const inspection = store.inspect()
  if (inspection.segmented !== true) return []
  const files = listStoreFiles(dir, {
    dataId: null,
    snapshotId: inspection.snapshotId,
    segments: inspection.segments.map((s) => s.id),
    logFiles: inspection.logFiles,
  })
  const notes: string[] = []
  const unlisted = files.filter((f) => f.role === "stale-segment")
  if (unlisted.length)
    notes.push(
      `${unlisted.length} segment file(s) (${unlisted.reduce((n, f) => n + f.size, 0)} bytes) the index does not list are not read: written by a run that did not persist, or compacted by a persist that did not finish removing them`,
    )
  const unread = files.filter(
    (f) => f.role === "stale-index-log" && f.name.endsWith(`-${inspection.snapshotId}`),
  )
  if (unread.length)
    notes.push(
      `${unread.length} index log file(s) of the snapshot are not read (${unread.map((f) => f.name).join(", ")}): they follow one that is missing or unreadable, so their changes are not shown`,
    )
  return notes
}

/**
 * Opens the logfile store an input names (a store file or directory, a .cache directory or a
 * site), read-only. Throws OpenError.
 */
export async function openOffline(input: string, options: OpenOptions = {}): Promise<OfflineStore> {
  const abs = path.resolve(input)
  const { hit, notes } = pickStore(resolveStoreInput(abs))
  const writerVersion = readWriterVersion(hit.cacheRoot)
  const files = listStoreFiles(hit.dir, null)
  const isData = (name: string) => name.startsWith("data-") || name.startsWith("segment-")
  if (!files.some((f) => f.name === "index"))
    throw new OpenError(
      "NOT_A_STORE",
      files.some((f) => isData(f.name))
        ? `${hit.dir}: no index file: the store was never persisted (a first run that did not finish)`
        : `${hit.dir}: no index file`,
    )
  const format = indexFormat(hit.dir)
  if (format === null)
    throw new OpenError("NOT_A_STORE", `${hit.dir}: the index file is not a logfile store index`)
  const { segmented, version } = format

  const core = await loadCore(options.core, [hit.dir])
  const { LogFileDataStore } = core
  const store = new LogFileDataStore({
    dir: hit.dir,
    readonly: true,
    segmented,
    cacheSize: options.cacheSize ?? DEFAULT_CACHE_SIZE,
  })
  try {
    const inspection = store.inspect()
    // (a little-gatsby without the option would open it as a writer: truncating, compacting)
    if (inspection.readonly !== true || typeof inspection.formatVersion !== "number")
      throw new OpenError(
        "NO_CORE",
        `little-gatsby ${core.version ?? "(unknown version)"} cannot open a store read-only: install a little-gatsby with the inspection API (LogFileDataStore readonly)`,
      )
    // (an older little-gatsby ignores the option: it would read the store as one data file)
    if (segmented && inspection.segmented !== true)
      throw new OpenError(
        "FORMAT",
        `a segmented store (the "partitioned" cache layout); this little-gatsby (${core.version ?? "unknown version"}) reads only stores in one data file: inspect it with the little-gatsby version that wrote it` +
          (writerVersion ? ` (writer: ${writerVersion})` : "") +
          " (--core <dir>)",
      )
    if (version !== inspection.formatVersion)
      throw new OpenError(
        "FORMAT",
        `store format ${version}; this little-gatsby (${core.version ?? "unknown version"}) reads format ${inspection.formatVersion}: inspect it with the little-gatsby version that wrote it` +
          (writerVersion ? ` (writer: ${writerVersion})` : "") +
          " (--core <dir>)",
      )
    let restored: boolean
    try {
      restored = await store.load()
    } catch (error) {
      throw new OpenError(
        "NOT_A_STORE",
        `${hit.dir}: the store could not be restored: a corrupt index or index log (${(error as Error)?.message ?? error})`,
        { cause: error },
      )
    }
    // (restored without nodes: an empty store, the snapshot is known)
    if (!restored && store.inspect().snapshotId === null) {
      const data = files.filter((f) => isData(f.name))
      const what = segmented ? "segment files" : "data file"
      throw new OpenError(
        "NOT_A_STORE",
        `${hit.dir}: the store could not be restored: a corrupt index, or its ${what} missing or short (truncated, or copied while a run was compacting it); ${segmented ? "segment" : "data"} files: ${data.map((f) => `${f.name} (${f.size} bytes)`).join(", ") || "none"}`,
      )
    }
  } catch (error) {
    try {
      store.close()
    } catch {}
    throw error
  }

  const source: OfflineSource = {
    mode: "offline",
    input: abs,
    location: hit.dir,
    readonly: true,
    writerVersion,
    buildPersisted: hit.cacheRoot
      ? fs.existsSync(path.join(hit.cacheRoot, "data", "nodes-generation"))
      : null,
    unpersistedBytes: unpersistedBytes(hit.dir, store),
    notes: [...notes, ...segmentedNotes(hit.dir, store)],
    openedAt: Date.now(),
  }
  let closed = false
  return {
    store,
    source,
    handlers: createHandlers(() => store, { source: () => source }),
    coreVersion: core.version,
    close() {
      if (closed) return
      closed = true
      store.close()
    },
  }
}
