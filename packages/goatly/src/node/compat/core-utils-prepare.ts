import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { releaseCoreUtilsMutexes } from "./core-utils-lmdb"
import { findCoreUtils, type CoreUtilsCopy, type CoreUtilsStorage } from "./core-utils-storage"
import { slash } from "../utils/paths"
import { isBun } from "../utils/runtime"

/**
 * Gets gatsby-core-utils' storage ready, in the main thread before gatsby-config and the plugins
 * are loaded (after goatly's module hooks are registered):
 * - always: deletes the mutexes an interrupted run left in goatly's SQLite store
 * - `lmdb` mode: checks that every copy of gatsby-core-utils really gets the lmdb package (not
 *   @goatly/no-lmdb from an override, a missing one, or one whose native binding does not load),
 *   and deletes the mutexes an interrupted run left in its LMDB database, as Gatsby does when a
 *   build starts (releaseAllMutexes). Throws an error that says how to fix it.
 */
export async function prepareCoreUtilsStorage(o: {
  siteDir: string
  cacheDir: string
  mode: CoreUtilsStorage
  warn(message: string): void
  info(message: string): void
}): Promise<void> {
  releaseCoreUtilsMutexes(o.cacheDir)
  if (o.mode === "sqlite") return

  const copies = findCoreUtils(o.siteDir).copies.filter((copy) => copy.usesLmdb)
  if (!copies.length) {
    o.warn(
      `GOATLY_CORE_UTILS_STORAGE=lmdb: no gatsby-core-utils 3.8 or later was found in the node_modules of ${o.siteDir} or above, so goatly cannot check its lmdb or clear the mutexes an interrupted build left in .cache/data/gatsby-core-utils. If a build waits forever for a remote file, delete that directory.`,
    )
    return
  }

  const siteDir = realpath(o.siteDir)
  const lines: string[] = []
  let cause: unknown
  let wrongPackage = false
  let failedOnBun = false
  let lmdb: { open(options: object): any } | undefined
  for (const copy of copies) {
    const probe = probeLmdb(copy)
    const name = `  gatsby-core-utils ${copy.version ?? "?"} (${slash(path.relative(siteDir, copy.dir)) || "."})`
    if (probe.status === "ok") {
      lmdb ??= probe.lmdb
      continue
    }
    cause ??= probe.error
    if (probe.status === "stub") {
      wrongPackage = true
      lines.push(`${name} gets @goatly/no-lmdb from the site's "lmdb" override`)
    } else if (probe.status === "missing") {
      wrongPackage = true
      lines.push(
        copy.declaresLmdb
          ? `${name} finds no lmdb (it is not installed, or an override removes it, e.g. pnpm's "gatsby-core-utils>lmdb": "-")`
          : `${name} finds no lmdb (this version does not depend on lmdb: add lmdb to the site's dependencies)`,
      )
    } else {
      if (isBun) failedOnBun = true
      lines.push(`${name} could not load lmdb: ${firstLine(probe.error)}`)
    }
  }
  if (lines.length) {
    const message = [
      "GOATLY_CORE_UTILS_STORAGE=lmdb makes gatsby-core-utils use the lmdb package, but:",
      ...lines,
      ...(wrongPackage
        ? [
            `Remove the "lmdb" entry for gatsby-core-utils from the site's package manager config ("overrides" or "resolutions" in package.json, "overrides" in pnpm-workspace.yaml) and reinstall. npm keeps @goatly/no-lmdb until node_modules and package-lock.json are deleted: rm -rf node_modules package-lock.json && npm install. pnpm 11 and later also need "lmdb: false" under allowBuilds.`,
          ]
        : []),
      ...(failedOnBun
        ? [
            "The lmdb 2.5.3 that gatsby-core-utils pins does not load on Bun: run goatly with Node.js.",
          ]
        : []),
      "Or unset GOATLY_CORE_UTILS_STORAGE to keep gatsby-core-utils' data in goatly's SQLite store.",
    ].join("\n")
    throw new Error(message, cause === undefined ? undefined : { cause })
  }

  // (gatsby-core-utils opens it with these options: the same environment, so it is closed again
  // before gatsby-core-utils opens it, in this process or in a query worker)
  const dbDir = path.join(o.cacheDir, "data", "gatsby-core-utils")
  if (isDirectory(dbDir)) {
    try {
      const root = lmdb!.open({
        name: "root",
        path: dbDir,
        compression: true,
        sharedStructuresKey: Symbol.for("structures"),
      })
      try {
        await root.openDB({ name: "mutex" }).clearAsync()
      } finally {
        await root.close()
      }
    } catch (e) {
      throw new Error(
        `GOATLY_CORE_UTILS_STORAGE=lmdb: could not clear the mutexes in .cache/data/gatsby-core-utils (${firstLine(e)}). Delete that directory (remote files are then downloaded again) and build again.`,
        { cause: e },
      )
    }
  }
  o.info(
    "gatsby-core-utils keeps its data in lmdb (.cache/data/gatsby-core-utils): GOATLY_CORE_UTILS_STORAGE=lmdb",
  )
}

type Probe =
  | { status: "ok"; lmdb: { open(options: object): any } }
  | { status: "stub" | "missing" | "load"; error?: unknown }

/** what the copy's own `utils/get-lmdb` returns (outside goatly's hooks, which map it in sqlite mode only) */
function probeLmdb(copy: CoreUtilsCopy): Probe {
  let lmdb: any
  try {
    lmdb = createRequire(path.join(copy.dir, "package.json"))("./dist/utils/get-lmdb.js").getLmdb()
  } catch (e) {
    const error = e as NodeJS.ErrnoException
    const missing = error?.code === "MODULE_NOT_FOUND" && /['"]lmdb['"]/.test(error.message)
    return { status: missing ? "missing" : "load", error: e }
  }
  if (lmdb?.__goatlyNoLmdb) return { status: "stub" }
  if (typeof lmdb?.open !== "function")
    return {
      status: "load",
      error: new Error(
        `its lmdb has no open() (${typeof lmdb === "object" ? "an object" : typeof lmdb})`,
      ),
    }
  return { status: "ok", lmdb }
}

function firstLine(error: unknown): string {
  return String((error as Error)?.message ?? error).split("\n")[0]!
}

function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory()
  } catch {
    return false
  }
}

function realpath(p: string): string {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}
