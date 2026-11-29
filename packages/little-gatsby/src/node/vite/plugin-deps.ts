import fs from "node:fs"
import { builtinModules } from "node:module"
import path from "node:path"
import { isCommonJsSource } from "../plugins/static-exports"
import { parseSync, walk } from "../utils/parser"
import { slash } from "../utils/paths"

/**
 * The CommonJS packages that the browser entries of plugins installed from npm import, as entries
 * for Vite's `optimizeDeps.include` (`"gatsby-plugin-image > prop-types"`).
 *
 * The dev server doesn't pre-bundle plugin packages (gatsby-browser files import their modules by
 * path, and a pre-bundled copy would duplicate them, e.g. React contexts), and Vite doesn't
 * discover what files in node_modules import. So the dependencies of what the site imports from a
 * plugin package (e.g. `GatsbyImage` from gatsby-plugin-image) would be served unbundled, and
 * CommonJS ones converted by little-gatsby. Pre-bundled, Rolldown converts them, and Vite gives
 * the plugins' imports of them its own CommonJS interop, as for the site's dependencies.
 *
 * Only a package's browser entry counts (its `browser` field, a `browser` condition in `exports`,
 * or its `module` field), with what it imports from the package by relative path: not `main`,
 * which is Node code in source, transformer and remark plugins. gatsby-browser files are left out:
 * they are entries of Vite's dependency scan already. And only plugins that resolve from the site
 * (`root`) to the same directory: Vite resolves the first part of a nested entry from there (a
 * theme's plugins under pnpm don't).
 */
export function pluginCommonJsDeps(
  plugins: { name: string; dir: string }[],
  root: string,
): string[] {
  const include: string[] = []
  const skip = new Set(["gatsby", "little-gatsby", ...plugins.map((p) => p.name)])
  for (const { name, dir } of plugins) {
    const pkg = readJson(path.join(dir, "package.json"))
    if (!pkg || !resolvesFromRoot(root, name, dir)) continue
    const entry = browserEntry(dir, pkg)
    if (!entry) continue
    for (const spec of bareImports(dir, pkg, [entry]))
      if (!skip.has(packageName(spec)) && isCommonJsPackage(dir, spec))
        include.push(`${name} > ${spec}`)
  }
  return include
}

/** Whether the package `name` resolves from `root` (as Vite resolves it) to `dir`. */
function resolvesFromRoot(root: string, name: string, dir: string): boolean {
  for (let d = root; ; d = path.dirname(d)) {
    const candidate = path.join(d, "node_modules", name)
    if (fs.existsSync(path.join(candidate, "package.json"))) {
      try {
        return slash(fs.realpathSync(candidate)) === slash(fs.realpathSync(dir))
      } catch {
        return false
      }
    }
    if (path.dirname(d) === d) return false
  }
}

/** The package's entry for the browser, when it has one apart from `main`. */
function browserEntry(dir: string, pkg: any): string | undefined {
  const exp = pkg.exports
  const forBrowser =
    pkg.browser !== undefined ||
    typeof pkg.module === "string" ||
    (exp !== undefined && JSON.stringify(exp).includes('"browser"'))
  if (!forBrowser) return undefined
  const entry = packageEntry(dir, pkg)
  return entry && isFile(entry) ? entry : undefined
}

const JS_RE = /\.(m?[jt]sx?|cjs|cts)$/
const BUILTINS = new Set(builtinModules)

/** The bare specifiers that `entries` and the package files they import import. */
function bareImports(dir: string, pkg: any, entries: string[]): Set<string> {
  const bare = new Set<string>()
  const seen = new Set<string>()
  const queue = [...entries]
  while (queue.length) {
    const file = queue.pop()!
    if (seen.has(file)) continue
    seen.add(file)
    let code: string
    try {
      code = fs.readFileSync(file, "utf8")
    } catch {
      continue
    }
    for (const spec of importSpecifiers(file, code)) {
      if (spec.startsWith(".") || spec.startsWith("/")) {
        const target = resolveRelative(dir, pkg, file, spec)
        if (target && JS_RE.test(target)) queue.push(target)
      } else if (!spec.startsWith("node:") && !BUILTINS.has(spec) && !spec.includes(":")) {
        bare.add(spec)
      }
    }
  }
  return bare
}

/** The specifiers of a module's static and dynamic imports, re-exports and `require()` calls. */
function importSpecifiers(file: string, code: string): string[] {
  let program: any
  try {
    const lang = /\.[mc]?tsx?$/.test(file) ? (file.endsWith("x") ? "tsx" : "ts") : "jsx"
    program = parseSync(file, code, { lang, sourceType: "unambiguous" }).program
  } catch {
    return []
  }
  const specs: string[] = []
  const literal = (n: any) =>
    n?.type === "Literal" && typeof n.value === "string" ? (n.value as string) : undefined
  walk(program, {
    ImportDeclaration(n: any) {
      if (n.importKind !== "type") specs.push(n.source.value)
    },
    ExportNamedDeclaration(n: any) {
      if (n.source && n.exportKind !== "type") specs.push(n.source.value)
    },
    ExportAllDeclaration(n: any) {
      if (n.exportKind !== "type") specs.push(n.source.value)
    },
    ImportExpression(n: any) {
      const spec = literal(n.source)
      if (spec) specs.push(spec)
    },
    CallExpression(n: any) {
      const spec =
        n.callee?.type === "Identifier" && n.callee.name === "require" && literal(n.arguments[0])
      if (spec) specs.push(spec)
    },
  } as any)
  return specs
}

const EXTENSIONS = ["", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", "/index.js", "/index.mjs"]

/** A relative import inside the package, with its `browser` field's replacements. */
function resolveRelative(dir: string, pkg: any, from: string, spec: string): string | undefined {
  const base = path.resolve(path.dirname(from), spec)
  for (const ext of EXTENSIONS) {
    const file = browserReplacement(dir, pkg, base + ext)
    if (file && isFile(file)) return file
  }
  return undefined
}

function browserReplacement(dir: string, pkg: any, file: string): string | undefined {
  const map = pkg.browser
  if (!map || typeof map !== "object") return file
  const key = `./${slash(path.relative(dir, file))}`
  if (!(key in map)) return file
  const to = map[key]
  return typeof to === "string" ? path.resolve(dir, to) : undefined
}

/** The conditions Vite resolves `exports` with for the browser in develop. */
const CONDITIONS = ["browser", "development", "module", "import", "default"]

function pickExport(value: any): string | undefined {
  if (typeof value === "string") return value
  if (Array.isArray(value)) {
    for (const v of value) {
      const picked = pickExport(v)
      if (picked) return picked
    }
    return undefined
  }
  if (value && typeof value === "object") {
    for (const [key, v] of Object.entries(value))
      if (CONDITIONS.includes(key)) {
        const picked = pickExport(v)
        if (picked) return picked
      }
  }
  return undefined
}

/** The file Vite loads for `subpath` ("." for the package) of the package in `dir`, in the browser. */
function packageEntry(dir: string, pkg: any, subpath = "."): string | undefined {
  if (pkg.exports !== undefined) {
    const exp = pkg.exports
    const hasSubpaths =
      exp && typeof exp === "object" && !Array.isArray(exp) && Object.keys(exp)[0]?.startsWith(".")
    const target = pickExport(hasSubpaths ? exp[subpath] : subpath === "." ? exp : undefined)
    if (target) return path.resolve(dir, target)
    if (hasSubpaths) return undefined
  }
  if (subpath !== ".") {
    const base = path.resolve(dir, subpath)
    for (const ext of EXTENSIONS) if (isFile(base + ext)) return base + ext
    return undefined
  }
  const field = [
    typeof pkg.browser === "string" ? pkg.browser : undefined,
    pkg.module,
    pkg.main,
  ].find((f) => typeof f === "string")
  const base = path.resolve(dir, field ?? "index.js")
  for (const ext of EXTENSIONS) {
    const file = browserReplacement(dir, pkg, base + ext)
    if (file && isFile(file)) return file
  }
  return undefined
}

function packageName(spec: string): string {
  const parts = spec.split("/")
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!
}

/** Whether `spec` resolves (from the plugin in `fromDir`) to a CommonJS module in the browser. */
function isCommonJsPackage(fromDir: string, spec: string): boolean {
  const name = packageName(spec)
  for (let d = fromDir; ; d = path.dirname(d)) {
    const dir = path.join(d, "node_modules", name)
    const pkg = readJson(path.join(dir, "package.json"))
    if (pkg) {
      const entry = packageEntry(dir, pkg, spec === name ? "." : `./${spec.slice(name.length + 1)}`)
      if (!entry || !JS_RE.test(entry)) return false
      try {
        return isCommonJsSource(fs.readFileSync(entry, "utf8"))
      } catch {
        return false
      }
    }
    if (path.dirname(d) === d) return false
  }
}

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return undefined
  }
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}
