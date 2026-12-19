import fs from "node:fs"
import Module, { createRequire } from "node:module"
import * as nodeModule from "node:module"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { reporter } from "../reporter"
import { isBun } from "../utils/runtime"
import { slash } from "../utils/paths"
import { parseSync } from "../utils/parser"

const here = path.dirname(fileURLToPath(import.meta.url))
// dist/node/compat -> package root
const packageRoot = path.resolve(here, "../../..")

function distFile(rel: string) {
  return path.join(packageRoot, "dist", rel)
}

const MAP: Record<string, string> = {
  gatsby: "compat/gatsby-node-entry.js",
  "gatsby/graphql": "graphql.js",
  "gatsby/reporter": "reporter.js",
  "gatsby/utils": "utils.js",
  "gatsby/package.json": "compat/gatsby-package.json",
  "gatsby/apis.json": "compat-apis.json",
  "gatsby/dist/redux": "node/compat/redux-shim.js",
  "gatsby/dist/redux/index": "node/compat/redux-shim.js",
  "gatsby/dist/redux/index.js": "node/compat/redux-shim.js",
  "gatsby/dist/datastore": "node/compat/datastore-shim.js",
  "gatsby/dist/datastore/index": "node/compat/datastore-shim.js",
  "gatsby/dist/datastore/index.js": "node/compat/datastore-shim.js",
  "gatsby/dist/schema/types/type-builders": "node/schema/type-builders.js",
  "gatsby/dist/utils/create-node-id": "node/compat/create-node-id-shim.js",
  "gatsby/dist/utils/get-cache": "node/compat/get-cache-shim.js",
  "gatsby/dist/utils/get-cache.js": "node/compat/get-cache-shim.js",
}

/**
 * Internal modules of Gatsby packages replaced by goatly (see compat/md5-file and
 * compat/core-utils-lmdb)
 */
export function mapInternalSpecifier(
  specifier: string,
  parent: string | undefined,
): string | undefined {
  if (!parent || !/[\\/]gatsby-core-utils[\\/]/.test(parent)) return undefined
  if (specifier === "./md5-file" || specifier === "./md5-file.js" || specifier === "./md5-file.mjs")
    return distFile("compat/md5-file.js")
  // required by utils/get-storage (fetchRemoteFile, createMutex): no lmdb 2.5.3
  if (
    (specifier === "./get-lmdb" ||
      specifier === "./get-lmdb.js" ||
      specifier === "./get-lmdb.mjs") &&
    /[\\/]utils[\\/][^\\/]+$/.test(parent)
  )
    return distFile("node/compat/core-utils-lmdb.js")
  return undefined
}

/** `goatly build`: plugins get a chokidar that does not watch (see compat/chokidar-shim) */
let replaceChokidar = false
const KEEP_CHOKIDAR =
  /[\\/]node_modules[\\/](?:\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?(?:vite|rolldown|@vitejs|@rolldown)[\\/]/

export function mapWatcherSpecifier(
  specifier: string,
  parent: string | undefined,
): string | undefined {
  if (!replaceChokidar || specifier !== "chokidar" || !parent) return undefined
  const parentPath = parent.startsWith("file:") ? fileURLToPath(parent) : parent
  if (KEEP_CHOKIDAR.test(parentPath) || parentPath.startsWith(packageRoot + path.sep))
    return undefined
  return distFile("node/compat/chokidar-shim.js")
}

export function mapGatsbySpecifier(specifier: string): string | undefined {
  if (specifier !== "gatsby" && !specifier.startsWith("gatsby/")) return undefined
  const target = MAP[specifier]
  return target ? distFile(target) : undefined
}

/**
 * Packages that a plugin in gatsby-config replaces (its package.json's `goatly.replaces`): the
 * replaced package's name → the replacing plugin and the files of the modules it has in their
 * place, by subpath ("." for the package itself, "./plugin-options" for a module in it)
 */
export interface PackageReplacement {
  /** the replacing plugin's package name */
  by: string
  /** its directory */
  root: string
  modules: Record<string, string>
}

let replacements = new Map<string, PackageReplacement>()

/** Sets the replaced packages of the site's plugins (see `packageReplacements` in load-plugins). */
export function setPackageReplacements(next: Map<string, PackageReplacement>) {
  replacements = next
  if (isBun) registerBunReplacedModules()
}

/** `@scope/name/sub` → [`@scope/name`, `./sub`]; `name` → [`name`, `.`] */
function splitSpecifier(specifier: string): [string, string] | undefined {
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.includes(":"))
    return undefined
  const parts = specifier.split("/")
  const n = specifier.startsWith("@") ? 2 : 1
  if (parts.length < n || !parts[n - 1]) return undefined
  const rest = parts.slice(n).join("/")
  return [parts.slice(0, n).join("/"), rest ? `./${rest}` : "."]
}

/**
 * The module a plugin's `require("gatsby-plugin-sharp")` (or a module of it) loads when a plugin
 * in gatsby-config replaces that package. A module of it that the replacement has no equivalent
 * of fails with an error that says so, rather than loading the replaced package next to its
 * replacement. Left as they are: the replaced package's package.json, and what the replacing
 * plugin, goatly or the replaced package itself (when it is installed) require.
 */
export function mapReplacedSpecifier(
  specifier: string,
  parent: string | undefined,
): string | undefined {
  if (replacements.size === 0) return undefined
  const split = splitSpecifier(specifier)
  const replacement = split && replacements.get(split[0])
  if (!split || !replacement) return undefined
  const [name, subpath] = split
  if (subpath === "./package.json") return undefined
  const parentPath = parent?.startsWith("file:") ? fileURLToPath(parent) : parent
  if (parentPath) {
    const inside = (dir: string) => parentPath.startsWith(dir + path.sep)
    if (inside(replacement.root) || inside(packageRoot)) return undefined
    const own = `${path.sep}node_modules${path.sep}${name.split("/").join(path.sep)}${path.sep}`
    if (parentPath.includes(own)) return undefined
  }
  const file = replacement.modules[subpath]
  if (file) return file
  throw new Error(
    `${replacement.by} replaces ${name} and has no equivalent of "${specifier}"` +
      (parentPath ? ` (required by ${parentPath})` : ""),
  )
}

/** the installed copies of replaced packages whose own code was used, each reported once */
const reportedCopies = new Set<string>()

/**
 * Warns (once per installed copy) when a module resolves a file of a replaced package itself
 * instead of its replacement: by path, before the replacements were set, or (Bun) by an import of a
 * module that the replacement has no equivalent of. The package then runs next to its replacement,
 * and what the two make can differ (gatsby-source-filesystem's File nodes get other digests than
 * @goatly/source-filesystem's).
 */
export function noteReplacedPackageUse(fileOrUrl: string, parent: string | undefined) {
  if (replacements.size === 0) return
  const file = fileOrUrl.startsWith("file:") ? fileURLToPath(fileOrUrl) : fileOrUrl
  if (!path.isAbsolute(file) || file.endsWith(".json")) return
  const from = parent?.startsWith("file:") ? fileURLToPath(parent) : parent
  for (const [name, replacement] of replacements) {
    const segment = `${path.sep}node_modules${path.sep}${name.split("/").join(path.sep)}${path.sep}`
    const at = file.lastIndexOf(segment)
    if (at === -1 || file.startsWith(replacement.root + path.sep)) continue
    const copy = file.slice(0, at + segment.length - 1)
    // (the package's own modules, which it loads once it runs)
    if (from?.startsWith(copy + path.sep) || reportedCopies.has(copy)) return
    reportedCopies.add(copy)
    reporter.warn(
      `${replacement.by} replaces ${name}, but ${from ?? "a module"} loads ${name}'s own code (${copy}): both run in this build, and what they make can differ. Require or import "${name}" by its name to get ${replacement.by}.`,
    )
    return
  }
}

/** Warns about the modules of replaced packages loaded where the hooks don't see it (see above). */
export function checkReplacedPackagesLoaded() {
  for (const [file, mod] of Object.entries(packageRequire.cache))
    noteReplacedPackageUse(
      file,
      (mod as { parent?: { filename?: string } } | undefined)?.parent?.filename,
    )
}

let registered = false

/**
 * Redirects `require("gatsby/...")` / `import "gatsby/..."` coming from Gatsby plugins
 * to goatly equivalents, so unmodified npm plugins work even when the real
 * `gatsby` package is not installed (and without an npm alias).
 *
 * - Node.js: `module.registerHooks` (sync resolve hook, covers import and require)
 * - Bun: patches `Module._resolveFilename` (covers require, which all npm Gatsby
 *   plugins use). For ESM `import "gatsby/..."` under Bun, alias the package:
 *   `"gatsby": "npm:goatly"`.
 */
export function registerGatsbyModuleHooks(options: { build?: boolean } = {}) {
  if (options.build && process.env.GOATLY_BUILD_FILE_WATCHERS !== "true") replaceChokidar = true
  if (registered) return
  registered = true
  const registerHooks = (nodeModule as any).registerHooks as
    | typeof import("node:module").registerHooks
    | undefined
  const hooked = !isBun && typeof registerHooks === "function"
  if (hooked) {
    registerHooks({
      resolve(specifier, context, nextResolve) {
        const replaced = mapReplacedSpecifier(specifier, context.parentURL)
        if (replaced) return { url: pathToFileURL(replaced).href, shortCircuit: true }
        const mapped =
          mapGatsbySpecifier(specifier) ??
          mapInternalSpecifier(specifier, context.parentURL) ??
          mapWatcherSpecifier(specifier, context.parentURL)
        if (mapped) {
          return {
            url: pathToFileURL(mapped).href,
            shortCircuit: true,
            format: mapped.endsWith(".json") ? "json" : "module",
          }
        }
        const resolved = nextResolve(specifier, context)
        noteReplacedPackageUse(resolved.url, context.parentURL)
        return resolved
      },
    })
  }
  // (with the hooks: require.resolve, which they don't see; without them: require too)
  const M = Module as any
  const original = M._resolveFilename
  if (typeof original !== "function") return
  M._resolveFilename = function resolveFilename(request: string, ...rest: unknown[]) {
    const parent = (rest[0] as { filename?: string } | undefined)?.filename
    const mapped =
      mapReplacedSpecifier(request, parent) ??
      (hooked
        ? undefined
        : (mapGatsbySpecifier(request) ??
          mapInternalSpecifier(request, parent) ??
          mapWatcherSpecifier(request, parent)))
    if (mapped) return mapped
    const file = original.call(this, request, ...rest)
    noteReplacedPackageUse(file, parent)
    return file
  }
}

/** What a renderer changes for modules the runtime loads itself (see node/renderer.ts). */
interface RendererNodeHooks {
  resolve?(specifier: string): string | undefined
  specifiers?: string[]
  load?: { filter: RegExp; transform(file: string, code: string): string | undefined }
}

/** The hooks of the current renderer (the runtime hooks below dispatch to them). */
let rendererHooks: RendererNodeHooks | undefined
let dispatchersInstalled = false
/** Bun: the current renderer's load filter as it is registered there */
let currentBunFilter: RegExp | undefined
const bunSpecifiers = new Set<string>()
const bunFilters = new Set<string>()

/**
 * Sets the Node hooks of the site's renderer (gatsby-config `renderer`), on top of the ones above:
 * `resolve` maps bare specifiers to files, `load` rewrites the source of matching files. The
 * runtime hooks are installed once per thread and dispatch to the current renderer's hooks, so a
 * later build in the same process with another renderer (or other options) gets its own.
 *
 * - Node.js: `module.registerHooks` (import and require), plus `Module._resolveFilename` for
 *   `require.resolve`, which does not go through the resolve hook.
 * - Bun: `Module._resolveFilename` (require) and `Bun.plugin`. Bun has no hook for bare specifiers
 *   of ESM imports: each of the renderer's `specifiers` becomes a module that re-exports the file
 *   `resolve` maps it to (`build.module`, which takes precedence over node_modules for import and
 *   require). `onLoad` cannot pass a file on unchanged, and its contents are always ESM, so `load`
 *   only sees ES modules there: `.cjs`/`.cts` files are left out of its filter, and other CommonJS
 *   files it matches fail with an error that says so.
 */
export function setRendererNodeHooks(hooks: RendererNodeHooks | undefined) {
  rendererHooks = hooks && {
    resolve: hooks.resolve?.bind(hooks),
    specifiers: hooks.specifiers,
    load: hooks.load && {
      // without the stateful g/y flags: the filter is tested again and again
      filter: new RegExp(hooks.load.filter.source, hooks.load.filter.flags.replace(/[gy]/g, "")),
      transform: hooks.load.transform.bind(hooks.load),
    },
  }
  currentBunFilter = rendererHooks?.load && esmOnly(rendererHooks.load.filter)
  if (!rendererHooks) return
  installRendererDispatchers()
  if (isBun) registerBunRendererPlugin(rendererHooks)
}

function installRendererDispatchers() {
  if (dispatchersInstalled) return
  dispatchersInstalled = true
  const registerHooks = (nodeModule as any).registerHooks as
    | typeof import("node:module").registerHooks
    | undefined
  if (!isBun && typeof registerHooks === "function")
    registerHooks({
      resolve(specifier, context, nextResolve) {
        const mapped = rendererHooks?.resolve?.(specifier)
        return mapped
          ? { url: pathToFileURL(mapped).href, shortCircuit: true }
          : nextResolve(specifier, context)
      },
      load(url, context, nextLoad) {
        const result = nextLoad(url, context)
        const load = rendererHooks?.load
        if (!load || !url.startsWith("file:") || result.source == null) return result
        const file = fileURLToPath(url)
        if (!load.filter.test(slash(file))) return result
        const source = result.source
        const code =
          typeof source === "string" ? source : Buffer.from(source as any).toString("utf8")
        const transformed = load.transform(file, code)
        return transformed === undefined ? result : { ...result, source: transformed }
      },
    })
  const M = Module as any
  const original = M._resolveFilename
  if (typeof original !== "function") return
  M._resolveFilename = function resolveFilename(request: string, ...rest: unknown[]) {
    return rendererHooks?.resolve?.(request) ?? original.call(this, request, ...rest)
  }
}

/** Bun: registers what this renderer adds (Bun cannot remove plugins, so each part only once). */
function registerBunRendererPlugin(hooks: RendererNodeHooks) {
  const Bun = (globalThis as any).Bun
  if (!Bun?.plugin) return
  const specifiers = (hooks.specifiers ?? []).filter((s) => !bunSpecifiers.has(s))
  const load = hooks.load
  const filterKey = load && `${load.filter.source}/${load.filter.flags}`
  const newFilter = load && !bunFilters.has(filterKey!)
  if (!specifiers.length && !newFilter) return
  for (const s of specifiers) bunSpecifiers.add(s)
  if (newFilter) bunFilters.add(filterKey!)
  Bun.plugin({
    name: "goatly:renderer",
    setup(build: any) {
      if (newFilter)
        // (Bun tests the filter against the native path: on Windows that has backslashes, while
        // the filter is written for the slashed path Node's hook tests – see bunPathFilter)
        build.onLoad({ filter: bunPathFilter(esmOnly(load!.filter)) }, (args: { path: string }) => {
          const code = fs.readFileSync(args.path, "utf8")
          // (registered for an earlier renderer's filter too: transform only what the current one matches)
          const current = rendererHooks?.load
          const transformed =
            current && currentBunFilter?.test(slash(args.path))
              ? (current.transform(args.path, code) ?? code)
              : code
          if (looksLikeCommonJs(args.path, transformed))
            throw new Error(
              `The renderer's nodeHooks.load filter matches ${args.path}, a CommonJS file. On Bun, load can only transform ES modules: narrow the filter.`,
            )
          return { contents: transformed, loader: bunLoader(args.path) }
        })
      for (const specifier of specifiers)
        build.module(specifier, () => {
          const file = rendererHooks?.resolve?.(specifier)
          if (!file) throw new Error(`The renderer no longer maps "${specifier}"`)
          return bunModule(file)
        })
    },
  })
}

/** Bun: a `build.module` that re-exports a file */
function bunModule(file: string) {
  const exports = packageRequire(file)
  // an ES module: its namespace, default export included
  if (Object.prototype.toString.call(exports) === "[object Module]")
    return { exports, loader: "object" }
  // CommonJS: Bun's own interop (default is module.exports, plus its named exports)
  const q = JSON.stringify(file)
  return {
    contents: `import m from ${q}\nexport default m\nexport * from ${q}\n`,
    loader: "js",
  }
}

/** Bun: the specifiers of replaced packages registered as modules (it can't remove them) */
const bunReplaced = new Set<string>()

/**
 * Bun: `import`s of replaced packages, which `Module._resolveFilename` doesn't see. Each specifier
 * that a replacement maps becomes a module that re-exports the replacing one (`build.module` takes
 * precedence over node_modules), for every importer: the replaced packages don't import themselves
 * by name. A specifier no longer replaced (a later build in the process) gets the installed package.
 */
function registerBunReplacedModules() {
  const Bun = (globalThis as any).Bun
  const specifiers = [...replacements]
    .flatMap(([name, { modules }]) =>
      Object.keys(modules).map((sub) => (sub === "." ? name : `${name}/${sub.slice(2)}`)),
    )
    .filter((specifier) => !bunReplaced.has(specifier))
  if (!Bun?.plugin || specifiers.length === 0) return
  for (const specifier of specifiers) bunReplaced.add(specifier)
  Bun.plugin({
    name: "goatly:replaces",
    setup(build: any) {
      for (const specifier of specifiers)
        build.module(specifier, () =>
          bunModule(
            mapReplacedSpecifier(specifier, undefined) ??
              createRequire(path.join(process.cwd(), "package.json")).resolve(specifier),
          ),
        )
    },
  })
}

/**
 * The filter without `.cjs`/`.cts` files (and without the stateful `g`/`y` flags). The lookahead
 * is anchored at the start; the filter itself still matches anywhere in the path (or at its own
 * `^`, which only matches at the start).
 */
export function esmOnly(filter: RegExp): RegExp {
  return new RegExp(
    `^(?!.*\\.c[jt]s$)[\\s\\S]*?(?:${filter.source})`,
    filter.flags.replace(/[gy]/g, ""),
  )
}

/**
 * Bun: the filter it registers `onLoad` with. Bun matches it against the native path, so on
 * Windows every `/` the filter matches also matches `\\` (a superset: the callback tests the
 * original filter against the slashed path, as on Node). Elsewhere the filter itself.
 */
export function bunPathFilter(
  filter: RegExp,
  platform: NodeJS.Platform = process.platform,
): RegExp {
  if (platform !== "win32") return filter
  const src = filter.source
  let out = ""
  let inClass = false
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!
    if (c === "\\") {
      const pair = src.slice(i, i + 2)
      i++
      // (an escaped slash: a slash or a backslash)
      if (pair === "\\/") out += inClass ? "\\/\\\\" : "[\\/\\\\]"
      else out += pair
    } else if (c === "/") out += inClass ? "/\\\\" : "[\\/\\\\]"
    else {
      if (c === "[" && !inClass) inClass = true
      else if (c === "]" && inClass) inClass = false
      out += c
    }
  }
  return new RegExp(out, filter.flags)
}

function bunLoader(file: string): "tsx" | "ts" | "jsx" | "js" {
  const ext = /\.([cm]?[jt]sx?)$/.exec(file)?.[1] ?? "js"
  return ext.endsWith("tsx")
    ? "tsx"
    : ext.endsWith("ts")
      ? "ts"
      : ext.endsWith("jsx")
        ? "jsx"
        : "js"
}

/** No import/export statements, but `module.exports`, `exports.x =` or `require(…)`. */
function looksLikeCommonJs(file: string, code: string): boolean {
  if (/\.m[jt]s$/.test(file)) return false
  if (parseSync(file, code, { lang: bunLoader(file) }).module.hasModuleSyntax) return false
  return /\bmodule\.exports\b|\bexports\.[\w$]+\s*=|\brequire\s*\(/.test(code)
}

export const packageRequire = createRequire(import.meta.url)
export { packageRoot }
