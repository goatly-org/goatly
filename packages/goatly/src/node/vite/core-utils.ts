import type { Plugin } from "vite"
import { coreUtilsShimFile, getCoreUtilsStorage, isCoreUtilsGetLmdb } from "../compat/module-hooks"
import type { CoreUtilsStorage } from "../compat/core-utils-storage"

/**
 * The SSR build (in the bundler's child process, see build/bundle-process): gatsby-core-utils
 * bundled into the render bundle (by a page's or gatsby-ssr's code) gets goatly's SQLite store as
 * its `utils/get-lmdb`, bundled with it, as goatly's hooks do in the main thread and the query
 * workers. The render workers have no hooks: without it, the bundle inlines lmdb's JS or keeps a
 * `require("lmdb")`. In lmdb mode (`GOATLY_CORE_UTILS_STORAGE=lmdb`) it changes nothing.
 */
export function coreUtilsLmdbPlugin(mode: () => CoreUtilsStorage = getCoreUtilsStorage): Plugin {
  return {
    name: "goatly:core-utils-lmdb",
    enforce: "pre",
    apply: "build",
    resolveId(id, importer, options) {
      if (!options?.ssr || !importer || mode() !== "sqlite") return null
      // (bundled, not external: the render bundle is loaded without the hooks)
      return isCoreUtilsGetLmdb(id, importer) ? coreUtilsShimFile() : null
    },
  }
}
