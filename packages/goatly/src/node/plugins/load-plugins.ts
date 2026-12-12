import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { setPackageReplacements, type PackageReplacement } from "../compat/module-hooks"
import { importModule, normalizeModuleExports, resolveApiFile } from "../loader/import-module"
import { reporter } from "../reporter"
import type { FlattenedPlugin, PluginRef } from "../types"
import { BROWSER_APIS, NODE_APIS, SSR_APIS } from "./api-list"
import Joi from "joi"
import {
  createPluginId,
  findInstalledPackageDir,
  runsAs,
  resolvePlugin,
  resolvePluginModulePath,
  type ResolvedPluginInfo,
} from "./resolve-plugin"
import { getStaticExports } from "./static-exports"
import { slash } from "../utils/paths"
import { loadConfigFile } from "../config"

export interface InternalPluginDefinition {
  name: string
  /** directory used as `plugin.resolve` */
  resolve: string
  module: Record<string, any>
  options?: Record<string, unknown>
  browserPath?: string
  ssrPath?: string
}

interface ResolvedPluginRef {
  resolve: string
  options: Record<string, any>
  info: ResolvedPluginInfo
  /** a Gatsby theme: the plugin has its own gatsby-config */
  isTheme?: boolean
}

/** What goatly takes from the gatsby-config of a theme */
const THEME_CONFIG_KEYS = new Set(["plugins", "siteMetadata"])

/** Gatsby plugins whose functionality is built into goatly. */
const BUILT_IN_REPLACEMENTS = new Set(["gatsby-plugin-page-creator"])

/** npm Gatsby plugins that cannot work with goatly, and what to do instead. */
const UNSUPPORTED_PLUGINS = new Map<string, string>([
  [
    "gatsby-plugin-offline",
    `"gatsby-plugin-offline" is not supported by goatly: it generates its service worker from webpack's build output (public/webpack.stats.json), which goatly doesn't produce.

To migrate, remove it from your plugins:
  - If the site was deployed with it, add "gatsby-plugin-remove-serviceworker" for a while. It replaces public/sw.js with a service worker that removes itself, so visitors' browsers stop serving the old cached site.
  - To keep offline support, generate public/sw.js yourself after the build (e.g. with workbox-build in onPostBuild of your gatsby-node) and export \`registerServiceWorker = () => true\` from gatsby-browser.`,
  ],
])

/**
 * npm Gatsby plugins that have a drop-in replacement for goatly in a separate package, and why the
 * original doesn't work. When the replacement is installed, it takes the plugin's place wherever
 * the plugin is listed (with the same options), also in the gatsby-config of a theme, which the
 * site cannot edit. Otherwise the original is loaded as it is, with a warning that names the
 * package to install.
 */
const COMPAT_PACKAGES = new Map<string, { name: string; reason: string }>([
  [
    "gatsby-plugin-mdx",
    {
      name: "@goatly/compat-mdx",
      reason:
        "it compiles .mdx files and the `?__contentFilePath=` page templates with webpack loaders, which goatly doesn't run",
    },
  ],
])

/** the plugins whose missing replacement was reported (once per process, not per theme) */
const reportedMissingCompat = new Set<string>()

/**
 * The plugin reference with its compat package (`COMPAT_PACKAGES`) in place of the plugin, when the
 * site, or the theme that lists the plugin, has it installed (in a node_modules folder).
 */
function withCompatPackage<T extends { resolve: string; parentDir?: string }>(
  ref: T,
  rootDir: string,
): T {
  const compat = COMPAT_PACKAGES.get(ref.resolve)
  // (a local plugin of that name, in plugins/, is the site's own, maybe adapted, copy)
  if (!compat || fs.existsSync(path.join(ref.parentDir ?? rootDir, "plugins", ref.resolve)))
    return ref
  // (a theme's own dependencies first, as its plugins are resolved from it; then the site's)
  const fromParent = ref.parentDir ? findInstalledPackageDir(compat.name, ref.parentDir) : undefined
  if (fromParent || findInstalledPackageDir(compat.name, rootDir)) {
    reporter.verbose(`Loading "${compat.name}" in place of "${ref.resolve}"`)
    return { ...ref, resolve: compat.name, parentDir: fromParent ? ref.parentDir : undefined }
  }
  if (!reportedMissingCompat.has(ref.resolve)) {
    reportedMissingCompat.add(ref.resolve)
    reporter.warn(
      `"${ref.resolve}" needs "${compat.name}" with goatly: ${compat.reason}. Install "${compat.name}" next to it and goatly loads it in its place, with the same options.`,
    )
  }
  return ref
}

function normalizeRef(ref: PluginRef): {
  resolve: string
  options: Record<string, any>
  parentDir?: string
} {
  if (typeof ref === "string") return { resolve: ref, options: {} }
  if (!ref || typeof ref !== "object" || typeof ref.resolve !== "string") {
    throw new Error(`Invalid plugin configuration: ${JSON.stringify(ref)}`)
  }
  if ((ref as any).option && !ref.options) {
    throw new Error(
      `Plugin "${ref.resolve}" has an "option" key in the configuration. Did you mean "options"?`,
    )
  }
  return { resolve: ref.resolve, options: { ...ref.options }, parentDir: ref.parentDir }
}

/**
 * The error for a shadowed theme, with the steps to turn it into a local plugin of the site. A theme
 * outside node_modules (in plugins/, or a linked workspace package) is converted where it is.
 */
function shadowingNotSupported(
  info: ResolvedPluginInfo,
  rootDir: string,
  shadowDir: string,
): string {
  const { name } = info
  const installed = info.resolve.includes("/node_modules/")
  const dir = installed ? `plugins/${name}` : slash(path.relative(rootDir, info.resolve))
  const steps = [
    ...(installed
      ? [
          `Copy the theme's package to ${dir}/ (local plugins are found before node_modules) and keep "${name}" in your plugins. Add the theme's dependencies to your package.json and remove the theme itself.`,
        ]
      : []),
    `Move the "plugins" and "siteMetadata" of its gatsby-config into your gatsby-config, then delete its gatsby-config. If it exports a function of the theme's options, move what it returns for your options. Paths in it that point into the theme (such as \`\${__dirname}/src/...\`) must point into ${dir}/ now, and a page creator for the theme's src/pages is replaced by the next step.`,
    `If the theme has a src/pages directory, add { resolve: "gatsby-plugin-page-creator", options: { path: path.resolve("${dir}/src/pages") } } to your plugins.`,
    ...(installed
      ? [
          `Point the imports of "${name}" and "${name}/..." in your site to the copy, e.g. with vite: { resolve: { alias: { "${name}": path.resolve("${dir}") } } } in your gatsby-config.`,
        ]
      : []),
    `Apply the files you shadowed in ${shadowDir}/ to ${installed ? "the copy" : `${dir}/`}, then delete ${shadowDir}/.`,
  ]
  return `"${name}" is a Gatsby theme, and ${shadowDir}/ shadows its files: goatly doesn't support component shadowing.

To migrate, make the theme a plain local plugin of your site:
${steps.map((step, i) => `  ${i + 1}. ${step}`).join("\n")}`
}

/**
 * Resolves the plugins listed in gatsby-config. A Gatsby theme (a plugin with its own
 * gatsby-config) adds the plugins of its config, placed before it and resolved from the theme,
 * and its siteMetadata, where the site's values win. Component shadowing is not supported
 * (see `checkShadowing`).
 */
async function resolvePluginRefs(
  plugins: PluginRef[],
  rootDir: string,
  siteMetadata: Record<string, unknown>,
  expanded = new Set<string>(),
): Promise<ResolvedPluginRef[]> {
  const out: ResolvedPluginRef[] = []
  for (const raw of plugins) {
    const ref = withCompatPackage(normalizeRef(raw), rootDir)
    const unsupported = UNSUPPORTED_PLUGINS.get(ref.resolve)
    if (unsupported) reporter.panic(unsupported)
    if (BUILT_IN_REPLACEMENTS.has(ref.resolve)) {
      out.push({ ...ref, info: builtInInfo(ref.resolve) })
      continue
    }
    let info: ResolvedPluginInfo
    try {
      info = resolvePlugin(ref.resolve, ref.parentDir ?? rootDir)
    } catch (e) {
      reporter.panic({ id: "11321", context: { sourceMessage: (e as Error).message } })
    }
    const isTheme = !!resolveApiFile(info.resolve, "gatsby-config")
    if (isTheme && !expanded.has(info.resolve)) {
      expanded.add(info.resolve)
      out.push(...(await expandTheme(info, ref.options, rootDir, siteMetadata, expanded)))
    }
    out.push({ resolve: ref.resolve, options: ref.options, info, isTheme })
  }
  // de-duplicate: Gatsby keeps the last occurrence of identical (resolve + options) plugins
  const dedup = new Map<string, ResolvedPluginRef>()
  for (const p of out) {
    const key = `${p.info.resolve}::${JSON.stringify(p.options)}`
    dedup.delete(key)
    dedup.set(key, p)
  }
  return [...dedup.values()]
}

/**
 * The packages that the plugins replace: a plugin's package.json may list them in
 * `goatly.replaces`, each with the modules of the plugin (subpaths of its `exports`) that plugins
 * requiring the replaced package or a module of it get instead, e.g.
 * `{ "gatsby-plugin-sharp": { ".": "./sharp", "./plugin-options": "./sharp/plugin-options" } }`.
 * Only while the replacing plugin is in gatsby-config (see `mapReplacedSpecifier`).
 */
export function packageReplacements(pluginDirs: string[]): Map<string, PackageReplacement> {
  const out = new Map<string, PackageReplacement>()
  for (const dir of new Set(pluginDirs)) {
    let pkg: { name?: string; goatly?: { replaces?: Record<string, Record<string, string>> } }
    try {
      pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))
    } catch {
      continue
    }
    const replaces = pkg.goatly?.replaces
    if (!pkg.name || !replaces || typeof replaces !== "object") continue
    const require = createRequire(path.join(dir, "package.json"))
    for (const [name, subpaths] of Object.entries(replaces)) {
      const other = out.get(name)
      if (other && other.root !== fs.realpathSync(dir))
        reporter.panic(`${other.by} and ${pkg.name} both replace ${name}: keep only one of them.`)
      const modules: Record<string, string> = {}
      for (const [subpath, target] of Object.entries(subpaths ?? {})) {
        const specifier = target === "." ? pkg.name : `${pkg.name}/${target.replace(/^\.\//, "")}`
        try {
          modules[subpath] = require.resolve(specifier)
        } catch (e) {
          reporter.panic(
            `${pkg.name} replaces ${name}'s "${subpath}" with "${target}", which can't be resolved: ${(e as Error).message}`,
          )
        }
      }
      // (the real path: Node gives modules theirs, as parents)
      out.set(name, { by: pkg.name, root: fs.realpathSync(dir), modules })
    }
  }
  return out
}

/**
 * The packages a plugin replaces, as plugins without APIs after it: plugins that check that one
 * of them is in gatsby-config (gatsby-source-contentful: `flattenedPlugins.find(p => p.name ===
 * "gatsby-plugin-image")`) find it. Not when the site lists the replaced plugin itself (the
 * replacing plugin may stop the build for that).
 */
function pushReplacedPlugins(
  plugin: FlattenedPlugin,
  replacements: Map<string, PackageReplacement>,
  configuredNames: Set<string>,
  flattened: FlattenedPlugin[],
) {
  if (replacements.size === 0) return
  let root: string
  try {
    root = fs.realpathSync(plugin.resolve)
  } catch {
    return
  }
  for (const [name, replacement] of replacements) {
    if (replacement.root !== root || configuredNames.has(name)) continue
    if (flattened.some((p) => p.name === name)) continue
    flattened.push({
      id: createPluginId(name),
      name,
      version: plugin.version,
      resolve: plugin.resolve,
      pluginOptions: { plugins: [] },
      nodeAPIs: [],
      browserAPIs: [],
      ssrAPIs: [],
      pluginFilepath: plugin.resolve,
    })
  }
}

async function expandTheme(
  info: ResolvedPluginInfo,
  options: Record<string, any>,
  rootDir: string,
  siteMetadata: Record<string, unknown>,
  expanded: Set<string>,
): Promise<ResolvedPluginRef[]> {
  let { config } = await loadConfigFile(info.resolve)
  if (typeof config === "function") config = await config(options)
  config ??= {}
  const ignored = Object.keys(config).filter((key) => !THEME_CONFIG_KEYS.has(key))
  if (ignored.length) {
    reporter.warn(
      `The gatsby-config of the theme "${info.name}" sets ${ignored.map((k) => `"${k}"`).join(", ")}, which goatly ignores: it only takes "plugins" and "siteMetadata" from themes. Set the others in your gatsby-config if your site needs them.`,
    )
  }
  for (const [key, value] of Object.entries(config.siteMetadata ?? {}))
    if (!(key in siteMetadata)) siteMetadata[key] = value
  const children = (Array.isArray(config.plugins) ? config.plugins : []).map((p: PluginRef) =>
    typeof p === "string"
      ? { resolve: p, parentDir: info.resolve }
      : { parentDir: info.resolve, ...p },
  )
  return resolvePluginRefs(children, rootDir, siteMetadata, expanded)
}

/**
 * Gatsby's component shadowing (files in `src/<theme name>/` of the site or of another theme replace
 * the theme's files) is not supported. Rather than building the theme's own files instead, the
 * build stops with the steps to make the theme a local plugin.
 */
function checkShadowing(refs: ResolvedPluginRef[], rootDir: string) {
  const themes = refs.filter((r) => r.isTheme)
  for (const theme of themes) {
    for (const dir of [rootDir, ...themes.map((t) => t.info.resolve)]) {
      if (dir === theme.info.resolve) continue
      const shadowDir = path.join(dir, "src", theme.info.name)
      if (fs.existsSync(shadowDir) && fs.statSync(shadowDir).isDirectory())
        reporter.panic(
          shadowingNotSupported(theme.info, rootDir, slash(path.relative(rootDir, shadowDir))),
        )
    }
  }
}

/**
 * A package can run under a Gatsby plugin's name (`runsAs`): listed together, the two would share
 * their node ids, node types and cache, and overwrite each other's nodes. The build stops instead,
 * with what to remove.
 */
function checkRunsAs(refs: ResolvedPluginRef[]) {
  /** plugin name → its packages (by package name: two copies of one package are one plugin) */
  const byName = new Map<string, Map<string, ResolvedPluginInfo>>()
  for (const { info } of refs) {
    const packages = byName.get(info.name) ?? new Map<string, ResolvedPluginInfo>()
    byName.set(info.name, packages)
    packages.set(info.packageName, info)
  }
  for (const [name, packages] of byName) {
    if (packages.size < 2) continue
    const standIns = [...packages.keys()].filter(
      (pkg) => runsAs(packages.get(pkg)!.packageJson) === name,
    )
    if (!standIns.length) continue
    const quoted = standIns.map((pkg) => `"${pkg}"`).join(" and ")
    const shared = `they would have the same node ids, node types and cache, and overwrite each other's nodes`
    reporter.panic(
      packages.size > standIns.length
        ? `${quoted} ${standIns.length > 1 ? "each run" : "runs"} as "${name}", which is in your plugins too: ${shared}. Remove "${name}" from your plugins (in gatsby-config, or in the theme that adds it).`
        : `${quoted} each run as "${name}": in your plugins together, ${shared}. Keep one of them.`,
    )
  }
}

function builtInInfo(name: string): ResolvedPluginInfo {
  return {
    name,
    packageName: name,
    resolve: name,
    version: "built-in",
    id: createPluginId(name),
    packageJson: {},
  }
}

async function loadGatsbyNode(file: string | undefined): Promise<Record<string, any>> {
  if (!file) return {}
  try {
    return normalizeModuleExports(await importModule(file))
  } catch (e) {
    reporter.panic({ id: "11333", context: { sourceMessage: `Error loading "${file}"` }, error: e })
  }
}

/**
 * The Joi instance passed to a plugin's `pluginOptionsSchema({ Joi })`: Joi plus `subPlugins()`
 * (`Joi.subPlugins({ entry })`), which records where the plugin's sub-plugins are. As in Gatsby,
 * whose `gatsby-plugin-utils` Joi has no `subPlugins()` at runtime, it is only defined here.
 */
function makeSubPluginJoi(subPluginPaths: Set<string>) {
  return Joi.extend((joi: any) => ({
    type: "subPlugins",
    base: joi
      .array()
      .items(
        joi.alternatives(
          joi.string(),
          joi
            .object({ resolve: joi.string(), options: joi.object({}).unknown(true) })
            .unknown(true),
        ),
      )
      .custom((arrayValue: any[], helpers: any) => {
        const entry = helpers.schema.$_getFlag("entry")
        const normalizedPath = helpers.state.path
          .map((key: string | number, index: number) =>
            typeof key === "number" &&
            Array.isArray(helpers.state.ancestors[helpers.state.path.length - index - 1])
              ? "[]"
              : key,
          )
          .join(".")
        subPluginPaths.add(normalizedPath)
        return arrayValue.map((v) => {
          const value = typeof v === "string" ? { resolve: v, options: {} } : { options: {}, ...v }
          if (entry) value.__entry = entry
          return value
        })
      }, "subplugin normalization")
      .default([]),
    args(schema: any, args: any) {
      if (args?.entry && schema?.$_setFlag)
        return schema.$_setFlag("entry", args.entry, { clone: true })
      return schema
    },
  }))
}

async function validateOptions(
  name: string,
  gatsbyNode: Record<string, any>,
  options: Record<string, any>,
): Promise<{ options: Record<string, any>; subPluginPaths: string[] }> {
  const subPluginPaths = new Set<string>()
  if (typeof gatsbyNode.pluginOptionsSchema !== "function") {
    if (Array.isArray(options.plugins) && options.plugins.length) subPluginPaths.add("plugins")
    return { options, subPluginPaths: [...subPluginPaths] }
  }
  const J = makeSubPluginJoi(subPluginPaths)
  let schema = gatsbyNode.pluginOptionsSchema({ Joi: J })
  // A plugin may build its schema with its own copy of Joi (e.g. `import { Joi } from
  // "gatsby-plugin-utils"`, Joi 17) instead of the one it is passed. Joi throws "Cannot mix
  // different versions of joi schemas" for those unless `legacy` is set, and the keys we add below
  // must come from the Joi that built the schema for the same reason.
  const SchemaJoi = J.isSchema(schema, { legacy: true }) ? schema.$_root : undefined
  if (!SchemaJoi?.isSchema || schema.type !== "object") {
    reporter.warn(
      `Plugin "${name}" has an invalid options schema so we cannot verify your configuration for it.`,
    )
    return { options, subPluginPaths: [] }
  }
  // As in Gatsby, a plugin whose schema doesn't declare `plugins` takes no sub-plugins
  if (!schema.describe().keys?.plugins)
    schema = schema.append({ plugins: SchemaJoi.array().length(0) })
  try {
    const { value, warning } = await schema
      .pattern(/.*/, SchemaJoi.any().warning("any.unknown"))
      .validateAsync(options, { abortEarly: false, externals: true, warnings: true })
    if (warning?.details?.length) {
      reporter.warn(
        `Warning: there are unknown plugin options for "${name}": ${warning.details.map((d: any) => d.path.join(".")).join(", ")}`,
      )
    }
    if (!subPluginPaths.has("plugins") && Array.isArray(value.plugins) && value.plugins.length)
      subPluginPaths.add("plugins")
    return { options: value, subPluginPaths: [...subPluginPaths] }
  } catch (error: any) {
    if (error?.isJoi || error?.name === "ValidationError") {
      reporter.panic({
        id: "11331",
        context: {
          sourceMessage: `Invalid plugin options for "${name}":\n${(error.details ?? [])
            .map((d: any) => `  - ${d.message}`)
            .join("\n")}`,
        },
      })
    }
    throw error
  }
}

function getAtPath(obj: any, segments: string[]): { roots: any[]; set: (value: any[]) => void } {
  // supports "plugins", "a.b", "items.[]" (array of objects at the end)
  let parent: any = obj
  const keys = segments.filter((s) => s !== "[]")
  for (let i = 0; i < keys.length - 1; i++) parent = parent?.[keys[i]!]
  const last = keys[keys.length - 1]!
  const roots = ([] as any[]).concat(parent?.[last] ?? []).flat()
  return {
    roots,
    set: (value) => {
      if (parent) parent[last] = value
    },
  }
}

async function processSubPlugins(
  options: Record<string, any>,
  subPluginPaths: string[],
  rootDir: string,
  flattened: FlattenedPlugin[],
) {
  for (const subPath of subPluginPaths) {
    const { roots, set } = getAtPath(options, subPath.split("."))
    const processed: any[] = []
    for (const root of roots) {
      const ref = typeof root === "string" ? { resolve: root, options: {} } : root
      if (ref && typeof ref === "object" && ref.pluginOptions && ref.name) {
        processed.push(ref)
        continue
      }
      const plugin = await loadPlugin(
        { resolve: ref.resolve, options: ref.options ?? {} },
        rootDir,
        flattened,
        { isSubPlugin: true, entry: ref.__entry },
      )
      processed.push(plugin)
    }
    set(processed)
  }
}

async function loadPlugin(
  ref: {
    resolve: string
    options: Record<string, any>
    info?: ResolvedPluginInfo
    isTheme?: boolean
  },
  rootDir: string,
  flattened: FlattenedPlugin[],
  extra: { isSubPlugin?: boolean; entry?: string } = {},
): Promise<FlattenedPlugin> {
  const info = ref.info ?? resolvePlugin(ref.resolve, rootDir)
  const gatsbyNodePath = resolveApiFile(info.resolve, "gatsby-node")
  const gatsbyNode = await loadGatsbyNode(gatsbyNodePath)
  const { options, subPluginPaths } = await validateOptions(info.name, gatsbyNode, {
    plugins: [],
    ...ref.options,
  })
  if (subPluginPaths.length) await processSubPlugins(options, subPluginPaths, rootDir, flattened)

  const gatsbyBrowserPath = resolveApiFile(info.resolve, "gatsby-browser")
  const gatsbySSRPath = resolveApiFile(info.resolve, "gatsby-ssr")
  const gatsbyWorkerPath = resolveApiFile(info.resolve, "gatsby-worker")
  const exportedNodeApis = Object.keys(gatsbyNode)
  const nodeAPIs = exportedNodeApis.filter(
    (k) => NODE_APIS.includes(k) && typeof gatsbyNode[k] === "function",
  )
  const unknown = exportedNodeApis.filter(
    (k) => !NODE_APIS.includes(k) && k !== "default" && k !== "__esModule",
  )
  if (unknown.length && !extra.isSubPlugin) {
    reporter.warn(
      `Plugin "${info.name}" exports unknown Node APIs from gatsby-node: ${unknown.join(", ")}`,
    )
  }
  const plugin: FlattenedPlugin = {
    id: createPluginId(info.name, ref),
    name: info.name,
    packageName: info.packageName,
    version: info.version,
    resolve: info.resolve,
    pluginOptions: options as FlattenedPlugin["pluginOptions"],
    nodeAPIs,
    browserAPIs: gatsbyBrowserPath
      ? getStaticExports(gatsbyBrowserPath).filter((k) => BROWSER_APIS.includes(k))
      : [],
    ssrAPIs: gatsbySSRPath
      ? getStaticExports(gatsbySSRPath).filter((k) => SSR_APIS.includes(k))
      : [],
    pluginFilepath: info.resolve,
    gatsbyNodePath,
    gatsbyBrowserPath,
    gatsbySSRPath,
    gatsbyWorkerPath,
    subPluginPaths: subPluginPaths.length ? subPluginPaths : undefined,
    module: gatsbyNode,
    isSubPlugin: extra.isSubPlugin,
    isTheme: ref.isTheme,
  }
  if (extra.isSubPlugin) {
    const modulePath = resolvePluginModulePath(info, extra.entry)
    if (modulePath) {
      ;(plugin as any).modulePath = modulePath
      try {
        const mod = await importModule(modulePath)
        ;(plugin as any).module = mod?.default ?? mod
      } catch (e) {
        reporter.panic({
          context: { sourceMessage: `Error loading sub-plugin "${info.name}"` },
          error: e,
        })
      }
    }
    // the gatsby-node of a sub-plugin is still available for its node APIs
    ;(plugin as any).gatsbyNodeModule = gatsbyNode
    flattened.push({ ...plugin, module: gatsbyNode })
  }
  return plugin
}

let uncomparableOptions = 0
/** compares plugin options (functions and regexes by their source; circular ones never match) */
function safeOptionsKey(options: Record<string, unknown>): string {
  try {
    return JSON.stringify(options, (_k, v) =>
      typeof v === "function" || v instanceof RegExp ? String(v) : v,
    )
  } catch {
    return `\0${uncomparableOptions++}`
  }
}

export interface LoadPluginsOptions {
  rootDir: string
  plugins: PluginRef[]
  /** the site's siteMetadata: themes add theirs to it */
  siteMetadata: Record<string, unknown>
  /** Plugins that run before user plugins */
  internalPluginsBefore: InternalPluginDefinition[]
  /** Creates the page creator plugin for a pages directory */
  createPageCreator: (options: Record<string, unknown>) => InternalPluginDefinition
}

/**
 * Resolves, validates and flattens the plugin list into execution order:
 * internal plugins → user plugins (themes expanded, sub-plugins first) → page creators of
 * the themes' and the site's src/pages → site.
 */
export async function loadPlugins(opts: LoadPluginsOptions): Promise<FlattenedPlugin[]> {
  const { rootDir } = opts
  const flattened: FlattenedPlugin[] = []
  const pushInternal = async (def: InternalPluginDefinition) => {
    const { options } = await validateOptions(def.name, def.module, { plugins: [], ...def.options })
    flattened.push({
      id: createPluginId(def.name, def),
      name: def.name,
      version: "1.0.0",
      resolve: def.resolve,
      pluginOptions: options as FlattenedPlugin["pluginOptions"],
      nodeAPIs: Object.keys(def.module).filter((k) => NODE_APIS.includes(k)),
      browserAPIs: def.browserPath
        ? getStaticExports(def.browserPath).filter((k) => BROWSER_APIS.includes(k))
        : [],
      ssrAPIs: def.ssrPath ? getStaticExports(def.ssrPath).filter((k) => SSR_APIS.includes(k)) : [],
      pluginFilepath: def.resolve,
      gatsbyBrowserPath: def.browserPath,
      gatsbySSRPath: def.ssrPath,
      module: def.module,
    })
  }

  for (const def of opts.internalPluginsBefore) await pushInternal(def)

  const refs = await resolvePluginRefs(opts.plugins, rootDir, opts.siteMetadata)
  checkShadowing(refs, rootDir)
  checkRunsAs(refs)
  // (before any plugin's gatsby-node is loaded: it may require a replaced package)
  const replacements = packageReplacements(refs.map((ref) => ref.info.resolve))
  setPackageReplacements(replacements)
  const configuredNames = new Set(refs.map((ref) => ref.info.name))
  const isPageCreator = (ref: ResolvedPluginRef) =>
    ref.info.name === "gatsby-plugin-page-creator" && ref.info.version === "built-in"

  // Page creators of the same pages directory with the same options run once. The pages
  // directories of themes and of the site get one automatically (below), unless page creators are
  // configured for them (e.g. a theme listing one for its own src/pages): those replace it, like
  // Gatsby gives the site's src/pages page creator the configured options – instead of a second
  // page creator that ignores them (`ignore`, `slugify`).
  const pagesDirKey = (dir: unknown) => {
    const abs = path.resolve(rootDir, String(dir ?? "src/pages"))
    try {
      return fs.realpathSync(abs)
    } catch {
      return abs
    }
  }
  const configuredPageCreators = new Map<string, Map<string, Record<string, any>>>()
  for (const ref of refs) {
    if (!isPageCreator(ref)) continue
    const dir = pagesDirKey(ref.options.path)
    const byOptions = configuredPageCreators.get(dir) ?? new Map()
    configuredPageCreators.set(dir, byOptions)
    const optionsKey = safeOptionsKey({ ...ref.options, path: undefined })
    if (!byOptions.has(optionsKey)) byOptions.set(optionsKey, ref.options)
  }
  const automaticPagesDirs = [
    ...refs
      .filter((ref) => ref.isTheme)
      .map((ref) => path.join(ref.info.resolve, "src/pages"))
      .filter((dir) => fs.existsSync(dir)),
    path.join(rootDir, "src/pages"),
  ]
  const automaticKeys = new Set(automaticPagesDirs.map(pagesDirKey))
  const pushedDirs = new Set<string>()
  /** the page creators of a pages directory: the configured ones, else `fallback` */
  const pushPageCreators = async (dir: string, fallback?: Record<string, unknown>) => {
    if (pushedDirs.has(dir)) return
    pushedDirs.add(dir)
    const configured = configuredPageCreators.get(dir)
    for (const options of configured?.size ? configured.values() : fallback ? [fallback] : [])
      await pushInternal(opts.createPageCreator(options))
  }

  for (const ref of refs) {
    if (BUILT_IN_REPLACEMENTS.has(ref.info.name) && ref.info.version === "built-in") {
      if (isPageCreator(ref)) {
        const dir = pagesDirKey(ref.options.path)
        if (!automaticKeys.has(dir)) await pushPageCreators(dir)
      }
      continue
    }
    const plugin = await loadPlugin(ref, rootDir, flattened)
    flattened.push(plugin)
    pushReplacedPlugins(plugin, replacements, configuredNames, flattened)
  }

  // pages directories of themes and the site itself
  for (const dir of automaticPagesDirs)
    await pushPageCreators(pagesDirKey(dir), { path: dir, pathCheck: false })

  // the site itself ("default-site-plugin")
  const siteNodePath = resolveApiFile(rootDir, "gatsby-node")
  const siteNode = await loadGatsbyNode(siteNodePath)
  const siteBrowser = resolveApiFile(rootDir, "gatsby-browser")
  const siteSSR = resolveApiFile(rootDir, "gatsby-ssr")
  const unknown = Object.keys(siteNode).filter((k) => !NODE_APIS.includes(k) && k !== "default")
  if (unknown.length)
    reporter.warn(`Your site's gatsby-node exports unknown APIs: ${unknown.join(", ")}`)
  flattened.push({
    id: createPluginId("default-site-plugin"),
    name: "default-site-plugin",
    version: "1.0.0",
    resolve: rootDir,
    pluginOptions: { plugins: [] },
    nodeAPIs: Object.keys(siteNode).filter(
      (k) => NODE_APIS.includes(k) && typeof siteNode[k] === "function",
    ),
    browserAPIs: siteBrowser
      ? getStaticExports(siteBrowser).filter((k) => BROWSER_APIS.includes(k))
      : [],
    ssrAPIs: siteSSR ? getStaticExports(siteSSR).filter((k) => SSR_APIS.includes(k)) : [],
    pluginFilepath: rootDir,
    gatsbyNodePath: siteNodePath,
    gatsbyBrowserPath: siteBrowser,
    gatsbySSRPath: siteSSR,
    module: siteNode,
  })
  return flattened
}
