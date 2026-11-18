import Module, { createRequire } from "node:module"
import * as nodeModule from "node:module"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { isBun } from "../utils/runtime"
import { mapReactSpecifier, REDACT_SPECIFIERS, redactFiles } from "../vite/redact"
import {
  isRedactFile,
  patchRedactFile,
  REDACT_FILE_FILTER,
  redactFileFilter,
} from "../redact-patches"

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

let redactResolved = false

/**
 * Whether a module Node loads is one of Redact's files. A linked Redact checkout is recognised once
 * its entry points are resolved (redactFiles), so that happens before the first other file.
 */
function isRedactUrl(url: string): boolean {
  if (REDACT_FILE_FILTER.test(url)) return true
  if (!redactResolved) {
    redactResolved = true
    try {
      redactFiles()
    } catch {}
  }
  return isRedactFile(url)
}

/**
 * Redirects `require("gatsby/...")` / `import "gatsby/..."` coming from Gatsby plugins
 * to little-gatsby equivalents, so unmodified npm plugins work even when the real
 * `gatsby` package is not installed (and without an npm alias).
 *
 * - Node.js: `module.registerHooks` (sync resolve hook, covers import and require)
 * - Bun: patches `Module._resolveFilename` (covers require, which all npm Gatsby
 *   plugins use). For ESM `import "gatsby/..."` under Bun, alias the package:
 *   `"gatsby": "npm:little-gatsby"`. React specifiers are virtual modules (registerBunPlugin).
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
          mapReactSpecifier(specifier) ??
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
      // little-gatsby's fixes of Redact (see redact-patches.ts) for the Redact Node loads
      load(url, context, nextLoad) {
        const result = nextLoad(url, context)
        if (!url.startsWith("file:") || !isRedactUrl(url)) return result
        const source = result.source
        if (source == null) return result
        const code =
          typeof source === "string" ? source : Buffer.from(source as any).toString("utf8")
        const patched = patchRedactFile(fileURLToPath(url), code)
        return patched === undefined ? result : { ...result, source: patched }
      },
    })
    // require.resolve("react") does not go through the resolve hook
    const M = Module as any
    const original = M._resolveFilename
    if (typeof original === "function")
      M._resolveFilename = function resolveFilename(request: string, ...rest: unknown[]) {
        return mapReactSpecifier(request) ?? original.call(this, request, ...rest)
      }
    return
  }
  if (isBun) registerBunPlugin()
  const M = Module as any
  const original = M._resolveFilename
  if (typeof original !== "function") return
  M._resolveFilename = function resolveFilename(request: string, ...rest: unknown[]) {
    const parent = rest[0] as { filename?: string } | undefined
    const mapped =
      mapGatsbySpecifier(request) ??
      mapReactSpecifier(request) ??
      mapInternalSpecifier(request, parent?.filename) ??
      mapWatcherSpecifier(request, parent?.filename)
    if (mapped) return mapped
    return original.call(this, request, ...rest)
  }
}

/**
 * Bun: `import "react"` of ESM files Bun loads itself (dependencies Vite leaves to the runtime in
 * develop, gatsby-node files) gets Redact through virtual modules – Bun's resolver has no hook for
 * bare specifiers, but `build.module()` takes precedence over them. Redact's files get
 * little-gatsby's patches (they are all ESM).
 */
function registerBunPlugin() {
  const Bun = (globalThis as any).Bun
  if (!Bun?.plugin) return
  let files: Map<string, string> | undefined
  try {
    files = redactFiles()
  } catch {}
  Bun.plugin({
    name: "little-gatsby:redact",
    setup(build: any) {
      // (after redactFiles: also covers a linked Redact checkout)
      build.onLoad({ filter: redactFileFilter() }, (args: { path: string }) => {
        const code = fs.readFileSync(args.path, "utf8")
        return { contents: patchRedactFile(args.path, code) ?? code, loader: "js" }
      })
      if (!files) return
      for (const specifier of Object.keys(REDACT_SPECIFIERS)) {
        const file = files.get(specifier)
        if (file)
          build.module(specifier, () => ({ exports: packageRequire(file), loader: "object" }))
      }
    },
  })
}

export const packageRequire = createRequire(import.meta.url)
export { packageRoot }
