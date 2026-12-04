import fs from "node:fs"
import path from "node:path"
import type { Plugin } from "vite"
import { store } from "../redux"
import { slash } from "../utils/paths"
import { comparable, realDirs } from "./source-files"

/** the extensions a shadowing file may have, whatever the extension of the file it replaces */
const EXTENSIONS = [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".json"]

interface ShadowedPlugin {
  name: string
  /** the plugin's `src/` directories (slashed real paths, as Vite's module ids), with a trailing / */
  srcDirs: string[]
  /** the plugin's directories, with a trailing / */
  dirs: string[]
  /** `src/<plugin name>` of the site (slashed real paths, as Vite's module ids) */
  shadowDirs: string[]
}

const isDirectory = (dir: string) => {
  try {
    return fs.statSync(dir).isDirectory()
  } catch {
    return false
  }
}

/**
 * Plugins (not themes) with a `src/<plugin name>/` directory in the site, which shadows their
 * `src/` files.
 */
function shadowedPlugins(root: string): ShadowedPlugin[] {
  const out: ShadowedPlugin[] = []
  for (const plugin of store.getState().flattenedPlugins) {
    if (plugin.isTheme || typeof plugin.resolve !== "string") continue
    const shadowDir = path.join(root, "src", plugin.name)
    if (!isDirectory(shadowDir) || !isDirectory(path.join(plugin.resolve, "src"))) continue
    const dirs = realDirs(plugin.resolve)
    out.push({
      name: plugin.name,
      srcDirs: dirs.map((dir) => `${dir}/src/`),
      dirs: dirs.map((dir) => `${dir}/`),
      shadowDirs: realDirs(shadowDir),
    })
  }
  return out
}

/** the shadowing file for `rel` (a path below the plugin's src/, without its extension), if any */
function shadowFile(shadowDir: string, rel: string): string | undefined {
  for (const ext of EXTENSIONS) {
    const file = `${shadowDir}/${rel}${ext}`
    if (fs.existsSync(file)) return file
  }
  return undefined
}

/**
 * Component shadowing for plugins, as Gatsby has it for every plugin: a file in the site's
 * `src/<plugin name>/` replaces the file at the same path in the plugin's `src/` (with any
 * extension), for every import of it. gatsby-plugin-theme-ui is built on it: the site's theme is
 * `src/gatsby-plugin-theme-ui/index.js`, which replaces the plugin's empty `src/index.js` that its
 * root wrapper imports (and `components.js` the MDX components). A shadowing file can import the
 * file it replaces, e.g. to extend it. Shadowing a Gatsby theme is not supported (the build
 * stops, see load-plugins.ts). The shadowing directory is looked up when the bundler starts:
 * adding one, or a file to it, takes effect after a restart of develop.
 */
export function pluginShadowingPlugin(root: string): Plugin | null {
  const plugins = shadowedPlugins(root)
  if (!plugins.length) return null
  const startsWithAny = (id: string, dirs: string[]) =>
    dirs.some((dir) => comparable(id).startsWith(comparable(dir)))
  return {
    name: "goatly:plugin-shadowing",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (!importer || source.startsWith("\0")) return null
      const importerFile = slash(importer.split("?")[0]!)
      // only imports from the plugin's own files, or of the plugin's package, can reach its src/
      const candidates = plugins.filter(
        (p) => startsWithAny(importerFile, p.dirs) || source.includes(p.name),
      )
      if (!candidates.length) return null
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true })
      if (!resolved || resolved.external) return null
      const id = slash(resolved.id.split("?")[0]!)
      for (const plugin of candidates) {
        const srcDir = plugin.srcDirs.find((dir) => comparable(id).startsWith(comparable(dir)))
        if (!srcDir) continue
        const rel = id.slice(srcDir.length).replace(/\.[^./]+$/, "")
        // a shadowing file that imports the file it replaces gets the original
        const importerRel = comparable(importerFile.replace(/\.[^./]+$/, ""))
        if (plugin.shadowDirs.some((dir) => importerRel === comparable(`${dir}/${rel}`)))
          return null
        const file = shadowFile(plugin.shadowDirs[0]!, rel)
        if (file) return file
      }
      return null
    },
  }
}
