import { createRequire } from "node:module"
import type { Plugin } from "vite"
import { coreUtilsShimFile, getCoreUtilsStorage, isCoreUtilsGetLmdb } from "../compat/module-hooks"
import type { CoreUtilsStorage } from "../compat/core-utils-storage"

const GET_LMDB = /[\\/]gatsby-core-utils[\\/]dist[\\/]utils[\\/]get-lmdb\.m?js$/

/**
 * The SSR build (in the bundler's child process, see build/bundle-process): gatsby-core-utils
 * bundled into the render bundle (by a page's or gatsby-ssr's code) gets goatly's SQLite store as
 * its `utils/get-lmdb`, bundled with it, as goatly's hooks do in the main thread and the query
 * workers. The render workers have no hooks: without it, the bundle inlines lmdb's JS, which then
 * can't find its native binary. In lmdb mode (`GOATLY_CORE_UTILS_STORAGE=lmdb`), get-lmdb's
 * `require("lmdb")` stays a require of the lmdb it finds (an absolute path: also under pnpm).
 */
export function coreUtilsLmdbPlugin(mode: () => CoreUtilsStorage = getCoreUtilsStorage): Plugin {
  return {
    name: "goatly:core-utils-lmdb",
    enforce: "pre",
    apply: "build",
    resolveId(id, importer, options) {
      if (!options?.ssr || !importer) return null
      // (bundled, not external: the render bundle is loaded without the hooks)
      if (mode() === "sqlite") return isCoreUtilsGetLmdb(id, importer) ? coreUtilsShimFile() : null
      if (id !== "lmdb" || !GET_LMDB.test(importer)) return null
      try {
        return { id: createRequire(importer).resolve("lmdb"), external: true }
      } catch {
        // (no lmdb: the main thread checked it, see compat/core-utils-prepare)
        return null
      }
    },
  }
}
