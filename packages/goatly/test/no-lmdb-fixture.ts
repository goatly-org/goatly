import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

/** packages/goatly */
export const goatlyDir = fileURLToPath(new URL("..", import.meta.url))
/** packages/goatly-no-lmdb */
export const noLmdbDir = fileURLToPath(new URL("../../goatly-no-lmdb", import.meta.url))
export const blogDir = fileURLToPath(new URL("../../../examples/blog", import.meta.url))
/** @goatly/no-lmdb's version (0.0.0 while it is private, then set by each release) */
export const noLmdbVersion: string = JSON.parse(
  fs.readFileSync(path.join(noLmdbDir, "package.json"), "utf8"),
).version

/** the gatsby-core-utils examples/blog's plugins get (in pnpm's store) */
export function blogCoreUtilsDir(): string {
  const filesystem = fs.realpathSync(path.join(blogDir, "node_modules", "gatsby-source-filesystem"))
  return fs.realpathSync(path.join(filesystem, "..", "gatsby-core-utils"))
}

// (junctions: Windows creates them without extra rights; elsewhere they are plain symlinks)
function link(target: string, at: string) {
  fs.mkdirSync(path.dirname(at), { recursive: true })
  fs.symlinkSync(target, at, "junction")
}

/**
 * A site's node_modules as npm lays it out with `lmdb` replaced for gatsby-core-utils:
 * - `gatsby`: a link to goatly (this repository's, built)
 * - `gatsby-core-utils`: a copy of examples/blog's (so its `require("lmdb")` finds the site's
 *   node_modules, not pnpm's store), and its dependencies (except lmdb) linked next to it
 * - `lmdb`: @goatly/no-lmdb, linked (`link-stub`) or copied (`copy-stub`), the real lmdb
 *   gatsby-core-utils pins, linked from pnpm's store (`link-real`), or none (`absent`)
 *
 * Processes started on it must not inherit pnpm's NODE_PATH (`env: { ...process.env,
 * NODE_PATH: undefined }`), which exposes node_modules/.pnpm/node_modules/lmdb.
 */
export function makeNoLmdbSite(
  dir: string,
  options: { lmdb: "link-stub" | "copy-stub" | "link-real" | "absent" },
): string {
  const nodeModules = path.join(dir, "node_modules")
  fs.mkdirSync(nodeModules, { recursive: true })
  link(goatlyDir, path.join(nodeModules, "gatsby"))
  const coreUtils = blogCoreUtilsDir()
  fs.cpSync(coreUtils, path.join(nodeModules, "gatsby-core-utils"), {
    recursive: true,
    dereference: true,
  })
  const store = path.dirname(coreUtils)
  for (const entry of fs.readdirSync(store)) {
    if (entry === "gatsby-core-utils" || entry === "lmdb" || entry === "@lmdb" || entry === ".bin")
      continue
    const names = entry.startsWith("@")
      ? fs.readdirSync(path.join(store, entry)).map((name) => `${entry}/${name}`)
      : [entry]
    for (const name of names) {
      const at = path.join(nodeModules, name)
      if (!fs.existsSync(at)) link(fs.realpathSync(path.join(store, name)), at)
    }
  }
  const lmdb = path.join(nodeModules, "lmdb")
  if (options.lmdb === "link-stub") link(noLmdbDir, lmdb)
  else if (options.lmdb === "copy-stub") copyStub(lmdb)
  else if (options.lmdb === "link-real") link(fs.realpathSync(path.join(store, "lmdb")), lmdb)
  return dir
}

/** @goatly/no-lmdb's published files at `dir` */
export function copyStub(dir: string) {
  fs.mkdirSync(dir, { recursive: true })
  for (const file of ["package.json", "index.cjs"])
    fs.copyFileSync(path.join(noLmdbDir, file), path.join(dir, file))
}

/** whether Bun is installed (its cases run only then) */
export const bunInstalled = spawnSync("bun", ["--version"]).status === 0

/** the runtimes to run the spawned cases on */
export const runtimes: Array<"node" | "bun"> = bunInstalled ? ["node", "bun"] : ["node"]

/** the executable of `runtime` */
export const executable = (runtime: "node" | "bun") =>
  runtime === "node" ? process.execPath : "bun"

/** a child's environment: without pnpm's NODE_PATH, as in a site */
export const siteEnv = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
  ...process.env,
  NODE_PATH: undefined,
  GOATLY_CORE_UTILS_STORAGE: undefined,
  ...extra,
})
