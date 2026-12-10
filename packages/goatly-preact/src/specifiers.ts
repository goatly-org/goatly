import fs from "node:fs"
import path from "node:path"

/**
 * React specifiers and the Preact entry points that replace them (preact/compat), in the browser
 * bundle, the SSR bundle, develop's server rendering and Node.
 *
 * `use-sync-external-store` is left alone: its shims use `React.useSyncExternalStore`, which
 * preact/compat has, and its `with-selector` variants are not in preact/compat.
 */
export const PREACT_SPECIFIERS: Readonly<Record<string, string>> = {
  react: "preact/compat",
  "react/jsx-runtime": "preact/compat/jsx-runtime",
  "react/jsx-dev-runtime": "preact/compat/jsx-dev-runtime",
  "react/compiler-runtime": "preact/compat/compiler-runtime",
  "react-dom": "preact/compat",
  "react-dom/client": "preact/compat/client",
  "react-dom/profiling": "preact/compat",
  "react-dom/test-utils": "preact/test-utils",
  "react-dom/server": "preact/compat/server",
  "react-dom/server.browser": "preact/compat/server",
  "react-dom/server.bun": "preact/compat/server",
  "react-dom/server.edge": "preact/compat/server",
  "react-dom/server.node": "preact/compat/server",
  "react-dom/static.edge": "preact/compat/server",
  scheduler: "preact/compat/scheduler",
}

/**
 * Preact's own entry points: mapped as well, so that every import of Preact (the site's, a
 * dependency's, preact/compat's) gets the one copy the site installed.
 */
const PREACT_ENTRIES = [
  ...new Set([
    ...Object.values(PREACT_SPECIFIERS),
    "preact",
    "preact/hooks",
    "preact/jsx-runtime",
    "preact/jsx-dev-runtime",
  ]),
]

const PREACT_INSTALL_HINT =
  "The renderer @goatly/preact renders with Preact: install it in the site (npm install preact preact-render-to-string)"

/** Conditions of an `import` in Node, in the order Node tests them against an exports map. */
const IMPORT_CONDITIONS = new Set(["node", "import", "module-sync", "default"])

/** The target of a conditional export for `import` in Node (undefined: not exported). */
function exportTarget(target: unknown): string | undefined {
  if (typeof target === "string") return target
  if (Array.isArray(target)) {
    for (const item of target) {
      const found = exportTarget(item)
      if (found) return found
    }
    return undefined
  }
  if (target && typeof target === "object")
    for (const [condition, value] of Object.entries(target))
      if (IMPORT_CONDITIONS.has(condition)) {
        const found = exportTarget(value)
        if (found) return found
      }
  return undefined
}

/** `name` and the subpath of a bare specifier: `preact/compat/client` → `preact`, `./compat/client`. */
function splitSpecifier(specifier: string): { name: string; subpath: string } {
  const parts = specifier.split("/")
  const length = specifier.startsWith("@") ? 2 : 1
  const name = parts.slice(0, length).join("/")
  const rest = parts.slice(length).join("/")
  return { name, subpath: rest ? `./${rest}` : "." }
}

/**
 * The package.json of package `name` as an `import` from `root` finds it: in the `node_modules`
 * directories of `root` and its ancestors. (Not `require.resolve`, which also searches NODE_PATH and
 * the global folders, and needs `./package.json` in the package's exports map.)
 */
export function findManifest(name: string, root: string): string {
  for (let dir = root; ;) {
    const manifest = path.join(dir, "node_modules", name, "package.json")
    if (fs.existsSync(manifest)) return manifest
    const parent = path.dirname(dir)
    if (parent === dir) throw new Error(`Cannot find package "${name}" from ${root}`)
    dir = parent
  }
}

/**
 * The file an `import` of `specifier` from the site loads in Node (the "import" condition: Preact's
 * ES modules, which preact/compat's own imports also load), as a real path. Only exact subpaths of
 * an exports map (Preact has no patterns).
 */
export function resolveImport(specifier: string, root: string): string {
  const { name, subpath } = splitSpecifier(specifier)
  const manifest = findManifest(name, root)
  const pkg = JSON.parse(fs.readFileSync(manifest, "utf8"))
  const exports: unknown = pkg.exports
  // (an exports map with conditions only, or a string or array, is the package root's)
  const subpaths =
    exports && typeof exports === "object" && !Array.isArray(exports)
      ? Object.keys(exports).some((key) => key.startsWith("."))
        ? (exports as Record<string, unknown>)
        : { ".": exports }
      : { ".": exports }
  const target =
    exports === undefined
      ? subpath === "."
        ? (pkg.module ?? pkg.main ?? "index.js")
        : subpath
      : exportTarget(subpaths[subpath])
  if (!target) throw new Error(`"${specifier}" is not exported by ${manifest}`)
  return fs.realpathSync(path.join(path.dirname(manifest), target))
}

const resolvedByRoot = new Map<string, Map<string, string>>()

/**
 * Absolute (real) paths of Preact's entry points, for every React specifier and Preact entry point,
 * resolved from the site: the browser bundle resolves Preact from the site too (Vite's
 * `resolve.dedupe`), so all of them use the copy the site installed.
 */
export function preactFiles(root: string): Map<string, string> {
  const cached = resolvedByRoot.get(root)
  if (cached) return cached
  const byEntry = new Map<string, string>()
  for (const entry of [...PREACT_ENTRIES, "preact-render-to-string"]) {
    try {
      byEntry.set(entry, resolveImport(entry, root))
    } catch (e) {
      throw new Error(`${PREACT_INSTALL_HINT}\n(${entry} could not be resolved: ${String(e)})`, {
        cause: e,
      })
    }
  }
  const files = new Map<string, string>()
  for (const [specifier, entry] of Object.entries(PREACT_SPECIFIERS))
    files.set(specifier, byEntry.get(entry)!)
  for (const [entry, file] of byEntry) files.set(entry, file)
  resolvedByRoot.set(root, files)
  return files
}

/** The version in the package.json of the package a file belongs to (`"?"` if not found). */
export function packageVersion(file: string, name: string): string {
  let dir = path.dirname(file)
  while (dir !== path.dirname(dir)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))
      if (pkg.name === name) return pkg.version
    } catch {}
    dir = path.dirname(dir)
  }
  return "?"
}
