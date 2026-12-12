import fs from "node:fs"
import { store } from "../redux"
import type { FlattenedPlugin } from "../types"
import { slash } from "../utils/paths"

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const isWindows = process.platform === "win32"

/**
 * The slashed real path(s) of a directory, as they can appear in Vite's module ids. On Windows,
 * fs.realpathSync keeps 8.3 short names (C:/Users/RUNNER~1, e.g. in %TEMP%) while
 * fs.realpathSync.native expands them (C:/Users/runneradmin), and Vite resolves with either (the JS
 * one until `net use` has answered, then the native one), so both forms are returned there.
 */
export function realDirs(dir: string): string[] {
  let real: string
  try {
    real = slash(fs.realpathSync(dir))
  } catch {
    return [dir] // e.g. built-in plugins without a directory
  }
  if (!isWindows) return [real]
  try {
    const native = slash(fs.realpathSync.native(dir))
    return native === real ? [real] : [real, native]
  } catch {
    return [real]
  }
}

/** Windows paths are case-insensitive (NTFS), and their spelling can differ between sources */
export const comparable = (p: string) => (isWindows ? p.toLowerCase() : p)

/**
 * Directories of the site's plugins that are installed in node_modules: slashed real paths, like the
 * module ids Vite uses (a plugin configured by path, or a `plugins/` entry, can be a symlink into
 * node_modules/.pnpm).
 */
export function nodeModulesPluginDirs(): string[] {
  return store
    .getState()
    .flattenedPlugins.map((p) => p.resolve)
    .filter((dir): dir is string => typeof dir === "string")
    .flatMap(realDirs)
    .filter((dir) => dir.includes("/node_modules/"))
}

/** The name a plugin's package is installed and imported under (not the replaced Gatsby plugin's) */
const packageName = (plugin: FlattenedPlugin) => plugin.packageName ?? plugin.name

/** The site's plugins installed in node_modules: package name and (real, slashed) directory. */
export function nodeModulesPlugins(): { name: string; dir: string }[] {
  const plugins = new Map<string, string>()
  for (const plugin of store.getState().flattenedPlugins) {
    if (typeof plugin.resolve !== "string") continue
    // (the fs.realpathSync form: plugin-deps.ts compares it with the realpath of what the site resolves)
    const dir = realDirs(plugin.resolve)[0]!
    if (dir.includes("/node_modules/")) plugins.set(packageName(plugin), dir)
  }
  return [...plugins].map(([name, dir]) => ({ name, dir }))
}

/**
 * Package names of the site's plugins installed in node_modules (by real path, as above). The dev
 * server renders them through Vite with the site's transforms instead of loading their sources with
 * Node, which can't run JSX or extensionless imports, and doesn't pre-bundle them, because
 * gatsby-browser files import their modules by path (a pre-bundled copy would duplicate them, e.g.
 * React contexts). Builds bundle every package anyway.
 */
export function nodeModulesPluginNames(): string[] {
  const names = new Set<string>()
  for (const plugin of store.getState().flattenedPlugins)
    if (
      typeof plugin.resolve === "string" &&
      realDirs(plugin.resolve).some((dir) => dir.includes("/node_modules/"))
    )
      names.add(packageName(plugin))
  return [...names]
}

/**
 * Whether `file` is compiled like the site's own sources (TypeScript, JSX in `.js`, `<html>`/`<body>`
 * in `Head`, styled-components): everything outside node_modules (incl. linked workspace
 * packages), gatsby themes, and the files of plugins installed from npm (e.g. their
 * `gatsby-browser.ts`/`gatsby-ssr.tsx`), but not the plugins' own dependencies.
 */
export function isSourceFile(file: string, pluginDirs = nodeModulesPluginDirs()): boolean {
  file = comparable(file)
  if (!file.includes("/node_modules/")) return true
  // a gatsby theme's own files (not its dependencies)
  if (file.slice(file.lastIndexOf("/node_modules/")).startsWith("/node_modules/gatsby-theme-"))
    return true
  return pluginDirs
    .map(comparable)
    .some((dir) => file.startsWith(`${dir}/`) && !file.slice(dir.length).includes("/node_modules/"))
}

/**
 * The same rule as {@link isSourceFile}, as one RegExp matching the node_modules files that are *not*
 * compiled (Vite's `oxc.exclude` only takes patterns).
 */
export function nonSourceNodeModulesRe(pluginDirs = nodeModulesPluginDirs()): RegExp {
  const plugins = pluginDirs.length
    ? `(?!(?:${pluginDirs.map(escapeRe).join("|")})/(?!(?:.*/)?node_modules/))`
    : ""
  // the last node_modules segment decides (a theme's files, but not its dependencies)
  return new RegExp(
    `^${plugins}.*/node_modules/(?!gatsby-theme-|.*/node_modules/)`,
    isWindows ? "i" : "",
  )
}
