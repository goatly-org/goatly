import { packageRequire, sourceFilesystemFsExtra } from "./module-hooks"

/**
 * `fs-extra` for gatsby-source-filesystem (see module-hooks.ts `mapFsExtraSpecifier`): the plugin's
 * own fs-extra, except that `stat(path)`, which createFileNode awaits for every file on every
 * build, uses `statSync` (the same stats, without a trip to the thread pool per file). The plugin's
 * other files get it too (Node caches what `require("fs-extra")` resolves to per directory), so it
 * is the whole fs-extra.
 */
const fsExtra = packageRequire(sourceFilesystemFsExtra()!)

// (every property, getters and non-enumerable ones included)
const shim: Record<string, unknown> = Object.defineProperties(
  {},
  Object.getOwnPropertyDescriptors(fsExtra),
)
shim.stat = function stat(path: unknown, ...rest: unknown[]) {
  // (options or a callback: fs-extra's own)
  if (rest.length) return fsExtra.stat(path, ...rest)
  // (graceful-fs' statSync, like its stat; errors reject the promise as they do there)
  return new Promise((resolve) => resolve(fsExtra.statSync(path)))
}

// what require("fs-extra") returns
export { shim as "module.exports" }
