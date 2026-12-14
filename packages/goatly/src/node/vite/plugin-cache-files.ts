import path from "node:path"
import type { Plugin } from "vite"
import { slash } from "../utils/paths"

/**
 * Files that a plugin writes into its cache directory (`cache.directory`,
 * `.cache/caches/<plugin name>/`) and the site bundles, such as the app shell page component that
 * gatsby-plugin-offline copies there: a bare import of them that the site can't resolve resolves
 * from the plugin's package, as it would from the plugin itself. (Gatsby's webpack resolves e.g.
 * `@babel/runtime` from Gatsby's own dependencies. With pnpm, the site can't resolve the plugin's.)
 */
export function pluginCacheFilesPlugin(
  cacheDir: string,
  plugins: { name: string; resolve?: unknown }[],
): Plugin {
  const prefix = `${slash(path.join(cacheDir, "caches"))}/`
  const dirs = new Map<string, string>()
  for (const p of plugins)
    if (typeof p.resolve === "string") dirs.set(p.name.replace(/[/\\]/g, "-"), p.resolve)
  return {
    name: "goatly:plugin-cache-files",
    async resolveId(id, importer, options) {
      if (!importer || /^[./\0]|:/.test(id)) return null
      const file = slash(importer)
      if (!file.startsWith(prefix)) return null
      const dir = dirs.get(file.slice(prefix.length).split("/")[0]!)
      if (!dir) return null
      const own = await this.resolve(id, importer, { ...options, skipSelf: true })
      if (own) return own
      return this.resolve(id, path.join(dir, "package.json"), { ...options, skipSelf: true })
    },
  }
}
