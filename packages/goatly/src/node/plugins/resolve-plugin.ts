import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { createNodeId } from "../utils/create-node-id"
import { slash } from "../utils/paths"

export interface ResolvedPluginInfo {
  resolve: string
  /** the plugin's name: its package's, or the Gatsby plugin's that the package runs as */
  name: string
  /** the package's own name (its package.json's, else the name it was found by) */
  packageName: string
  version: string
  id: string
  packageJson: Record<string, any>
}

function readJson(file: string): any {
  return JSON.parse(fs.readFileSync(file, "utf8"))
}

/** Looks a package up in the node_modules folders from `fromDir` up, and only there. */
export function findInstalledPackageDir(name: string, fromDir: string): string | undefined {
  let dir = path.resolve(fromDir)
  while (true) {
    const candidate = path.join(dir, "node_modules", name)
    if (fs.existsSync(path.join(candidate, "package.json"))) return fs.realpathSync(candidate)
    const parent = path.dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/** Looks a package up in node_modules folders walking up from `fromDir` (ignores `exports` restrictions). */
function findPackageDir(name: string, fromDir: string): string | undefined {
  const installed = findInstalledPackageDir(name, fromDir)
  if (installed) return installed
  // last resort: Node resolution (handles global paths, pnp-ish setups)
  try {
    const req = createRequire(path.join(fromDir, "noop.js"))
    let p = path.dirname(req.resolve(name))
    while (p !== path.dirname(p)) {
      if (fs.existsSync(path.join(p, "package.json"))) {
        const pkg = readJson(path.join(p, "package.json"))
        if (pkg.name === name) return p
      }
      p = path.dirname(p)
    }
  } catch {}
  return undefined
}

export function createPluginId(name: string, plugin?: unknown): string {
  return createNodeId(
    name +
      (plugin && typeof plugin === "object" ? JSON.stringify((plugin as any).options ?? {}) : ""),
    "Plugin",
  )
}

/** Same resolution algorithm as Gatsby's `resolvePlugin` (local `plugins/` dir first, then node_modules). */
export function resolvePlugin(pluginName: string, rootDir: string): ResolvedPluginInfo {
  // absolute or relative path to a plugin directory
  if (path.isAbsolute(pluginName) || pluginName.startsWith(".")) {
    let dir = path.resolve(rootDir, pluginName)
    if (fs.existsSync(dir) && fs.statSync(dir).isFile()) dir = path.dirname(dir)
    if (!fs.existsSync(dir)) throw new Error(`Unable to find plugin at "${pluginName}"`)
    return fromDir(dir, path.basename(dir))
  }
  const local = path.join(rootDir, "plugins", pluginName)
  if (fs.existsSync(local)) return fromDir(local, pluginName)
  const dir = findPackageDir(pluginName, rootDir)
  if (!dir) {
    throw new Error(
      `Unable to find plugin "${pluginName}". Perhaps you need to install its package?`,
    )
  }
  return fromDir(dir, pluginName)
}

/**
 * The Gatsby plugin that a package runs as: `"goatly": { "runsAs": "gatsby-source-filesystem" }` in
 * its package.json, like @goatly/source-filesystem. The package is that plugin for the site, under
 * its name: its nodes have the same owner and ids, its node types are the Gatsby plugin's (other
 * plugins create them with its name, e.g. File nodes through createRemoteFileNode), and its cache
 * is the one that the Gatsby plugin's helpers use. load-plugins.ts stops a site that lists both
 * (`checkRunsAs`). Which modules other plugins get when they require the Gatsby plugin is
 * `goatly.replaces` (`packageReplacements` in load-plugins.ts).
 */
export function runsAs(packageJson: Record<string, any>): string | undefined {
  const name = packageJson.goatly?.runsAs
  return typeof name === "string" && name ? name : undefined
}

function fromDir(dir: string, fallbackName: string): ResolvedPluginInfo {
  let packageJson: Record<string, any> = {}
  const pkgFile = path.join(dir, "package.json")
  if (fs.existsSync(pkgFile)) packageJson = readJson(pkgFile)
  const packageName = packageJson.name ?? fallbackName
  const name = runsAs(packageJson) ?? packageName
  return {
    resolve: slash(dir),
    name,
    packageName,
    version: packageJson.version ?? "1.0.0",
    id: createPluginId(name),
    packageJson,
  }
}

/** Resolves a sub-plugin module entry (e.g. gatsby-remark-* main file). */
export function resolvePluginModulePath(
  info: Pick<ResolvedPluginInfo, "resolve">,
  entry?: string,
): string | undefined {
  const req = createRequire(path.join(info.resolve, "package.json"))
  try {
    return req.resolve(entry ? path.join(info.resolve, entry) : info.resolve)
  } catch {
    for (const ext of [".ts", ".mts", ".js", ".mjs", ".cjs"]) {
      const f = path.join(info.resolve, (entry ?? "index") + ext)
      if (fs.existsSync(f)) return f
    }
  }
  return undefined
}
