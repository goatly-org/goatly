import fs from "node:fs"
import Module, { createRequire } from "node:module"
import * as nodeModule from "node:module"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { isBun } from "../utils/runtime"
import { slash } from "../utils/paths"
import { parseSync } from "../utils/parser"
import {
  coreUtilsStorage,
  parseCoreUtilsStorage,
  type CoreUtilsStorage,
} from "./core-utils-storage"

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
  "gatsby/dist/schema/types/type-builders": "node/schema/type-builders.js",
  "gatsby/dist/utils/create-node-id": "node/compat/create-node-id-shim.js",
}

/** where gatsby-core-utils keeps its data in this process (fixed at the first registration) */
let coreUtilsMode: CoreUtilsStorage = "sqlite"
let registered = false
/**
 * Where gatsby-core-utils keeps its data in this process: the mode goatly's hooks were registered
 * with, else `GOATLY_CORE_UTILS_STORAGE` (a thread or process started by the main thread gets the
 * main thread's mode in it, see coreUtilsStorageEnv). An invalid value never gets that far (the
 * main thread stops first): it counts as the default.
 */
export const getCoreUtilsStorage = (): CoreUtilsStorage =>
  registered
    ? coreUtilsMode
    : (parseCoreUtilsStorage(process.env.GOATLY_CORE_UTILS_STORAGE) ?? "sqlite")
/**
 * `GOATLY_CORE_UTILS_STORAGE` for the environment of a thread or process this one starts (query
 * and render workers, the bundler's process): this process's mode, not the variable's value now –
 * gatsby-config or a plugin may have set it after the hooks were registered, and that thread would
 * use another store
 */
export const coreUtilsStorageEnv = (): { GOATLY_CORE_UTILS_STORAGE: CoreUtilsStorage } => ({
  GOATLY_CORE_UTILS_STORAGE: getCoreUtilsStorage(),
})
/** goatly's SQLite store that replaces gatsby-core-utils' `utils/get-lmdb` */
export const coreUtilsShimFile = (): string => distFile("node/compat/core-utils-lmdb.js")
const GET_LMDB_MJS = /[\\/]gatsby-core-utils[\\/]dist[\\/]utils[\\/]get-lmdb\.mjs$/

/** gatsby-core-utils' `utils/get-storage` requiring `./get-lmdb` (fetchRemoteFile, createMutex) */
export function isCoreUtilsGetLmdb(specifier: string, parent: string | undefined): boolean {
  return (
    !!parent &&
    /[\\/]gatsby-core-utils[\\/]/.test(parent) &&
    (specifier === "./get-lmdb" ||
      specifier === "./get-lmdb.js" ||
      specifier === "./get-lmdb.mjs") &&
    /[\\/]utils[\\/][^\\/]+$/.test(parent)
  )
}

/**
 * Internal modules of Gatsby packages replaced by goatly (see compat/md5-file and
 * compat/core-utils-lmdb). md5-file in both modes; get-lmdb only in `sqlite` mode: with
 * `GOATLY_CORE_UTILS_STORAGE=lmdb`, gatsby-core-utils' own get-lmdb loads the lmdb package.
 */
export function mapInternalSpecifier(
  specifier: string,
  parent: string | undefined,
  mode: CoreUtilsStorage = getCoreUtilsStorage(),
): string | undefined {
  if (!parent || !/[\\/]gatsby-core-utils[\\/]/.test(parent)) return undefined
  if (specifier === "./md5-file" || specifier === "./md5-file.js" || specifier === "./md5-file.mjs")
    return distFile("compat/md5-file.js")
  // no lmdb 2.5.3 (see compat/core-utils-lmdb)
  if (mode === "sqlite" && isCoreUtilsGetLmdb(specifier, parent)) return coreUtilsShimFile()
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
 * Redirects `require("gatsby/...")` / `import "gatsby/..."` coming from Gatsby plugins
 * to goatly equivalents, so unmodified npm plugins work even when the real
 * `gatsby` package is not installed (and without an npm alias).
 *
 * - Node.js: `module.registerHooks` (sync resolve hook, covers import and require)
 * - Bun: patches `Module._resolveFilename` (covers require, which all npm Gatsby
 *   plugins use). For ESM `import "gatsby/..."` under Bun, alias the package:
 *   `"gatsby": "npm:goatly"`. gatsby-core-utils' `get-lmdb.mjs` is replaced with a `Bun.plugin`.
 *
 * `GOATLY_CORE_UTILS_STORAGE` (see compat/core-utils-storage) is read at the first registration
 * in a process: an invalid value, or another value at a later registration, throws.
 */
export function registerGatsbyModuleHooks(options: { build?: boolean } = {}) {
  if (options.build && process.env.GOATLY_BUILD_FILE_WATCHERS !== "true") replaceChokidar = true
  const mode = coreUtilsStorage()
  if (registered) {
    if (mode !== coreUtilsMode)
      throw new Error(
        `GOATLY_CORE_UTILS_STORAGE changed from "${coreUtilsMode}" to "${mode}" in this process, after goatly's module hooks were set up for "${coreUtilsMode}": run a build with another value in a new process.`,
      )
    return
  }
  registered = true
  coreUtilsMode = mode
  installResolveHooks()
  if (mode === "sqlite" && isBun) registerBunCoreUtilsPlugin()
}

/**
 * Bun: ESM imports of gatsby-core-utils (a site's gatsby-node.ts, a plugin's .mjs) do not go
 * through `Module._resolveFilename`: its `utils/get-lmdb.mjs` re-exports the store instead.
 */
function registerBunCoreUtilsPlugin() {
  const Bun = (globalThis as any).Bun
  if (!Bun?.plugin) return
  const url = pathToFileURL(coreUtilsShimFile()).href
  Bun.plugin({
    name: "goatly:core-utils-lmdb",
    setup(build: any) {
      build.onLoad({ filter: GET_LMDB_MJS }, () => ({
        contents: `export { getLmdb } from ${JSON.stringify(url)}\n`,
        loader: "js",
      }))
    },
  })
}

function installResolveHooks() {
  const registerHooks = (nodeModule as any).registerHooks as
    | typeof import("node:module").registerHooks
    | undefined
  if (!isBun && typeof registerHooks === "function") {
    registerHooks({
      resolve(specifier, context, nextResolve) {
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
        return nextResolve(specifier, context)
      },
    })
    return
  }
  const M = Module as any
  const original = M._resolveFilename
  if (typeof original !== "function") return
  M._resolveFilename = function resolveFilename(request: string, ...rest: unknown[]) {
    const parent = rest[0] as { filename?: string } | undefined
    const mapped =
      mapGatsbySpecifier(request) ??
      mapInternalSpecifier(request, parent?.filename) ??
      mapWatcherSpecifier(request, parent?.filename)
    if (mapped) return mapped
    return original.call(this, request, ...rest)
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
        })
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
