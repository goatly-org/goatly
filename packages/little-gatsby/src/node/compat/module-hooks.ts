import fs from "node:fs"
import Module, { createRequire } from "node:module"
import * as nodeModule from "node:module"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parseSync } from "oxc-parser"
import { isBun } from "../utils/runtime"
import { slash } from "../utils/paths"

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

/** Internal modules of Gatsby packages replaced by little-gatsby (see compat/md5-file) */
export function mapInternalSpecifier(
  specifier: string,
  parent: string | undefined,
): string | undefined {
  if (!parent || !parent.includes("/gatsby-core-utils/")) return undefined
  if (specifier === "./md5-file" || specifier === "./md5-file.js" || specifier === "./md5-file.mjs")
    return distFile("compat/md5-file.js")
  return undefined
}

/** `little-gatsby build`: plugins get a chokidar that does not watch (see compat/chokidar-shim) */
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

let registered = false

/**
 * Redirects `require("gatsby/...")` / `import "gatsby/..."` coming from Gatsby plugins
 * to little-gatsby equivalents, so unmodified npm plugins work even when the real
 * `gatsby` package is not installed (and without an npm alias).
 *
 * - Node.js: `module.registerHooks` (sync resolve hook, covers import and require)
 * - Bun: patches `Module._resolveFilename` (covers require, which all npm Gatsby
 *   plugins use). For ESM `import "gatsby/..."` under Bun, alias the package:
 *   `"gatsby": "npm:little-gatsby"`.
 */
export function registerGatsbyModuleHooks(options: { build?: boolean } = {}) {
  if (options.build && process.env.LITTLE_GATSBY_BUILD_FILE_WATCHERS !== "true")
    replaceChokidar = true
  if (registered) return
  registered = true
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

let rendererHooksRegistered = false

/**
 * Hooks of the site's renderer (gatsby-config `renderer`), on top of the ones above: its `resolve`
 * maps bare specifiers to files, its `load` rewrites the source of matching files. Only registered
 * for renderers that have hooks, once per thread.
 *
 * - Node.js: `module.registerHooks` (import and require), plus `Module._resolveFilename` for
 *   `require.resolve`, which does not go through the resolve hook.
 * - Bun: `Module._resolveFilename` (require) and a `Bun.plugin`. Bun has no hook for bare specifiers
 *   of ESM imports, so each of the renderer's `specifiers` becomes a module with the exports of the
 *   file `resolve` maps it to (`build.module`, which takes precedence over node_modules). `onLoad`
 *   cannot pass a file on unchanged, so CommonJS files it matches are evaluated here.
 */
export function registerRendererNodeHooks(hooks: RendererNodeHooks) {
  if (rendererHooksRegistered) return
  rendererHooksRegistered = true
  const { resolve, load, specifiers } = hooks
  const registerHooks = (nodeModule as any).registerHooks as
    | typeof import("node:module").registerHooks
    | undefined
  if (!isBun && typeof registerHooks === "function") {
    registerHooks({
      ...(resolve && {
        resolve(specifier, context, nextResolve) {
          const mapped = resolve(specifier)
          return mapped
            ? { url: pathToFileURL(mapped).href, shortCircuit: true }
            : nextResolve(specifier, context)
        },
      }),
      ...(load && {
        load(url, context, nextLoad) {
          const result = nextLoad(url, context)
          if (!url.startsWith("file:") || result.source == null) return result
          const file = fileURLToPath(url)
          if (!load.filter.test(slash(file))) return result
          const source = result.source
          const code =
            typeof source === "string" ? source : Buffer.from(source as any).toString("utf8")
          const transformed = load.transform(file, code)
          return transformed === undefined ? result : { ...result, source: transformed }
        },
      }),
    })
  } else if (isBun && (load || (resolve && specifiers?.length))) {
    ;(globalThis as any).Bun?.plugin?.({
      name: "little-gatsby:renderer",
      setup(build: any) {
        if (load)
          build.onLoad({ filter: load.filter }, (args: { path: string }) => {
            const code = fs.readFileSync(args.path, "utf8")
            const transformed = load.transform(args.path, code) ?? code
            if (isCommonJs(args.path, transformed))
              return { exports: evaluateCommonJs(args.path, transformed), loader: "object" }
            return { contents: transformed, loader: bunLoader(args.path) }
          })
        if (resolve)
          for (const specifier of specifiers ?? []) {
            const file = resolve(specifier)
            if (file)
              build.module(specifier, () => ({ exports: packageRequire(file), loader: "object" }))
          }
      },
    })
  }
  if (!resolve) return
  const M = Module as any
  const original = M._resolveFilename
  if (typeof original !== "function") return
  M._resolveFilename = function resolveFilename(request: string, ...rest: unknown[]) {
    return resolve(request) ?? original.call(this, request, ...rest)
  }
}

function bunLoader(file: string): string {
  const ext = /\.([cm]?[jt]sx?)$/.exec(file)?.[1] ?? "js"
  return ext.endsWith("tsx")
    ? "tsx"
    : ext.endsWith("ts")
      ? "ts"
      : ext.endsWith("jsx")
        ? "jsx"
        : "js"
}

/** `.cjs`, or a `.js` file without import/export statements. */
function isCommonJs(file: string, code: string): boolean {
  if (/\.c[jt]s$/.test(file)) return true
  if (/\.m[jt]s$/.test(file)) return false
  return !parseSync(file, code, { lang: bunLoader(file) } as any).module.hasModuleSyntax
}

/**
 * Runs a CommonJS module and returns what Bun's "object" loader needs: its keys become the named
 * exports, and `default` (the whole `module.exports`, as when Node imports CommonJS) is added for
 * ESM importers. (`require` of the file then sees that extra key too.)
 */
function evaluateCommonJs(file: string, code: string): Record<string, unknown> {
  const module = { exports: {} as any }
  const run = new Function("exports", "require", "module", "__filename", "__dirname", code)
  run(module.exports, createRequire(file), module, file, path.dirname(file))
  const exports = module.exports
  if (exports === null || (typeof exports !== "object" && typeof exports !== "function"))
    return { default: exports }
  if (exports.__esModule || Object.hasOwn(exports, "default")) return exports
  return Object.assign({}, exports, { default: exports })
}

export const packageRequire = createRequire(import.meta.url)
export { packageRoot }
