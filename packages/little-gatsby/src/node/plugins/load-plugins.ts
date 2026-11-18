import fs from "node:fs"
import path from "node:path"
import { importModule, normalizeModuleExports, resolveApiFile } from "../loader/import-module"
import { reporter } from "../reporter"
import type { FlattenedPlugin, PluginRef } from "../types"
import { BROWSER_APIS, NODE_APIS, SSR_APIS } from "./api-list"
import { Joi } from "./joi"
import {
  createPluginId,
  resolvePlugin,
  resolvePluginModulePath,
  type ResolvedPluginInfo,
} from "./resolve-plugin"
import { getStaticExports } from "./static-exports"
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

interface ExpandedPluginRef {
  resolve: string
  options: Record<string, any>
  parentDir: string
  info: ResolvedPluginInfo
  isTheme: boolean
}

/** Gatsby plugins whose functionality is built into little-gatsby. */
const BUILT_IN_REPLACEMENTS = new Set(["gatsby-plugin-page-creator"])

/** npm Gatsby plugins that cannot work with little-gatsby, and what to do instead. */
const UNSUPPORTED_PLUGINS = new Map<string, string>([
  [
    "gatsby-plugin-offline",
    `"gatsby-plugin-offline" is not supported by little-gatsby: it generates its service worker from webpack's build output (public/webpack.stats.json), which little-gatsby doesn't produce.

To migrate, remove it from your plugins:
  - If the site was deployed with it, add "gatsby-plugin-remove-serviceworker" for a while. It replaces public/sw.js with a service worker that removes itself, so visitors' browsers stop serving the old cached site.
  - To keep offline support, generate public/sw.js yourself after the build (e.g. with workbox-build in onPostBuild of your gatsby-node) and export \`registerServiceWorker = () => true\` from gatsby-browser.`,
  ],
])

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
 * Expands themes: plugins with their own gatsby-config contribute their plugins
 * (placed before the theme) and siteMetadata.
 */
export async function expandThemes(
  plugins: PluginRef[],
  rootDir: string,
  siteMetadata: Record<string, unknown>,
  seen = new Set<string>(),
): Promise<ExpandedPluginRef[]> {
  const out: ExpandedPluginRef[] = []
  for (const raw of plugins) {
    const ref = normalizeRef(raw)
    const parentDir = ref.parentDir ?? rootDir
    const unsupported = UNSUPPORTED_PLUGINS.get(ref.resolve)
    if (unsupported) reporter.panic(unsupported)
    if (BUILT_IN_REPLACEMENTS.has(ref.resolve)) {
      out.push({ ...ref, parentDir, info: builtInInfo(ref.resolve), isTheme: false })
      continue
    }
    let info: ResolvedPluginInfo
    try {
      info = resolvePlugin(ref.resolve, parentDir)
    } catch (e) {
      reporter.panic({ id: "11321", context: { sourceMessage: (e as Error).message } })
    }
    const themeConfigFile = resolveApiFile(info.resolve, "gatsby-config")
    let isTheme = false
    if (themeConfigFile && !seen.has(info.resolve)) {
      seen.add(info.resolve)
      isTheme = true
      let { config } = await loadConfigFile(info.resolve)
      if (typeof config === "function") config = await config(ref.options)
      if (config?.siteMetadata) {
        for (const [k, v] of Object.entries(config.siteMetadata))
          if (!(k in siteMetadata)) siteMetadata[k] = v
      }
      if (Array.isArray(config?.plugins)) {
        const children = config.plugins.map((p: PluginRef) =>
          typeof p === "string"
            ? { resolve: p, parentDir: info.resolve }
            : { parentDir: info.resolve, ...p },
        )
        out.push(...(await expandThemes(children, rootDir, siteMetadata, seen)))
      }
    }
    out.push({ resolve: ref.resolve, options: ref.options, parentDir, info, isTheme })
  }
  // de-duplicate: Gatsby keeps the last occurrence of identical (resolve + options) plugins
  const dedup = new Map<string, ExpandedPluginRef>()
  for (const p of out) {
    const key = `${p.info.resolve}::${JSON.stringify(p.options)}`
    dedup.delete(key)
    dedup.set(key, p)
  }
  return [...dedup.values()]
}

function builtInInfo(name: string): ResolvedPluginInfo {
  return { name, resolve: name, version: "built-in", id: createPluginId(name), packageJson: {} }
}

async function loadGatsbyNode(file: string | undefined): Promise<Record<string, any>> {
  if (!file) return {}
  try {
    return normalizeModuleExports(await importModule(file))
  } catch (e) {
    reporter.panic({ id: "11333", context: { sourceMessage: `Error loading "${file}"` }, error: e })
  }
}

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
        const entry = helpers.schema._flags.entry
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
  if (!J.isSchema(schema) || schema.type !== "object") {
    reporter.warn(
      `Plugin "${name}" has an invalid options schema so we cannot verify your configuration for it.`,
    )
    return { options, subPluginPaths: [] }
  }
  if (!schema.describe().keys?.plugins) schema = schema.append({ plugins: J.array() })
  try {
    const { value, warning } = await schema
      .pattern(/.*/, J.any().warning("any.unknown"))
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
        { resolve: ref.resolve, options: ref.options ?? {}, parentDir: rootDir, isTheme: false },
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
    parentDir: string
    isTheme: boolean
    info?: ResolvedPluginInfo
  },
  rootDir: string,
  flattened: FlattenedPlugin[],
  extra: { isSubPlugin?: boolean; entry?: string } = {},
): Promise<FlattenedPlugin> {
  const info = ref.info ?? resolvePlugin(ref.resolve, ref.parentDir ?? rootDir)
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

export interface LoadPluginsOptions {
  rootDir: string
  plugins: PluginRef[]
  siteMetadata: Record<string, unknown>
  /** Plugins that run before user plugins */
  internalPluginsBefore: InternalPluginDefinition[]
  /** Creates the page creator plugin for a pages directory */
  createPageCreator: (options: Record<string, unknown>) => InternalPluginDefinition
}

/**
 * Resolves, validates and flattens the plugin list into execution order:
 * internal plugins → user plugins (themes expanded, sub-plugins first) → page creators → site.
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

  const expanded = await expandThemes(opts.plugins, rootDir, opts.siteMetadata)
  const themeDirs: string[] = []
  for (const ref of expanded) {
    if (BUILT_IN_REPLACEMENTS.has(ref.info.name) && ref.info.version === "built-in") {
      if (ref.info.name === "gatsby-plugin-page-creator")
        await pushInternal(opts.createPageCreator(ref.options))
      continue
    }
    const plugin = await loadPlugin(ref, rootDir, flattened)
    flattened.push(plugin)
    if (ref.isTheme) themeDirs.push(ref.info.resolve)
  }

  // pages directories of themes and the site itself
  for (const dir of themeDirs) {
    const pagesDir = path.join(dir, "src/pages")
    if (fs.existsSync(pagesDir))
      await pushInternal(opts.createPageCreator({ path: pagesDir, pathCheck: false }))
  }
  await pushInternal(
    opts.createPageCreator({ path: path.join(rootDir, "src/pages"), pathCheck: false }),
  )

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
