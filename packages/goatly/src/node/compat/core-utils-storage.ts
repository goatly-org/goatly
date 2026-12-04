import fs from "node:fs"
import path from "node:path"

/**
 * Where gatsby-core-utils keeps its remote file records and mutexes (`GOATLY_CORE_UTILS_STORAGE`):
 * - `sqlite` (unset or empty, the default): goatly's SQLite store, `.cache/data/gatsby-core-utils.sqlite`
 *   (compat/core-utils-lmdb replaces its `utils/get-lmdb`)
 * - `lmdb`: the lmdb package, in `.cache/data/gatsby-core-utils`, as under Gatsby (Node.js only)
 *
 * An environment variable (also from the site's .env files, which are loaded before goatly's hooks
 * are registered): gatsby-config is loaded after that, and can itself load gatsby-core-utils.
 * Dependency-free (module-hooks, compat/core-utils-prepare and info use it).
 */
export type CoreUtilsStorage = "sqlite" | "lmdb"

/** undefined: an invalid value */
export function parseCoreUtilsStorage(raw: string | undefined): CoreUtilsStorage | undefined {
  const value = (raw ?? "").trim().toLowerCase()
  if (value === "" || value === "sqlite") return "sqlite"
  if (value === "lmdb") return "lmdb"
  return undefined
}

/** the mode of `env`; throws for an invalid value */
export function coreUtilsStorage(env: NodeJS.ProcessEnv = process.env): CoreUtilsStorage {
  const raw = env.GOATLY_CORE_UTILS_STORAGE
  const mode = parseCoreUtilsStorage(raw)
  if (mode) return mode
  const error = new Error(
    `GOATLY_CORE_UTILS_STORAGE is "${raw}": use "sqlite" (goatly's SQLite store, the default) or "lmdb" (gatsby-core-utils uses the lmdb package, as under Gatsby; Node.js only).`,
  )
  ;(error as NodeJS.ErrnoException).code = "GOATLY_CORE_UTILS_STORAGE_INVALID"
  throw error
}

export interface InstalledPackage {
  name: string
  version?: string
  /** real path */
  dir: string
}

export interface CoreUtilsCopy {
  /** real path */
  dir: string
  version?: string
  /** it has `dist/utils/get-lmdb.js` (3.8 and later, and 2.15-style copies) */
  usesLmdb: boolean
  /** its package.json depends on lmdb */
  declaresLmdb: boolean
  /** what its `require("lmdb")` finds (a node_modules lookup) */
  lmdb?: InstalledPackage
}

/** a cap on findCoreUtils' walk */
export const MAX_PACKAGE_DIRS = 50_000
/** how deep findCoreUtils looks into nested node_modules (npm and Yarn's node-modules linker) */
const MAX_DEPTH = 8

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return undefined
  }
}

function realpath(p: string): string {
  try {
    return fs.realpathSync(p)
  } catch {
    return p
  }
}

/** (sorted: the same order on every file system) */
function list(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort()
  } catch {
    return []
  }
}

/**
 * The package `require(name)` from a file in `fromDir` finds, as Node's node_modules lookup does
 * (exports maps and NODE_PATH ignored).
 */
export function lookupPackage(fromDir: string, name: string): InstalledPackage | undefined {
  for (let dir = path.resolve(fromDir); ; dir = path.dirname(dir)) {
    // (Node skips node_modules/node_modules)
    if (path.basename(dir) !== "node_modules") {
      const pkgDir = path.join(dir, "node_modules", name)
      const pkg = readJson(path.join(pkgDir, "package.json"))
      if (pkg)
        return {
          name: typeof pkg.name === "string" ? pkg.name : name,
          ...(typeof pkg.version === "string" ? { version: pkg.version } : {}),
          dir: realpath(pkgDir),
        }
    }
    if (path.dirname(dir) === dir) return undefined
  }
}

/**
 * The copies of gatsby-core-utils installed for the site: in the node_modules of `siteDir` and of
 * every directory above it (workspaces), nested ones (npm, Yarn) and pnpm's and Bun's virtual
 * stores. Never throws. Yarn PnP is not inspected (`nodeModules`: whether any node_modules exists).
 */
export function findCoreUtils(siteDir: string): {
  copies: CoreUtilsCopy[]
  nodeModules: boolean
  truncated: boolean
} {
  const copies = new Map<string, CoreUtilsCopy>()
  const visited = new Set<string>()
  let nodeModules = false
  let packageDirs = 0
  let truncated = false

  const add = (dir: string) => {
    const pkg = readJson(path.join(dir, "package.json"))
    if (pkg?.name !== "gatsby-core-utils") return
    const real = realpath(dir)
    if (copies.has(real)) return
    const lmdb = lookupPackage(real, "lmdb")
    copies.set(real, {
      dir: real,
      ...(typeof pkg.version === "string" ? { version: pkg.version } : {}),
      usesLmdb: fs.existsSync(path.join(real, "dist", "utils", "get-lmdb.js")),
      declaresLmdb: pkg.dependencies?.lmdb != null,
      ...(lmdb ? { lmdb } : {}),
    })
  }

  const walk = (nm: string, depth: number) => {
    if (truncated) return
    let real: string
    try {
      real = fs.realpathSync(nm)
      if (!fs.statSync(real).isDirectory()) return
    } catch {
      return
    }
    if (visited.has(real)) return
    visited.add(real)
    nodeModules = true
    const packages: string[] = []
    for (const entry of list(real)) {
      if (entry === ".pnpm" || entry === ".bun") {
        for (const stored of list(path.join(real, entry)))
          if (stored.startsWith("gatsby-core-utils@"))
            add(path.join(real, entry, stored, "node_modules", "gatsby-core-utils"))
      } else if (entry.startsWith(".")) continue
      else if (entry.startsWith("@"))
        for (const scoped of list(path.join(real, entry))) packages.push(path.join(entry, scoped))
      else packages.push(entry)
    }
    for (const name of packages) {
      if (++packageDirs > MAX_PACKAGE_DIRS) {
        truncated = true
        return
      }
      const dir = path.join(real, name)
      if (path.basename(name) === "gatsby-core-utils") add(dir)
      if (depth < MAX_DEPTH) walk(path.join(dir, "node_modules"), depth + 1)
    }
  }

  try {
    for (let dir = path.resolve(siteDir); ; dir = path.dirname(dir)) {
      if (path.basename(dir) !== "node_modules") walk(path.join(dir, "node_modules"), 0)
      if (path.dirname(dir) === dir) break
    }
  } catch {
    // (never throws: what was found so far)
  }
  return { copies: [...copies.values()], nodeModules, truncated }
}
