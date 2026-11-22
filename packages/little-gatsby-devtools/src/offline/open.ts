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
  /** load `little-gatsby/node` from this directory's installation instead of next to this package */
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
let exitHook = false

/** closes every store opened in this process and removes the temp dirs */
export function closeAllOffline(): void {
  // (close() deletes from the set: safe while iterating it)
  for (const store of opened) store.close()
}

type Core = {
  LogFileDataStore: new (options: {
    dir: string
    readonly: true
    cacheSize?: number
  }) => LogFileDataStore
  version: string | null
}

/** the little-gatsby package of an installation: the directory itself, or its node_modules (up) */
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
    if (isCore(path.join(d, "node_modules", "little-gatsby")))
      return path.join(d, "node_modules", "little-gatsby")
    if (path.dirname(d) === d) return null
  }
}

async function loadCore(dir: string | undefined): Promise<Core> {
  let from = createRequire(import.meta.url)
  if (dir) {
    // (found by hand: require's resolution would also search NODE_PATH and global folders)
    const pkgDir = findCorePackage(dir)
    if (!pkgDir)
      throw new OpenError("NO_CORE", `little-gatsby could not be found in ${path.resolve(dir)}`)
    // (the package's own exports, through a self-reference)
    from = createRequire(path.join(pkgDir, "package.json"))
  }
  let version: string | null = null
  try {
    const pkg = JSON.parse(fs.readFileSync(from.resolve("little-gatsby/package.json"), "utf8"))
    if (typeof pkg.version === "string") version = pkg.version
  } catch {}
  try {
    // (never loaded from the input: an archive is untrusted)
    const mod = dir
      ? await import(pathToFileURL(from.resolve("little-gatsby/node")).href)
      : await import("little-gatsby/node")
    if (typeof mod.LogFileDataStore !== "function") throw new Error("no LogFileDataStore export")
    return { LogFileDataStore: mod.LogFileDataStore, version }
  } catch (error) {
    throw new OpenError(
      "NO_CORE",
      dir
        ? `little-gatsby could not be loaded from ${path.resolve(dir)} (${(error as Error).message})`
        : `little-gatsby could not be loaded: install little-gatsby next to little-gatsby-devtools (the version that wrote the store), or pass --core <dir> (${(error as Error).message})`,
      { cause: error },
    )
  }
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
      const dest = path.join(tempDir, "archive")
      const result = await extractArchive(archive, dest, { maxBytes: MAX_EXTRACT_BYTES })
      try {
        resolved = resolveStoreInput(dest, { deep: true })
      } catch (error) {
        if (!(error instanceof OpenError) || error.code !== "NOT_A_STORE") throw error
        if (result.skipped.some((s) => /(^|[\\/])nodes\.sqlite$/.test(s.name)))
          throw new OpenError(
            "SQLITE",
            `${archive}: nodes.sqlite in the archive: ${SQLITE_MESSAGE}`,
          )
        throw new OpenError("NOT_A_STORE", `${archive}: the archive holds no logfile store`)
      }
      const other = result.skipped.filter((s) => s.reason !== "not a store file").length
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

    const core = await loadCore(options.core)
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
    if (!(await store.load()) && store.inspect().dataId === null) {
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
    if (!exitHook) {
      exitHook = true
      process.on("exit", closeAllOffline)
    }
    return offline
  } catch (error) {
    try {
      store?.close()
    } catch {}
    if (tempDir) removeTempDir(tempDir)
    throw error
  }
}
