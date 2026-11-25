import fs from "node:fs"
import path from "node:path"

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
 *   files, the plugin cache is split into SQLite partitions by key, and the build state into
 *   partition files that are only written when their content changed.
 */
export type CacheLayout = "single" | "partitioned"

export const CACHE_LAYOUTS: readonly CacheLayout[] = ["single", "partitioned"]

export const CACHE_LAYOUT_ENV = "LITTLE_GATSBY_CACHE_LAYOUT"

export function isCacheLayout(value: unknown): value is CacheLayout {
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

/** the directory of the partitioned plugin cache (`<cacheDir>/caches-db`) */
export const PARTITIONED_PLUGIN_CACHE_DIR = "caches-db"

/**
 * The layout of the plugin cache an earlier run left in `cacheDir` (undefined: none). The plugin
 * cache is opened before gatsby-config is loaded, so the first run's choice is read from disk.
 */
export function detectPluginCacheLayout(cacheDir: string): CacheLayout | undefined {
  if (fs.existsSync(path.join(cacheDir, PARTITIONED_PLUGIN_CACHE_DIR))) return "partitioned"
  if (fs.existsSync(path.join(cacheDir, "caches.sqlite"))) return "single"
  return undefined
}

/**
 * Writes `data` to `file` unless the file already has exactly these bytes. A rewrite with the same
 * content still changes the file for a layer diff (overlayfs copies it up), so the partitioned
 * layout skips it. Returns whether the file was written.
 */
export function writeFileIfChanged(file: string, data: string | Uint8Array): boolean {
  const bytes = typeof data === "string" ? Buffer.from(data) : data
  try {
    const stat = fs.statSync(file)
    if (stat.isFile() && stat.size === bytes.length && fs.readFileSync(file).equals(bytes))
      return false
  } catch {}
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, bytes)
  return true
}

/** `fs.writeFileSync`, or `writeFileIfChanged` in the partitioned layout */
export function writeStateFile(file: string, data: string | Uint8Array, layout: CacheLayout) {
  if (layout === "partitioned") writeFileIfChanged(file, data)
  else fs.writeFileSync(file, data)
}

/** where the partitioned layout builds the SSR bundle before `syncDirectory` moves it to page-ssr */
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
    try {
      const existing = fs.statSync(to)
      if (
        existing.isFile() &&
        existing.size === fs.statSync(from).size &&
        fs.readFileSync(to).equals(fs.readFileSync(from))
      )
        continue
    } catch {}
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.rmSync(to, { recursive: true, force: true })
    fs.renameSync(from, to)
  }
  pruneEmpty(dest)
  fs.rmSync(src, { recursive: true, force: true })
}
