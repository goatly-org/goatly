import fs from "node:fs"
import path from "node:path"
import {
  transformWithOxc,
  type DepOptimizationMetadata,
  type Plugin,
  type Rolldown,
  type ViteDevServer,
} from "vite"
import { store } from "../redux"
import { resolveApiFile } from "../loader/import-module"
import { getStaticExports, isCommonJsSource } from "../plugins/static-exports"
import { rankRoutes, pick } from "../../runtime/router/utils"
import { slash } from "../utils/paths"
import {
  type CjsExports,
  transformCjsImportsInEsm,
  transformCommonJsApiFile,
  transformGraphQLTags,
  transformHtmlBodyJsx,
  transformRequireInEsm,
} from "./transforms"
import { runtimeDir } from "./paths"
import { getRenderer } from "../renderer"
import { isSourceFile, nodeModulesPluginDirs } from "./source-files"
import { notFoundPagePaths, runtimeNotFoundPages } from "../not-found-pages"
import { getDataStore } from "../datastore"
import { warnIfPageQueryIsIgnored } from "../query/compile"
import type { DataStore } from "../datastore/types"
import type { ReactCompilerTransform } from "./react-compiler"

export const VIRTUAL = {
  asyncRequires: "virtual:goatly/async-requires",
  browserPlugins: "virtual:goatly/browser-plugins",
  ssrPlugins: "virtual:goatly/ssr-plugins",
  html: "virtual:goatly/html",
  matchPaths: "virtual:goatly/match-paths",
  notFoundPages: "virtual:goatly/not-found-pages",
  redirects: "virtual:goatly/redirects",
  runtimeConfig: "virtual:goatly/runtime-config",
  staticQueryPrefix: "virtual:goatly/static-query/",
  renderer: "virtual:goatly/renderer",
  rendererServer: "virtual:goatly/renderer-server",
  rendererClient: "virtual:goatly/renderer-client",
} as const

export interface GoatlyPluginContext {
  command: "build" | "develop"
  jsxRuntime?: "automatic" | "classic"
  jsxImportSource?: string
  buildHash: string
  devSSR: boolean
  /** returns the result of a static query by hash */
  getStaticQueryResult(hash: string): unknown
  /** React Compiler (the `reactCompiler` option or babel-plugin-react-compiler), when it is on */
  reactCompiler?: ReactCompilerTransform
  /** modules that are never compiled with React Compiler (pre-compiled runtimes) */
  precompiledDirs?: RegExp[]
}

function serializeOptions(options: unknown): string {
  return JSON.stringify(options ?? {}, (key, value) => {
    if (typeof value === "function") return undefined
    if (value instanceof RegExp) return value.toString()
    if (
      value &&
      typeof value === "object" &&
      "module" in value &&
      "resolve" in value &&
      "pluginOptions" in value
    ) {
      const { module: _m, gatsbyNodeModule: _g, ...rest } = value as any
      return rest
    }
    return value
  })
}

/**
 * The page components by chunk name, sorted by chunk name: the bundles' entries come in this order,
 * whatever order the components were added to the store in (e.g. while page queries run beside the
 * bundling) – the bundles must be deterministic.
 */
export function getPageComponents(): Map<string, string> {
  const entries: Array<[string, string]> = []
  for (const component of store.getState().components.values())
    entries.push([component.componentChunkName, component.componentPath])
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return new Map(entries)
}

/**
 * Ranked match paths, plus static pages that would otherwise be shadowed by a matchPath. (Not those
 * of sections' 404 pages: unknown URLs of a section get its 404 page anyway, with status 404.)
 */
export function computeMatchPaths(): Array<{ path: string; matchPath: string }> {
  const pages = [...store.getState().pages.values()]
  const notFound = notFoundPagePaths()
  const withMatch = pages.filter((p) => p.matchPath && !notFound.has(p.path))
  if (withMatch.length === 0) return []
  const routes = withMatch.map((p) => ({ path: p.matchPath!, page: p.path }))
  const shadowed = pages
    .filter((p) => !p.matchPath && pick(routes, p.path))
    .map((p) => ({ path: p.path.replace(/\/$/, "") || "/", page: p.path }))
  return rankRoutes([...shadowed, ...routes]).map((r) => ({ path: r.page, matchPath: r.path }))
}

function pluginEntries(kind: "browser" | "ssr") {
  return store
    .getState()
    .flattenedPlugins.map((p) => ({
      plugin: p,
      file: kind === "browser" ? p.gatsbyBrowserPath : p.gatsbySSRPath,
    }))
    .filter((e) => !!e.file)
}

/** (roughly) whether a .js file contains JSX */
const JSX_RE = /<\/?[A-Za-z]|<>/

/** whether `file` is a `.js` file whose code may contain JSX (see {@link compileJsxInJs}) */
export function mayHaveJsxInJs(file: string, code: string): boolean {
  return /\.(m|c)?js$/.test(file) && JSX_RE.test(code)
}

/**
 * Compiles the JSX of a `.js` file, as Gatsby does for the site's sources (Vite only parses JSX in
 * .jsx/.tsx). `dev`: the development JSX runtime; `refresh`: React Fast Refresh (browser code of
 * the dev server).
 */
export async function compileJsxInJs(
  code: string,
  file: string,
  options: Pick<GoatlyPluginContext, "jsxRuntime" | "jsxImportSource"> & {
    dev?: boolean
    refresh?: boolean
    sourcemap?: boolean
  },
): Promise<{ code: string; map?: any }> {
  const out = await transformWithOxc(code, file, {
    lang: "jsx",
    sourcemap: options.sourcemap,
    jsx: {
      runtime: options.jsxRuntime === "classic" ? "classic" : "automatic",
      importSource: options.jsxImportSource,
      development: options.dev,
      refresh: options.refresh ? {} : undefined,
    },
  } as any)
  return { code: out.code, map: out.map }
}

/**
 * For Vite's dependency scanner (`optimizeDeps.rolldownOptions.plugins`): compiles JSX in the `.js`
 * files that the goatly plugin compiles too (site sources, themes, npm plugins). Otherwise the
 * scan fails on them, Vite skips pre-bundling and reloads the page once it found the dependencies.
 */
export function scanJsxInJsPlugin(
  jsx: Pick<GoatlyPluginContext, "jsxRuntime" | "jsxImportSource">,
): Rolldown.Plugin {
  const pluginDirs = nodeModulesPluginDirs()
  return {
    name: "goatly:scan-jsx-in-js",
    transform: {
      filter: { id: /\.(m|c)?js$/ },
      async handler(code, id) {
        const file = slash(id)
        if (!isSourceFile(file, pluginDirs) || !JSX_RE.test(code)) return null
        try {
          return { code: (await compileJsxInJs(code, file, jsx)).code }
        } catch {
          return null // not JSX after all (e.g. `a <b` in plain JavaScript)
        }
      },
    },
  }
}

/**
 * `api` of the `goatly` Vite plugin: for other Vite plugins of the same server (e.g. a
 * devtools panel), which reach the running instance this way without resolving the package (sites
 * install it as `gatsby`).
 */
export interface GoatlyVitePluginApi {
  /** increases when a member is added */
  apiVersion: 1
  /** the datastore of this process (the configured one once bootstrap ran) */
  getDataStore(): DataStore
}

/** per resolved file: what the dev server converts it to, when it is a CommonJS module */
const cjsExportsCache = new Map<string, CjsExports | null>()

/** `exports.__esModule = true` / `Object.defineProperty(exports, "__esModule", …)` (Babel, tsc) */
const ES_MODULE_FLAG_RE =
  /\b(?:module\.)?exports\.__esModule\s*=|\bObject\.defineProperty\(\s*(?:module\.)?exports\s*,\s*["']__esModule["']/

/**
 * The CommonJS module that `spec` (imported by `importer`) resolves to, when the dev server serves
 * it converted to ESM: its static export names and whether it was compiled from ESM. `null` for ES
 * modules, pre-bundled dependencies (Vite's own interop applies to them), virtual modules and
 * specifiers that don't resolve.
 */
async function cjsExportsOf(
  plugin: Rolldown.PluginContext,
  spec: string,
  importer: string,
  isUserFile: (file: string) => boolean,
  onSourceFile?: (file: string) => void,
): Promise<CjsExports | null> {
  const resolved = await plugin.resolve(spec, importer, { skipSelf: true })
  if (!resolved || resolved.external || resolved.id.startsWith("\0")) return null
  const file = resolved.id.split("?")[0]!
  if (!/\.(c?js)$/.test(file) || file.includes("/.vite/") || file.includes("/.cache/vite/"))
    return null
  // dev SSR externalizes dependencies other than plugin packages (`ssr.noExternal`): Node loads
  // them, and the module runner applies the interop (develop/ssr-runner.ts; rewriting the import
  // too would unwrap `exports.default` twice, e.g. `import styled from "styled-components"`)
  if (
    (plugin as any).environment?.config?.consumer === "server" &&
    file.includes("/node_modules/") &&
    !isUserFile(file)
  )
    return null
  // (how the import is rewritten depends on what the file is now: see the plugin's `importersOf`)
  if (isUserFile(file)) onSourceFile?.(file)
  let exports = cjsExportsCache.get(file)
  if (exports === undefined) {
    let code: string | undefined
    try {
      code = fs.readFileSync(file, "utf8")
    } catch {}
    exports =
      code !== undefined && isCommonJsSource(code)
        ? {
            names: getStaticExports(file, code).filter(
              (n) => /^[A-Za-z_$][\w$]*$/.test(n) && n !== "default" && n !== "__esModule",
            ),
            esModule: ES_MODULE_FLAG_RE.test(code),
          }
        : null
    cjsExportsCache.set(file, exports)
  }
  return exports
}

/** JavaScript and TypeScript files: an ES or a CommonJS module, by what they contain */
const SCRIPT_FILE_RE = /\.[cm]?[jt]sx?$/
/** queries that make Vite serve any file as a module with a default export (a URL, a string) */
const ASSET_QUERY_RE = /[?&](?:url|raw|inline|no-inline)(?:&|$)/
/** per script file: whether it is an ES module (not a CommonJS module the dev server converts) */
const esModuleSourceCache = new Map<string, { mtimeMs: number; esModule: boolean }>()

/**
 * Whether a script file is an ES module by its extension or content: not a CommonJS module, which
 * the transform below converts. `false` when it can't be read right now (e.g. while it is being
 * replaced).
 */
function isEsModuleFile(file: string): boolean {
  if (/\.m[jt]s$/.test(file)) return true
  if (/\.c[jt]s$/.test(file)) return false
  try {
    const { mtimeMs } = fs.statSync(file)
    let cached = esModuleSourceCache.get(file)
    if (cached?.mtimeMs !== mtimeMs) {
      cached = { mtimeMs, esModule: !isCommonJsSource(fs.readFileSync(file, "utf8")) }
      if (esModuleSourceCache.size >= 10_000) esModuleSourceCache.clear()
      esModuleSourceCache.set(file, cached)
    }
    return cached.esModule
  } catch {
    return false
  }
}

/**
 * Whether what `spec` (required by `importer`) resolves to is an ES module (see
 * `ResolvesToEsModule`): `require()` then returns an object with its exports, as in a production
 * build. That is a file that is no script (an image or another asset, CSS, what a plugin compiles
 * to a module) or one with a query such as `?raw`, a module that a Vite plugin provides under an id
 * that starts with `\0` (a virtual module, by Rollup's convention), and an ES module among the
 * source files (the site's and its plugins'). For a dependency, `"dependency"` when it is an ES
 * module in the browser (see `dependencyIsEsModule`).
 * Not JSON and CommonJS modules, whose `require()` returns the value itself.
 *
 * `onSourceFile` gets the source files whose content decides, with the answer (it changes when
 * they are rewritten in the other form: see the plugin's `requirersOf`).
 */
async function resolvesToEsModule(
  plugin: Rolldown.PluginContext,
  spec: string,
  importer: string,
  isSource: (file: string) => boolean,
  onSourceFile?: (file: string, esModule: boolean) => void,
): Promise<boolean | "dependency"> {
  const resolved = await plugin.resolve(spec, importer, { skipSelf: true })
  if (!resolved || resolved.external) return false
  // (a plugin's virtual module: never one of the CommonJS modules that the transform below
  // converts, which skips these ids)
  if (resolved.id.startsWith("\0")) return true
  const file = resolved.id.split("?")[0]!
  if (ASSET_QUERY_RE.test(resolved.id)) return true
  if (file.endsWith(".json")) return false
  if (!SCRIPT_FILE_RE.test(file)) return true
  if (file.includes("/.vite/") || file.includes("/.cache/vite/") || !isSource(file))
    return dependencyIsEsModule(plugin, file) ? "dependency" : false
  const esModule = isEsModuleFile(file)
  // (an .mjs or .cjs file is what its extension says, whatever it is rewritten to)
  if (!/\.[mc][jt]s$/.test(file)) onSourceFile?.(file, esModule)
  return esModule
}

/**
 * Whether the dev server serves a dependency to the browser as an ES module: pre-bundled, unless
 * Vite's optimizer gives it its CommonJS interop (`needsInterop`), and served as it is (what the
 * files of plugin packages import, which Vite doesn't pre-bundle) by its content. In server
 * rendering Node loads dependencies, and the module runner's interop applies to them
 * (develop/ssr-runner.ts): there, `false`.
 */
function dependencyIsEsModule(plugin: Rolldown.PluginContext, file: string): boolean {
  const environment = (plugin as any).environment
  if (environment?.config?.consumer !== "client") return false
  const metadata: DepOptimizationMetadata | undefined = environment.depsOptimizer?.metadata
  const optimized = metadata?.depInfoList.find((dep) => dep.file === file)
  if (optimized) {
    if (optimized.needsInterop !== undefined) return !optimized.needsInterop
    // (discovered, and not bundled yet: by its entry, as the optimizer will decide it)
    return optimized.src !== undefined && isEsModuleFile(optimized.src)
  }
  if (file.includes("/.vite/") || file.includes("/.cache/vite/")) return false
  return isEsModuleFile(file)
}

/**
 * The ids the transforms get. Modules of the site's other page extensions (`resolvableExtensions`,
 * e.g. `.mdx`) get the same transforms as JavaScript (their `graphql` tags, for one), as webpack's
 * JavaScript loader runs after gatsby-plugin-mdx's loader in Gatsby: the plugin that adds the
 * extension compiles them to JavaScript first, in its `load` hook (e.g. @goatly/mdx).
 * (not the JavaScript ones, nor .json and .wasm, which are resolvable but not page files)
 */
function transformedIdRe() {
  const otherExtensions = (store.getState().program.extensions ?? [])
    .filter((ext) => /^\.[\w-]+$/.test(ext) && !/^\.((m|c)?[jt]sx?|json|wasm)$/.test(ext))
    .map((ext) => `|${ext.slice(1)}`)
    .join("")
  return new RegExp(`\\.(?:(m|c)?[jt]sx?${otherExtensions})(\\?.*)?$`)
}

export function goatlyVitePlugin(ctx: GoatlyPluginContext): Plugin {
  const program = () => store.getState().program
  const pluginDirs = nodeModulesPluginDirs()
  const isUserFile = (file: string) => isSourceFile(file, pluginDirs)
  const apiFilePattern = /\/gatsby-(browser|ssr)\.(js|jsx|cjs|mjs)$/
  const idFilter = transformedIdRe()

  let isServe = false
  // Vite's `define` (with the definitions of onCreateWebpackConfig), for `require(DEFINED)`
  let defines: Record<string, string> = {}
  /**
   * Per environment and source file that modules require, by the id of each of those modules:
   * whether the file was an ES module when the module's `require()` call was rewritten. The call's
   * helper depends on it (see `resolvesToEsModule`), and Vite keeps what it made of the modules
   * that import a changed one. So the requiring modules are transformed again
   * - when the watcher reports a change of the file (`hotUpdate`): at once, whatever the file's
   *   form is by then
   * - when the dev server reads the file and finds it in the other form (`transform`). That is
   *   for a change the watcher didn't report: of two saves within 50 ms it reports the first.
   *   The response in which that happens has the old calls; the next one is right.
   *
   * (The files that code requires: few.)
   */
  const requirersOf = new Map<string, Map<string, boolean>>()
  const requiredKey = (environment: string, file: string) => `${environment}\0${file}`
  /**
   * Like `requirersOf`, for `import`: by environment and source file (the site's and its local
   * plugins'), the modules whose imports of it were rewritten for what it was (a CommonJS module or
   * not, its static export names: see `transformCjsImportsInEsm`). Vite keeps the transform of a
   * module whose import changed, so they are transformed again whenever it changes (`hotUpdate`).
   */
  const importersOf = new Map<string, Set<string>>()
  /** the file change that `hotUpdate` has handled (Vite calls it once per environment) */
  let handledChange = ""
  return {
    name: "goatly",
    enforce: "pre",
    api: { apiVersion: 1, getDataStore } satisfies GoatlyVitePluginApi,
    configResolved(config) {
      isServe = config.command === "serve"
      defines = Object.fromEntries(
        Object.entries(config.define ?? {}).filter(([, v]) => typeof v === "string"),
      ) as Record<string, string>
    },
    // what a changed file exports (the site's CommonJS files are edited in develop)
    watchChange(id) {
      cjsExportsCache.delete(id)
      cjsExportsCache.delete(slash(id))
    },
    /**
     * A source file that code requires changed: it may have been rewritten from an ES module to a
     * CommonJS module or the other way round, and the `require()` calls were written for the form
     * it had. The modules that require it are transformed again (see `requirersOf`).
     *
     * Vite has made the changed file's module new by now, so until the requiring modules are too,
     * a request gets their old calls with the file's new content. Hence: before the hooks of other
     * plugins (which may wait), for every environment in the first call (Vite calls the hooks of
     * all plugins for the browser before those for server rendering), and without reading the file
     * (that takes time, and Vite's `read` waits for the content of a file that is still empty).
     * (A request that arrives before the watcher's event can still get such a mix, once.)
     */
    hotUpdate: {
      order: "pre",
      async handler({ type, file, timestamp, read, server }) {
        if (type === "delete") return
        const change = `${timestamp}\0${file}`
        if (handledChange === change) return
        handledChange = change
        const invalidateRequirers = () => {
          // (its time may be the same as before on a file system with coarse times)
          esModuleSourceCache.delete(file)
          cjsExportsCache.delete(file)
          let required = false
          for (const environment of Object.values(server.environments)) {
            const key = requiredKey(environment.name, file)
            const invalidate = (id: string) => {
              const module = environment.moduleGraph.getModuleById(id)
              if (module) environment.moduleGraph.invalidateModule(module)
            }
            const requirers = requirersOf.get(key)
            if (requirers) {
              required = true
              // (the next transform of each records it again. The entry stays: code requires the
              // file, also when it changes again before any of them is transformed)
              requirersOf.set(key, new Map())
              for (const id of requirers.keys()) invalidate(id)
            }
            const importers = importersOf.get(key)
            if (importers) {
              required = true
              importersOf.set(key, new Set())
              for (const id of importers) invalidate(id)
            }
          }
          return required
        }
        // (a file that no module requires: nothing to wait for below, and the hooks of other
        // plugins and the hot update wait for this hook)
        if (!invalidateRequirers()) return
        // Caught while it is being written (still empty): a request in the meantime has the calls
        // rewritten for an empty file, which is an ES module. Once more when it has its content.
        try {
          if (fs.statSync(file).size > 0) return
          await read()
        } catch {
          return
        }
        invalidateRequirers()
      },
    },
    resolveId(id) {
      // the renderer's runtime modules are real files (see node/renderer.ts)
      if (id === VIRTUAL.renderer) return slash(getRenderer().runtime.shared)
      if (id === VIRTUAL.rendererServer) return slash(getRenderer().runtime.server)
      if (id === VIRTUAL.rendererClient) return slash(getRenderer().runtime.client)
      if (id.startsWith("virtual:goatly/")) return `\0${id}`
      return null
    },
    load(id) {
      if (!id.startsWith("\0virtual:goatly/")) return null
      const name = id.slice(1)
      const state = store.getState()
      if (name === VIRTUAL.asyncRequires) {
        const entries = [...getPageComponents()].map(
          ([chunk, file]) => `  ${JSON.stringify(chunk)}: () => import(${JSON.stringify(file)}),`,
        )
        return `export const components = {\n${entries.join("\n")}\n}\n`
      }
      if (name === VIRTUAL.browserPlugins || name === VIRTUAL.ssrPlugins) {
        const entries = pluginEntries(name === VIRTUAL.browserPlugins ? "browser" : "ssr")
        const imports = entries.map(
          (e, i) => `import * as p${i} from ${JSON.stringify(slash(e.file!))};`,
        )
        const list = entries.map(
          (e, i) =>
            `  { name: ${JSON.stringify(e.plugin.name)}, plugin: p${i}, options: ${serializeOptions(e.plugin.pluginOptions)} },`,
        )
        return `${imports.join("\n")}\nexport default [\n${list.join("\n")}\n]\n`
      }
      if (name === VIRTUAL.html) {
        const custom = resolveApiFile(path.join(program().directory, "src"), "html")
        const file = custom ?? path.join(runtimeDir, "default-html.js")
        return `export { default } from ${JSON.stringify(slash(file))}\n`
      }
      if (name === VIRTUAL.matchPaths)
        return `export default ${JSON.stringify(computeMatchPaths())}\n`
      if (name === VIRTUAL.notFoundPages)
        return `export default ${JSON.stringify(runtimeNotFoundPages())}\n`
      if (name === VIRTUAL.redirects) {
        return `export default ${JSON.stringify(state.redirects.filter((r) => r.redirectInBrowser))}\n`
      }
      if (name === VIRTUAL.runtimeConfig) {
        return `export default ${JSON.stringify({ buildHash: ctx.buildHash, dev: ctx.command === "develop", devSSR: ctx.devSSR })}\n`
      }
      if (name.startsWith(VIRTUAL.staticQueryPrefix)) {
        const hash = name.slice(VIRTUAL.staticQueryPrefix.length)
        const data = ctx.getStaticQueryResult(hash)
        return `export default { hash: ${JSON.stringify(hash)}, data: ${JSON.stringify(data ?? null)} }\n`
      }
      return null
    },
    transform: {
      filter: { id: idFilter },
      async handler(code, id) {
        if (id.startsWith("\0")) return null
        const file = id.split("?")[0]!
        let result: { code: string; map?: any } | null = null
        const environment: string = (this as any).environment?.name ?? ""
        const requiresEsModule = (spec: string) =>
          resolvesToEsModule(this, spec, id, isUserFile, (required, esModule) => {
            const key = requiredKey(environment, required)
            let requirers = requirersOf.get(key)
            if (!requirers) requirersOf.set(key, (requirers = new Map()))
            requirers.set(id, esModule)
          })
        // This file as one that code requires, read by the dev server: the modules whose calls
        // were rewritten for its other form are transformed again (see `requirersOf`)
        // (not what `?raw` or `?url` make of it: `resolvesToEsModule` doesn't record those)
        const requirers =
          isServe && !ASSET_QUERY_RE.test(id)
            ? requirersOf.get(requiredKey(environment, file))
            : undefined
        if (requirers?.size) {
          const graph = (this as any).environment?.moduleGraph
          const esModule = !isCommonJsSource(code)
          for (const [requirerId, was] of requirers) {
            if (was === esModule) continue
            // (read again for the new call: the file's time may be the same as when the old one
            // was written, on a file system with coarse times)
            esModuleSourceCache.delete(file)
            requirers.delete(requirerId)
            const requirer = graph?.getModuleById(requirerId)
            if (requirer) graph.invalidateModule(requirer)
          }
        }
        // CommonJS modules served unbundled (the site's own files, e.g. gatsby-browser/gatsby-ssr or a
        // helper they require, npm plugins' files, and CommonJS dependencies imported by path) are
        // converted to ESM. (production builds: Rolldown handles CommonJS natively)
        if (
          isServe &&
          !file.includes("/.vite/") &&
          !file.includes("/.cache/vite/") &&
          isCommonJsSource(code)
        ) {
          const converted = await transformCommonJsApiFile(code, file, defines, requiresEsModule)
          if (converted != null) {
            code = converted
            result = { code }
          }
        } else if (isServe && !file.includes("/.vite/") && !file.includes("/.cache/vite/")) {
          // ES modules served unbundled that import a CommonJS module the dev server converts (see
          // above): the packages of plugins and what they import, and the site's own modules, as
          // plugin packages are not pre-bundled (`import { Link } from
          // "gatsby-plugin-react-i18next"`, whose main is `module.exports = require("./dist")`, would
          // import a converted module without static export names)
          // (not for imports that Vite serves pre-bundled, e.g. the CommonJS dependencies of the
          // plugins' browser entries or the site's: they resolve into its deps cache, and its
          // interop applies)
          const imports = await transformCjsImportsInEsm(code, id, (spec) =>
            cjsExportsOf(this, spec, id, isUserFile, (imported) => {
              const key = requiredKey(environment, imported)
              let importers = importersOf.get(key)
              if (!importers) importersOf.set(key, (importers = new Set()))
              importers.add(id)
            }),
          )
          if (imports) {
            code = imports.code
            result = imports
          }
          // ES modules of the site that also call `require()` (webpack accepted that); not
          // dependencies, whose `require()` calls are often optional and guarded
          if (isUserFile(file) || apiFilePattern.test(file)) {
            const r = await transformRequireInEsm(code, id, defines, requiresEsModule)
            if (r) {
              code = r.code
              result = r
            }
          }
        }
        return result
      },
    },
  }
}

/**
 * The per-file transforms that run after the goatly plugin's, in this order: `graphql` tags,
 * `<html>`/`<body>` JSX, React Compiler, and the JSX of the site's `.js` files. Each is a plugin of
 * its own, so that Vite chains their source maps (in one hook, the map of the last step was the
 * module's map, off by the lines that the steps before it added).
 */
export function goatlyTransformPlugins(ctx: GoatlyPluginContext): Plugin[] {
  const headTagsModule = slash(path.join(runtimeDir, "head-tags.js"))
  const pluginDirs = nodeModulesPluginDirs()
  const isUserFile = (file: string) => isSourceFile(file, pluginDirs)
  const ids = transformedIdRe()
  const filter = (code?: string | RegExp) => ({
    id: { include: ids, exclude: /^\0/ },
    ...(code ? { code } : {}),
  })
  const plugins: Plugin[] = [
    {
      name: "goatly:graphql-tags",
      enforce: "pre",
      transform: {
        filter: filter("graphql"),
        handler(code, id) {
          const r = transformGraphQLTags(code, id, { virtualPrefix: VIRTUAL.staticQueryPrefix })
          if (!r) return null
          // (only modules something imports get here: not the templates no page uses)
          const file = id.split("?")[0]!
          if (r.exportsPageQuery && isUserFile(file)) warnIfPageQueryIsIgnored(file)
          return { code: r.code, map: r.map }
        },
      },
    },
    {
      name: "goatly:html-body-jsx",
      enforce: "pre",
      transform: {
        filter: filter(/<(?:html|body)/),
        handler(code, id) {
          const file = id.split("?")[0]!
          if (!isUserFile(file) || /\/src\/html\.[jt]sx?$/.test(file)) return null
          return transformHtmlBodyJsx(code, id, headTagsModule)
        },
      },
    },
  ]
  // React Compiler sees the JSX (compiled below for .js files, by Vite's oxc otherwise)
  const reactCompiler = ctx.reactCompiler
  if (reactCompiler)
    plugins.push({
      name: "goatly:react-compiler",
      enforce: "pre",
      transform: {
        filter: filter(),
        handler(code, id) {
          const file = id.split("?")[0]!
          if (
            !isUserFile(file) ||
            file.includes("/.vite/") ||
            file.includes("/.cache/vite/") ||
            ctx.precompiledDirs?.some((re) => re.test(file))
          )
            return null
          const environment = (this as any).environment
          const config = environment?.config
          const isServer = config?.consumer === "server"
          // (as Vite's own transforms decide; only results without a source map are shared, see
          // createReactCompilerTransform)
          const sourcemap = environment?.mode === "dev" || config?.build?.sourcemap !== false
          try {
            return reactCompiler(code, file, isServer, sourcemap)
          } catch (e) {
            this.error(e as Error)
          }
        },
      },
    })
  let isServe = false
  plugins.push({
    name: "goatly:jsx-in-js",
    enforce: "pre",
    configResolved(config) {
      isServe = config.command === "serve"
    },
    transform: {
      filter: { id: /\.(m|c)?js(\?.*)?$/ },
      // Gatsby sites commonly use JSX in .js files – compile it here (Vite only parses JSX in .jsx/.tsx)
      async handler(code, id) {
        if (id.startsWith("\0")) return null
        const file = id.split("?")[0]!
        if (!isUserFile(file) || !JSX_RE.test(code)) return null
        const isClient = (this as any).environment?.config?.consumer !== "server"
        return compileJsxInJs(code, file, {
          jsxRuntime: ctx.jsxRuntime,
          jsxImportSource: ctx.jsxImportSource,
          dev: isServe,
          refresh: isServe && isClient,
          sourcemap: true,
        })
      },
    },
  })
  return plugins
}

/** Re-sends a static query module to the browser after its data changed (develop). */
export async function invalidateVirtualModule(server: ViteDevServer, name: string) {
  for (const env of Object.values(server.environments)) {
    const mod = env.moduleGraph.getModuleById(`\0${name}`)
    if (mod) {
      env.moduleGraph.invalidateModule(mod)
      if (env.name === "client") await env.reloadModule(mod)
    }
  }
}
