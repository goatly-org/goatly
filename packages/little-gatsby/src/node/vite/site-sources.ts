import path from "node:path"
import { store } from "../redux"
import { slash } from "../utils/paths"

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/**
 * Package directories (with a trailing slash) of the site's Gatsby plugins that are installed in
 * node_modules. Gatsby compiles the packages that use gatsby like the site's own code, and some
 * plugins rely on it: they publish JSX in .js files (e.g. gatsby-theme-i18n-react-i18next).
 */
export function pluginPackageDirs(): string[] {
  const dirs = new Set<string>()
  for (const plugin of store.getState().flattenedPlugins) {
    const dir = slash(plugin.resolve)
    if (path.isAbsolute(plugin.resolve) && dir.includes("/node_modules/"))
      dirs.add(`${dir.replace(/\/+$/, "")}/`)
  }
  return [...dirs]
}

/**
 * Package names of the site's Gatsby plugins installed in node_modules. The dev server renders them
 * through Vite (with the site's transforms) instead of loading their sources with Node, which can't
 * run JSX or extensionless imports. Builds bundle every package anyway.
 */
export function pluginPackageNames(): string[] {
  const names = new Set<string>()
  for (const plugin of store.getState().flattenedPlugins)
    if (path.isAbsolute(plugin.resolve) && slash(plugin.resolve).includes("/node_modules/"))
      names.add(plugin.name)
  return [...names]
}

/**
 * Whether a module gets the transforms of the site's own code (JSX in .js files, TypeScript,
 * styled-components, `<html>`/`<body>` in Head): everything outside node_modules, and the packages
 * of the site's plugins.
 */
export function createSiteSourceFilter(dirs = pluginPackageDirs()): (id: string) => boolean {
  const nested = /(?:^|\/)node_modules\//
  return (id) =>
    !id.includes("/node_modules/") ||
    dirs.some((dir) => id.startsWith(dir) && !nested.test(id.slice(dir.length)))
}

/**
 * A pattern for the modules in node_modules that are not part of a plugin package (the plugins'
 * own dependencies in `<plugin>/node_modules/` included): the negation of `createSiteSourceFilter`.
 */
export function dependencyPattern(dirs = pluginPackageDirs()): RegExp {
  if (dirs.length === 0) return /\/node_modules\//
  const plugin = `(?:${dirs.map(escapeRegExp).join("|")})(?!(?:[^]*\\/)?node_modules\\/)`
  return new RegExp(`^(?!${plugin})[^]*\\/node_modules\\/`)
}
