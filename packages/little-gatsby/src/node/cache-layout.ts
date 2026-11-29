import fs from "node:fs"
import path from "node:path"
import { renameSync, retrySync } from "./utils/fs-retry"

/**
 * How `.cache` is laid out on disk (`cacheLayout` in gatsby-config, or the
 * `LITTLE_GATSBY_CACHE_LAYOUT` environment variable, which takes precedence).
 *
 * - `"single"` (the default): few large files. The node datastore is one data file, the plugin
 *   cache one SQLite database, the build state two JSON files.
 * - `"partitioned"`: optimized for caches that travel as container image layers (Docker / BuildKit
 *   `--cache-to type=registry|gha`, `COPY --from=<previous image> /app/.cache`) or any other
 *   file-level diff. An incremental build creates new files and rewrites only the small files
 *   whose content changed, instead of changing a few large files: overlayfs copies a whole file up
 *   into the new layer when any byte of it changes. The node datastore writes immutable segment
 *   files, the plugin cache writes a SQLite file per run (merged in size tiers), and the build state into
 *   partition files that are only written when their content changed.
 */
export type CacheLayout = "single" | "partitioned"

const CACHE_LAYOUTS: readonly CacheLayout[] = ["single", "partitioned"]

const CACHE_LAYOUT_ENV = "LITTLE_GATSBY_CACHE_LAYOUT"

function isCacheLayout(value: unknown): value is CacheLayout {
  return typeof value === "string" && (CACHE_LAYOUTS as readonly string[]).includes(value)
}

/** problems of a `cacheLayout` config value / of the environment variable (empty: valid) */
export function validateCacheLayout(configValue: unknown): string[] {
  const problems: string[] = []
  if (configValue != null && !isCacheLayout(configValue))
    problems.push(
      `"cacheLayout" in gatsby-config must be "single" or "partitioned", got ${JSON.stringify(configValue)}`,
    )
  const env = process.env[CACHE_LAYOUT_ENV]
  if (env && !isCacheLayout(env))
    problems.push(
      `${CACHE_LAYOUT_ENV} must be "single" or "partitioned", got ${JSON.stringify(env)}`,
    )
  return problems
}

/** the layout in effect (set by bootstrap with `setCacheLayout` in cache.ts) */
let effectiveLayout: CacheLayout = "single"

export function getCacheLayout(): CacheLayout {
  return effectiveLayout
}

/** @internal (cache.ts `setCacheLayout`, which also switches the plugin cache) */
export function setEffectiveCacheLayout(layout: CacheLayout) {
  effectiveLayout = layout
}

/** the layout to use: the environment variable, else the config value, else `"single"` */
export function resolveCacheLayout(configValue?: unknown): CacheLayout {
  const env = process.env[CACHE_LAYOUT_ENV]
  if (isCacheLayout(env)) return env
  if (isCacheLayout(configValue)) return configValue
  return "single"
}

/** the directory of the partitioned plugin cache (`<cacheDir>/caches-lsm`) */
export const PARTITIONED_PLUGIN_CACHE_DIR = "caches-lsm"

/** the partitioned plugin cache of an earlier format (SQLite partitions): deleted, one cold build */
export const LEGACY_PARTITIONED_PLUGIN_CACHE_DIR = "caches-db"

/** whether `cacheDir` has a partitioned cache of an earlier format (see `detectCacheLayout`) */
export function hasLegacyCacheFormat(cacheDir: string): boolean {
  return fs.existsSync(path.join(cacheDir, LEGACY_PARTITIONED_PLUGIN_CACHE_DIR))
}

/** the build state in `cacheDir` (see `openBuildState`) */
export const BUILD_STATE_PATHS = {
  single: {
    html: "html-state.json",
    queries: path.join("data", "query-state.json"),
    /** node digests that differ from the query state's (see `writeNodeChanges` in build/state.ts) */
    queriesPatch: path.join("data", "query-state-patch.json"),
  },
  partitioned: { html: "html-state", queries: path.join("data", "query-state") },
} satisfies Record<CacheLayout, { html: string; queries: string; queriesPatch?: string }>

/**
 * The layout an earlier run left in `cacheDir` (undefined: none), by the entries only one layout
 * writes: the plugin cache first (every run opens it, before gatsby-config is loaded), then the
 * build state (another layout's HTML state stays until a build completes). A partitioned cache of
 * an earlier format counts as partitioned (`hasLegacyCacheFormat`).
 */
export function detectCacheLayout(cacheDir: string): CacheLayout | undefined {
  const { single, partitioned } = BUILD_STATE_PATHS
  for (const entry of [
    { partitioned: PARTITIONED_PLUGIN_CACHE_DIR, single: "caches.sqlite" },
    { partitioned: LEGACY_PARTITIONED_PLUGIN_CACHE_DIR, single: "caches.sqlite" },
    { partitioned: partitioned.queries, single: single.queries },
    { partitioned: partitioned.html, single: single.html },
  ])
    for (const layout of CACHE_LAYOUTS)
      if (fs.existsSync(path.join(cacheDir, entry[layout]))) return layout
  return undefined
}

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
