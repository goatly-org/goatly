import fs from "node:fs"
import path from "node:path"
import { renameSync, retrySync } from "./utils/fs-retry"

/**
 * How `.cache` is laid out on disk: for caches that travel as container image layers (Docker /
 * BuildKit, a `FROM <previous image>` build) or any other file-level diff or sync. An incremental
 * build creates new files and rewrites only the small files whose content changed, instead of
 * changing a few large files: overlayfs copies a whole file up into the new layer when any byte of
 * it changes. The node datastore writes immutable segment files, the plugin cache writes a SQLite
 * file per run (merged in size tiers), and the build state partition files that are only written
 * when their content changed.
 */

/** the directory of the plugin cache (`<cacheDir>/caches-lsm`) */
export const PLUGIN_CACHE_DIR = "caches-lsm"

/** the build state in `cacheDir` (see `openBuildState`) */
export const BUILD_STATE_PATHS = { html: "html-state", queries: path.join("data", "query-state") }

/** the prefix of `writeFileIfChanged`'s temporary files (`atomic`) */
export const TMP_PREFIX = ".tmp-"
let tmpCounter = 0

/** whether `file` has exactly these bytes (`sizeOnly`: as many) */
function sameBytes(file: string, data: string | Uint8Array, sizeOnly = false): boolean {
  try {
    const stat = fs.statSync(file)
    const size = typeof data === "string" ? Buffer.byteLength(data) : data.length
    if (!stat.isFile() || stat.size !== size) return false
    return (
      sizeOnly || fs.readFileSync(file).equals(typeof data === "string" ? Buffer.from(data) : data)
    )
  } catch {
    return false
  }
}

/**
 * Writes `data` to `file` unless the file already has exactly these bytes: a rewrite with the same
 * content still changes the file for a layer diff (overlayfs copies it up).
 * - `atomic`: via a temporary file and a rename, `file` has either its old or its new content
 * - `contentAddressed`: the name has a hash of the content, so the same size is the same content
 */
export function writeFileIfChanged(
  file: string,
  data: string | Uint8Array,
  options: { atomic?: boolean; contentAddressed?: boolean } = {},
) {
  if (sameBytes(file, data, options.contentAddressed)) return
  fs.mkdirSync(path.dirname(file), { recursive: true })
  if (!options.atomic) return fs.writeFileSync(file, data)
  const tmp = path.join(path.dirname(file), `${TMP_PREFIX}${process.pid}-${tmpCounter++}`)
  fs.writeFileSync(tmp, data)
  // (retried on Windows while a reader holds the old file open)
  renameSync(tmp, file)
}

/**
 * Deletes `.cache/data`, except its entries in `keep` (lmdb mode: gatsby-core-utils' LMDB
 * directory, as Gatsby keeps it). Retried on Windows while another handle holds a file (e.g. the
 * SQLite files of gatsby-core-utils' store, just closed).
 */
export function deleteCacheData(cacheDir: string, keep: readonly string[] = []): void {
  const remove = (p: string) => retrySync(() => fs.rmSync(p, { recursive: true, force: true }))
  const dir = path.join(cacheDir, "data")
  if (!keep.length) return remove(dir)
  let entries: string[]
  try {
    entries = fs.readdirSync(dir)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return
    throw e
  }
  for (const entry of entries) if (!keep.includes(entry)) remove(path.join(dir, entry))
}

/** where the SSR bundle is built before `syncDirectory` moves it to page-ssr */
export const SSR_BUILD_DIR = "page-ssr.next"

/** the files under `dir` (relative paths), none when it is missing */
function listFiles(dir: string): string[] {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  return entries.flatMap((e) =>
    e.isDirectory() ? listFiles(path.join(dir, e.name)).map((f) => path.join(e.name, f)) : [e.name],
  )
}

/** removes the empty directories under `dir` (not `dir` itself); returns whether it is empty */
function pruneEmpty(dir: string, root = dir): boolean {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return false
  }
  let empty = true
  for (const e of entries)
    if (!e.isDirectory() || !pruneEmpty(path.join(dir, e.name), root)) empty = false
  if (empty && dir !== root) fs.rmdirSync(dir)
  return empty
}

/**
 * Makes `dest` hold the files of `src` and removes `src`. Files with the same bytes are left as
 * they are (a rewrite would put them into the next layer), the others are moved, and files `src`
 * doesn't have are deleted.
 */
export function syncDirectory(src: string, dest: string) {
  const wanted = new Set(listFiles(src))
  for (const rel of listFiles(dest))
    if (!wanted.has(rel)) fs.rmSync(path.join(dest, rel), { force: true })
  for (const rel of wanted) {
    const from = path.join(src, rel)
    const to = path.join(dest, rel)
    if (sameBytes(to, fs.readFileSync(from))) continue
    fs.mkdirSync(path.dirname(to), { recursive: true })
    // (both retried on Windows while a reader holds the old file open, or its name is still taken)
    retrySync(() => fs.rmSync(to, { recursive: true, force: true }))
    renameSync(from, to)
  }
  pruneEmpty(dest)
  fs.rmSync(src, { recursive: true, force: true })
}
