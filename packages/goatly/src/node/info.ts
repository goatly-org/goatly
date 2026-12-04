/**
 * `goatly info`: a report of the environment (system, runtime, memory, site files and the
 * installed versions of the packages that matter), meant to be pasted into bug reports. It reads
 * files only – gatsby-config and gatsby-node are not loaded – and never throws: what it cannot find
 * is reported as missing.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import v8 from "node:v8"
import { fileURLToPath } from "node:url"
import { findCoreUtils, MAX_PACKAGE_DIRS, parseCoreUtilsStorage } from "./compat/core-utils-storage"
import { resolveApiFile } from "./loader/import-module"
import { GATSBY_ENV_ALIASES } from "./utils/env"
import { availableMemoryMb, totalMemoryMb, userHeapLimit } from "./utils/memory"

export interface PackageInfo {
  name: string
  /** the range in the site's package.json, if it lists the package */
  wanted?: string
  /** the installed version, resolved from the site directory */
  installed?: string
  /** the name of the installed package when it differs (`gatsby` → `goatly`) */
  installedAs?: string
}

export interface DirectoryInfo {
  path: string
  exists: boolean
  files?: number
  bytes?: number
  /** the walk stopped after MAX_WALK_ENTRIES entries: files and bytes are lower bounds */
  truncated?: boolean
  modified?: string
}

export interface EnvironmentInfo {
  goatly: { version?: string; path: string }
  system: { os: string; arch: string; cpus: number; cpuModel?: string; container?: boolean }
  runtime: { name: string; version: string; packageManager?: string }
  memory: {
    totalMb: number
    availableMb: number
    /** undefined: Bun (no heap limit per thread) */
    heapLimitMb?: number
    heapLimitSource: string
  }
  site: {
    directory: string
    packageJson: boolean
    apiFiles: Record<string, string | undefined>
    cache: DirectoryInfo
    public: DirectoryInfo
  }
  packages: PackageInfo[]
  /**
   * where gatsby-core-utils keeps its data (`GOATLY_CORE_UTILS_STORAGE`) and what lmdb each of its
   * copies gets; undefined when the site has none and the variable is not set
   */
  coreUtils?: CoreUtilsInfo
  env: Record<string, string>
}

export interface CoreUtilsInfo {
  storage: "sqlite" | "lmdb" | "invalid"
  /** the value of GOATLY_CORE_UTILS_STORAGE, when it is set */
  value?: string
  /** whether there is a node_modules directory (Yarn PnP is not inspected) */
  nodeModules: boolean
  /** the walk stopped after MAX_PACKAGE_DIRS packages */
  truncated: boolean
  /** the copies of gatsby-core-utils, those with the same version and lmdb grouped */
  copies: Array<{
    version?: string
    /** of the first copy, relative to the site, with `/` */
    path: string
    count: number
    /** it has `utils/get-lmdb` (3.8 and later) */
    usesLmdb: boolean
    /** what its `require("lmdb")` finds */
    lmdb?: { name: string; version?: string }
  }>
}

const MB = 1048576
/** a cap on directory walks, so `info` stays fast on .cache/public of very large sites */
export const MAX_WALK_ENTRIES = 250_000
const API_FILES = ["gatsby-config", "gatsby-node", "gatsby-browser", "gatsby-ssr"]
/** packages always reported, listed in the site's package.json or not */
const CORE_PACKAGES = ["gatsby", "goatly", "react", "react-dom", "vite", "typescript"]
/**
 * environment variables that are safe to print and affect builds (not GATSBY_*: may hold keys,
 * except the Gatsby options that goatly reads, see utils/env)
 */
const ENV_NAMES = [
  "NODE_ENV",
  "NODE_OPTIONS",
  "BUN_OPTIONS",
  "CI",
  ...Object.keys(GATSBY_ENV_ALIASES),
  ...Object.values(GATSBY_ENV_ALIASES),
]

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return undefined
  }
}

/** the package.json of `name` as Node would resolve it from `directory` (exports maps ignored) */
export function findInstalledPackage(
  directory: string,
  name: string,
): { version?: string; name?: string; dir: string } | undefined {
  let dir = path.resolve(directory)
  for (;;) {
    const candidate = path.join(dir, "node_modules", name, "package.json")
    const pkg = readJson(candidate)
    if (pkg) return { version: pkg.version, name: pkg.name, dir: path.dirname(candidate) }
    const parent = path.dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/** plugins and themes by naming convention (gatsby-plugin-*, gatsby-source-*, @scope/gatsby-*) */
export function isGatsbyPackage(name: string): boolean {
  return /^(@[^/]+\/)?gatsby-/.test(name)
}

/** files and bytes below `dir`, capped at `limit` entries */
export function directorySize(dir: string, limit = MAX_WALK_ENTRIES): DirectoryInfo {
  let stat: fs.Stats
  try {
    stat = fs.statSync(dir)
  } catch {
    return { path: dir, exists: false }
  }
  let files = 0
  let bytes = 0
  let entries = 0
  let truncated = false
  const stack = [dir]
  while (stack.length && !truncated) {
    const current = stack.pop()!
    let dirents: fs.Dirent[]
    try {
      dirents = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const dirent of dirents) {
      if (++entries > limit) {
        truncated = true
        break
      }
      const full = path.join(current, dirent.name)
      if (dirent.isDirectory()) stack.push(full)
      else if (dirent.isFile()) {
        files++
        try {
          bytes += fs.statSync(full).size
        } catch {}
      }
    }
  }
  return {
    path: dir,
    exists: true,
    files,
    bytes,
    ...(truncated ? { truncated } : {}),
    modified: stat.mtime.toISOString(),
  }
}

/** `pnpm 10.34.9` from npm_config_user_agent (set by npm, pnpm, yarn and bun when they run scripts) */
export function packageManagerFromUserAgent(userAgent: string | undefined): string | undefined {
  const match = /^([\w-]+)\/(\S+)/.exec(userAgent ?? "")
  return match ? `${match[1]} ${match[2]}` : undefined
}

function heapLimitSource(env: NodeJS.ProcessEnv): string {
  const chosen = userHeapLimit(env)
  if (chosen) return chosen.source
  if (env.GOATLY_RESPAWNED) return "goatly (75% of the memory)"
  return "Node.js default"
}

function isContainer(): boolean {
  if (fs.existsSync("/.dockerenv") || fs.existsSync("/run/.containerenv")) return true
  try {
    return /docker|containerd|kubepods|lxc/.test(fs.readFileSync("/proc/1/cgroup", "utf8"))
  } catch {
    return false
  }
}

function goatlyPackage(): { version?: string; path: string } {
  // src/node/info.ts and dist/node/info.js are both two directories below the package root
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
  return { version: readJson(path.join(root, "package.json"))?.version, path: root }
}

export function collectInfo(
  directory: string,
  env: NodeJS.ProcessEnv = process.env,
): EnvironmentInfo {
  const sitePackage = readJson(path.join(directory, "package.json"))
  const declared: Record<string, string> = {
    ...sitePackage?.devDependencies,
    ...sitePackage?.peerDependencies,
    ...sitePackage?.dependencies,
  }
  const names = [
    ...CORE_PACKAGES,
    ...Object.keys(declared)
      .filter((name) => isGatsbyPackage(name))
      .sort(),
  ]
  const packages: PackageInfo[] = []
  for (const name of new Set(names)) {
    const installed = findInstalledPackage(directory, name)
    const wanted = declared[name]
    if (!installed && !wanted) continue
    packages.push({
      name,
      ...(wanted ? { wanted } : {}),
      ...(installed?.version ? { installed: installed.version } : {}),
      ...(installed?.name && installed.name !== name ? { installedAs: installed.name } : {}),
    })
  }

  const coreUtils = collectCoreUtilsInfo(directory, env)

  const bun = (process.versions as Record<string, string | undefined>).bun
  const cpus = os.cpus()
  const reported: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (name.startsWith("GOATLY_") || name.startsWith("BUN_JSC_") || ENV_NAMES.includes(name))
      reported[name] = value
  }

  return {
    goatly: goatlyPackage(),
    system: {
      os: `${os.type()} ${os.release()}`,
      arch: process.arch,
      cpus: typeof os.availableParallelism === "function" ? os.availableParallelism() : cpus.length,
      ...(cpus[0]?.model ? { cpuModel: cpus[0].model.trim() } : {}),
      ...(process.platform === "linux" ? { container: isContainer() } : {}),
    },
    runtime: {
      name: bun ? "Bun" : "Node.js",
      version: bun ?? process.versions.node,
      ...(packageManagerFromUserAgent(env.npm_config_user_agent)
        ? { packageManager: packageManagerFromUserAgent(env.npm_config_user_agent) }
        : {}),
    },
    memory: {
      totalMb: totalMemoryMb(),
      availableMb: availableMemoryMb(),
      // (not on Bun: its v8.getHeapStatistics() walks the heap and reports 10× the peak memory)
      ...(bun ? {} : { heapLimitMb: Math.round(v8.getHeapStatistics().heap_size_limit / MB) }),
      heapLimitSource: bun ? "none on Bun (worker threads have budgets)" : heapLimitSource(env),
    },
    site: {
      directory,
      packageJson: !!sitePackage,
      apiFiles: Object.fromEntries(
        API_FILES.map((base) => {
          const file = resolveApiFile(directory, base)
          return [base, file && path.basename(file)]
        }),
      ),
      cache: directorySize(path.join(directory, ".cache")),
      public: directorySize(path.join(directory, "public")),
    },
    packages,
    ...(coreUtils ? { coreUtils } : {}),
    env: reported,
  }
}

function collectCoreUtilsInfo(
  directory: string,
  env: NodeJS.ProcessEnv,
): CoreUtilsInfo | undefined {
  const value = env.GOATLY_CORE_UTILS_STORAGE
  const found = findCoreUtils(directory)
  if (!found.copies.length && value === undefined) return undefined
  let siteDir = path.resolve(directory)
  try {
    siteDir = fs.realpathSync(siteDir)
  } catch {}
  const copies: CoreUtilsInfo["copies"] = []
  const groups = new Map<string, CoreUtilsInfo["copies"][number]>()
  for (const copy of found.copies) {
    const lmdb = copy.lmdb && {
      name: copy.lmdb.name,
      ...(copy.lmdb.version ? { version: copy.lmdb.version } : {}),
    }
    const key = JSON.stringify([copy.version, copy.usesLmdb, lmdb?.name, lmdb?.version])
    const group = groups.get(key)
    if (group) {
      group.count++
      continue
    }
    const entry = {
      ...(copy.version ? { version: copy.version } : {}),
      path: path.relative(siteDir, copy.dir).replaceAll("\\", "/") || ".",
      count: 1,
      usesLmdb: copy.usesLmdb,
      ...(lmdb ? { lmdb } : {}),
    }
    groups.set(key, entry)
    copies.push(entry)
  }
  return {
    storage: parseCoreUtilsStorage(value) ?? "invalid",
    ...(value !== undefined ? { value } : {}),
    nodeModules: found.nodeModules,
    truncated: found.truncated,
    copies,
  }
}

function coreUtilsRows(info: CoreUtilsInfo): Array<[string, string]> {
  const { storage, value } = info
  const sqlite = "SQLite, .cache/data/gatsby-core-utils.sqlite"
  const rows: Array<[string, string]> = [
    [
      "Storage",
      storage === "invalid"
        ? `invalid: GOATLY_CORE_UTILS_STORAGE=${JSON.stringify(value)} stops build and develop`
        : storage === "lmdb"
          ? "lmdb, .cache/data/gatsby-core-utils (GOATLY_CORE_UTILS_STORAGE=lmdb; Node.js only)"
          : value?.trim()
            ? `${sqlite} (GOATLY_CORE_UTILS_STORAGE=sqlite)`
            : `${sqlite} (default)`,
    ],
  ]
  if (!info.nodeModules)
    rows.push(["Copies", "none found (no node_modules; Yarn PnP is not inspected)"])
  else if (!info.copies.length) rows.push(["Copies", "none found"])
  for (const copy of info.copies) {
    const lmdb = !copy.usesLmdb
      ? "no lmdb (gatsby-core-utils before 3.8 does not use it)"
      : copy.lmdb
        ? `lmdb is ${copy.lmdb.name}${copy.lmdb.version ? ` ${copy.lmdb.version}` : ""}`
        : "no lmdb installed"
    rows.push([
      `gatsby-core-utils ${copy.version ?? "(no version)"}`,
      `${lmdb} – ${copy.path}${copy.count > 1 ? ` (+${copy.count - 1} more)` : ""}`,
    ])
  }
  if (info.truncated)
    rows[rows.length - 1]![1] +=
      ` (stopped after ${MAX_PACKAGE_DIRS.toLocaleString("en-US")} packages)`
  return rows
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ["KB", "MB", "GB", "TB"]
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`
}

/** replaces the home directory with ~, so reports can be shared without the user name */
function tildify(p: string): string {
  const home = os.homedir()
  return home && (p === home || p.startsWith(home + path.sep)) ? "~" + p.slice(home.length) : p
}

function formatDirectory(info: DirectoryInfo): string {
  if (!info.exists) return "missing"
  const more = info.truncated ? "≥ " : ""
  return `${more}${info.files} files, ${more}${formatBytes(info.bytes ?? 0)}, modified ${info.modified}`
}

/** the report as Markdown-friendly text */
export function formatInfo(info: EnvironmentInfo): string {
  const lines: string[] = []
  const section = (title: string, rows: Array<[string, string | undefined]>) => {
    const shown = rows.filter((row): row is [string, string] => row[1] !== undefined)
    if (!shown.length) return
    lines.push("", `  ${title}:`)
    const width = Math.max(...shown.map(([key]) => key.length)) + 1
    for (const [key, value] of shown) lines.push(`    ${(key + ":").padEnd(width + 1)}${value}`)
  }
  const { system, runtime, memory, site } = info
  section("goatly", [
    ["Version", info.goatly.version ?? "unknown"],
    ["Path", tildify(info.goatly.path)],
  ])
  section("System", [
    ["OS", `${system.os} (${system.arch})${system.container ? ", in a container" : ""}`],
    ["CPU", `${system.cpus} × ${system.cpuModel ?? "unknown"}`],
    [
      "Memory",
      `${formatBytes(memory.totalMb * MB)} total, ${formatBytes(memory.availableMb * MB)} available`,
    ],
  ])
  section("Runtime", [
    [runtime.name, runtime.version],
    [
      "Heap limit",
      memory.heapLimitMb === undefined
        ? memory.heapLimitSource
        : `${formatBytes(memory.heapLimitMb * MB)} (${memory.heapLimitSource})`,
    ],
    ["Package manager", runtime.packageManager],
  ])
  section("Site", [
    ["Directory", tildify(site.directory)],
    ["package.json", site.packageJson ? "found" : "missing"],
    ...Object.entries(site.apiFiles).map(([base, file]): [string, string] => [
      base,
      file ?? "none",
    ]),
    [".cache", formatDirectory(site.cache)],
    ["public", formatDirectory(site.public)],
  ])
  section(
    "Packages",
    info.packages.map((pkg) => {
      const installed = pkg.installed
        ? `${pkg.installedAs ? `${pkg.installedAs} ` : ""}${pkg.installed}`
        : "not installed"
      return [pkg.name, pkg.wanted ? `${installed} (wanted ${pkg.wanted})` : installed]
    }),
  )
  if (info.coreUtils) section("gatsby-core-utils storage", coreUtilsRows(info.coreUtils))
  section(
    "Environment",
    Object.entries(info.env).sort(([a], [b]) => a.localeCompare(b)),
  )
  return lines.join("\n").slice(1) + "\n"
}
