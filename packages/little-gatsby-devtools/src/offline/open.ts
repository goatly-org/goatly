import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { pathToFileURL } from "node:url"
import type { LogFileDataStore } from "little-gatsby/node"
import { createHandlers, listStoreFiles, type DatastoreHandlers } from "../handlers"
import type { SourceInfo } from "../protocol"
import { OpenError, SQLITE_MESSAGE } from "./errors"
import { extractArchive } from "./extract"
import { pickStore, readHead, resolveStoreInput, type ResolvedInput } from "./resolve"
import { makeTempDir, removeTempDir } from "./temp"

// Opening a logfile store saved on disk, read-only: the store's files are never written (core's
// `readonly: true`: no truncation of a torn index-log tail or unpersisted data, no writes); an
// archive is extracted into a private temp dir first, removed on close and on exit.

export type OfflineSource = Extract<SourceInfo, { mode: "offline" }>

export interface OpenOptions {
  /** decoded nodes kept in memory (default 2,000) */
  cacheSize?: number
  /**
   * load `little-gatsby/node` from this directory's installation (little-gatsby, or `gatsby`
   * installed as little-gatsby) instead of next to this package, the site or the cwd
   */
  core?: string
  /** where temp dirs are made (default: the OS temp dir) */
  tmpDir?: string
}

export interface OfflineStore {
  /** the read-only store */
  store: LogFileDataStore
  source: OfflineSource
  /** the panel's handlers over the store */
  handlers: DatastoreHandlers
  /** the temp dir of an extracted archive (null: none) */
  tempDir: string | null
  /** the version of the little-gatsby that opened it */
  coreVersion: string | null
  /** closes the store, then removes the temp dir (idempotent; also run on exit) */
  close(): void
}

/** cap on the bytes extracted from an archive */
const MAX_EXTRACT_BYTES = 8 * 1024 ** 3
const DEFAULT_CACHE_SIZE = 2_000
const INDEX_MAGIC = "LGLOG"
const LOG_MAGIC = "LGLOGD"

const opened = new Set<OfflineStore>()
/** temp dirs of stores being opened (removed by closeAllOffline too: a signal while extracting) */
const pending = new Set<string>()
let exitHook = false

/** closes every store opened in this process and removes the temp dirs */
export function closeAllOffline(): void {
  // (close() deletes from the set: safe while iterating it)
  for (const store of opened) store.close()
  for (const dir of pending) {
    removeTempDir(dir)
    pending.delete(dir)
  }
}

function hookExit() {
  if (exitHook) return
  exitHook = true
  process.on("exit", closeAllOffline)
}

type Core = {
  LogFileDataStore: new (options: {
    dir: string
    readonly: true
    cacheSize?: number
  }) => LogFileDataStore
  version: string | null
}

/**
 * the little-gatsby package of an installation: the directory itself, or its node_modules (up),
 * as little-gatsby or as `gatsby` (a site's drop-in install: its package.json names little-gatsby)
 */
export function findCorePackage(dir: string): string | null {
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
  let version: string | null = null
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"))
    if (typeof pkg.version === "string") version = pkg.version
  } catch {}
  let mod: { LogFileDataStore?: unknown }
  try {
    // (the package's own exports, through a self-reference)
    const from = createRequire(path.join(pkgDir, "package.json"))
    mod = await import(pathToFileURL(from.resolve("little-gatsby/node")).href)
  } catch (error) {
    throw new OpenError(
      "NO_CORE",
      `little-gatsby could not be loaded from ${pkgDir} (${(error as Error).message})`,
      { cause: error },
    )
  }
  try {
    return coreOf(mod, version)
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
  // (found by hand: require's resolution would also search NODE_PATH and global folders)
  if (dir) {
    const pkgDir = findCorePackage(dir)
    if (!pkgDir)
      throw new OpenError(
        "NO_CORE",
        `little-gatsby could not be found in ${path.resolve(dir)} (as little-gatsby, or as gatsby installed as little-gatsby)`,
      )
    return loadCoreFrom(pkgDir)
  }
  let mod: { LogFileDataStore?: unknown } | undefined
  let peerError: unknown
  try {
    mod = await peer()
  } catch (error) {
    peerError = error
  }
  if (mod) {
    let version: string | null = null
    try {
      const own = createRequire(import.meta.url).resolve("little-gatsby/package.json")
      const pkg = JSON.parse(fs.readFileSync(own, "utf8"))
      if (typeof pkg.version === "string") version = pkg.version
    } catch {}
    try {
      return coreOf(mod, version)
    } catch (error) {
      peerError = error
    }
  }
  const places = [...search, process.cwd()].map((d) => path.resolve(d))
  for (const place of places) {
    const pkgDir = findCorePackage(place)
    if (pkgDir) return loadCoreFrom(pkgDir)
  }
  // (a peer without the inspection API: said so)
  if (peerError instanceof OpenError) throw peerError
  throw new OpenError(
    "NO_CORE",
    `little-gatsby could not be found next to little-gatsby-devtools or in ${[...new Set(places)].join(", ")} (as little-gatsby, or as gatsby installed as little-gatsby): install little-gatsby (the version that wrote the store), or pass --core <dir> (${(peerError as Error)?.message ?? peerError})`,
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

/** the format version in the index's header (null: not a logfile store index) */
function indexVersion(dir: string): number | null {
  let head: Buffer
  try {
    head = readHead(path.join(dir, "index"), INDEX_MAGIC.length + 4)
  } catch {
    return null
  }
  const magic =
    head.toString("latin1", 0, INDEX_MAGIC.length) === INDEX_MAGIC &&
    head.toString("latin1", 0, LOG_MAGIC.length) !== LOG_MAGIC
  return magic && head.length === INDEX_MAGIC.length + 4
    ? head.readUInt32LE(INDEX_MAGIC.length)
    : null
}

/**
 * Opens the logfile store an input names (a store file or directory, a .cache directory, a site,
 * or a .tar, .tar.gz/.tgz or .zip archive of one), read-only. Throws OpenError.
 */
export async function openOffline(input: string, options: OpenOptions = {}): Promise<OfflineStore> {
  const abs = path.resolve(input)
  const notes: string[] = []
  let resolved: ResolvedInput = resolveStoreInput(abs)
  let archive: string | null = null
  let tempDir: string | null = null
  let store: LogFileDataStore | undefined
  try {
    if (resolved.archive) {
      archive = resolved.archive
      tempDir = makeTempDir(options.tmpDir)
      pending.add(tempDir)
      hookExit()
      const dest = path.join(tempDir, "archive")
      const result = await extractArchive(archive, dest, { maxBytes: MAX_EXTRACT_BYTES })
      try {
        resolved = resolveStoreInput(dest, { deep: true })
      } catch (error) {
        if (!(error instanceof OpenError) || error.code !== "NOT_A_STORE") throw error
        if (result.skippedByReason["SQLite node store"])
          throw new OpenError(
            "SQLITE",
            `${archive}: nodes.sqlite in the archive: ${SQLITE_MESSAGE}`,
          )
        throw new OpenError("NOT_A_STORE", `${archive}: the archive holds no logfile store`)
      }
      const other = Object.entries(result.skippedByReason)
        .filter(([reason]) => reason !== "not a store file" && reason !== "SQLite node store")
        .reduce((sum, [, n]) => sum + n, 0)
      notes.push(
        `extracted ${result.files.length} store files from the archive into a temporary directory` +
          (other ? ` (${other} members skipped: links, devices or unsafe paths)` : ""),
      )
    }
    const picked = pickStore(resolved.hits!)
    notes.push(...picked.notes)
    const { hit } = picked
    const writerVersion = readWriterVersion(hit.cacheRoot)
    const files = listStoreFiles(hit.dir, null)
    if (!files.some((f) => f.name === "index"))
      throw new OpenError(
        "NOT_A_STORE",
        files.some((f) => f.name.startsWith("data-"))
          ? `${hit.dir}: no index file: the store was never persisted (a first run that did not finish)`
          : `${hit.dir}: no index file`,
      )
    const version = indexVersion(hit.dir)
    if (version === null)
      throw new OpenError("NOT_A_STORE", `${hit.dir}: the index file is not a logfile store index`)

    // (never loaded from an archive's contents: untrusted; the site's own installation is searched)
    const core = await loadCore(options.core, archive ? [] : [hit.dir])
    const { LogFileDataStore } = core
    store = new LogFileDataStore({
      dir: hit.dir,
      readonly: true,
      cacheSize: options.cacheSize ?? DEFAULT_CACHE_SIZE,
    })
    const inspection = store.inspect()
    // (a little-gatsby without the option would open it as a writer: truncating, compacting)
    if (inspection.readonly !== true || typeof inspection.formatVersion !== "number")
      throw new OpenError(
        "NO_CORE",
        `little-gatsby ${core.version ?? "(unknown version)"} cannot open a store read-only: install a little-gatsby with the inspection API (LogFileDataStore readonly)`,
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
    if (!restored && store.inspect().dataId === null) {
      const data = files.filter((f) => f.name.startsWith("data-"))
      throw new OpenError(
        "NOT_A_STORE",
        `${hit.dir}: the store could not be restored: a corrupt index, or its data file missing or short (truncated, or copied while a run was compacting it); data files: ${data.map((f) => `${f.name} (${f.size} bytes)`).join(", ") || "none"}`,
      )
    }

    const after = store.inspect()
    let dataSize: number | null = null
    try {
      dataSize = fs.statSync(path.join(hit.dir, `data-${after.dataId}`)).size
    } catch {}
    const source: OfflineSource = {
      mode: "offline",
      input: abs,
      archive,
      location: hit.dir,
      readonly: true,
      writerVersion,
      buildPersisted: hit.cacheRoot
        ? fs.existsSync(path.join(hit.cacheRoot, "data", "nodes-generation"))
        : null,
      unpersistedBytes: dataSize === null ? null : Math.max(0, dataSize - after.fileEnd),
      notes,
      openedAt: Date.now(),
    }

    const loaded = store
    const dir = tempDir
    let closed = false
    const offline: OfflineStore = {
      store: loaded,
      source,
      handlers: createHandlers(() => loaded, { source: () => source }),
      tempDir: dir,
      coreVersion: core.version,
      close() {
        if (closed) return
        closed = true
        opened.delete(offline)
        try {
          loaded.close()
        } finally {
          if (dir) removeTempDir(dir)
        }
      },
    }
    opened.add(offline)
    if (dir) pending.delete(dir)
    hookExit()
    return offline
  } catch (error) {
    try {
      store?.close()
    } catch {}
    if (tempDir) {
      removeTempDir(tempDir)
      pending.delete(tempDir)
    }
    throw error
  }
}
