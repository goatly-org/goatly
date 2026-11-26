/**
 * `little-gatsby info`: a report of the environment (system, runtime, memory, site files and the
 * installed versions of the packages that matter), meant to be pasted into bug reports. It reads
 * files only – gatsby-config and gatsby-node are not loaded – and never throws: what it cannot find
 * is reported as missing.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import v8 from "node:v8"
import { fileURLToPath } from "node:url"
import { resolveApiFile } from "./loader/import-module"
import { availableMemoryMb, totalMemoryMb, userHeapLimit } from "./utils/memory"

export interface PackageInfo {
  name: string
  /** the range in the site's package.json, if it lists the package */
  wanted?: string
  /** the installed version, resolved from the site directory */
  installed?: string
  /** the name of the installed package when it differs (`gatsby` → `little-gatsby`) */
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
  littleGatsby: { version?: string; path: string }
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
  env: Record<string, string>
}

const MB = 1048576
/** a cap on directory walks, so `info` stays fast on .cache/public of very large sites */
export const MAX_WALK_ENTRIES = 250_000
const API_FILES = ["gatsby-config", "gatsby-node", "gatsby-browser", "gatsby-ssr"]
/** packages always reported, listed in the site's package.json or not */
const CORE_PACKAGES = ["gatsby", "little-gatsby", "react", "react-dom", "vite", "typescript"]
/** environment variables that are safe to print and affect builds (not GATSBY_*: may hold keys) */
const ENV_NAMES = ["NODE_ENV", "NODE_OPTIONS", "BUN_OPTIONS", "CI", "GATSBY_VERBOSE"]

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
  if (env.LITTLE_GATSBY_RESPAWNED) return "little-gatsby (75% of the memory)"
  return "Node.js default"
}

/** Bun: what limits heaps (worker threads measure their heaps against budgets, see utils/memory) */
function bunHeapSource(env: NodeJS.ProcessEnv): string {
  const growth = env.BUN_JSC_smallHeapGrowthFactor
  return `none – JavaScriptCore's heap growth ${growth ? `${growth}× (BUN_JSC_smallHeapGrowthFactor)` : "default"}`
}

function isContainer(): boolean {
  if (fs.existsSync("/.dockerenv") || fs.existsSync("/run/.containerenv")) return true
  try {
    return /docker|containerd|kubepods|lxc/.test(fs.readFileSync("/proc/1/cgroup", "utf8"))
  } catch {
    return false
  }
}

function littleGatsbyPackage(): { version?: string; path: string } {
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

  const bun = (process.versions as Record<string, string | undefined>).bun
  const cpus = os.cpus()
  const reported: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (
      name.startsWith("LITTLE_GATSBY_") ||
      name.startsWith("BUN_JSC_") ||
      ENV_NAMES.includes(name)
    )
      reported[name] = value
  }

  return {
    littleGatsby: littleGatsbyPackage(),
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
      heapLimitSource: bun ? bunHeapSource(env) : heapLimitSource(env),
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
    env: reported,
  }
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
  section("little-gatsby", [
    ["Version", info.littleGatsby.version ?? "unknown"],
    ["Path", tildify(info.littleGatsby.path)],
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
  section(
    "Environment",
    Object.entries(info.env).sort(([a], [b]) => a.localeCompare(b)),
  )
  return lines.join("\n").slice(1) + "\n"
}
