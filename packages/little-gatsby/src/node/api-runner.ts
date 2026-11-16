import { getNode, getNodes, getNodesByType } from "./datastore"
import { emitter, store } from "./redux"
import { reporter, noopTracer } from "./reporter"
import { getCache } from "./cache"
import { createNodeId } from "./utils/create-node-id"
import { createNodeContentDigest } from "./utils/content-digest"
import { getActionsForApi } from "./actions"
import { typeBuilders } from "./schema/type-builders"
import type { FlattenedPlugin, Node } from "./types"
import { loadNodeContent, getNodeAndSavePathDependency } from "./node-helpers"

export interface ApiRunnerOptions {
  /** name of the plugin that triggered this API; it will not receive the call (prevents loops) */
  pluginSource?: string
  activity?: unknown
}

/** Tracks asynchronous "cascading" API runs (onCreateNode, onCreatePage) per trace id. */
const pendingByTrace = new Map<string, Set<Promise<unknown>>>()

export function trackCascade(traceId: string | undefined, promise: Promise<unknown>) {
  const key = traceId ?? "__global__"
  let set = pendingByTrace.get(key)
  if (!set) {
    set = new Set()
    pendingByTrace.set(key, set)
  }
  set.add(promise)
  promise.finally(() => set.delete(promise)).catch(() => {})
}

/** no cascading API run (onCreateNode, onCreatePage, …) is in progress */
export function cascadeIdle(): boolean {
  for (const set of pendingByTrace.values()) if (set.size > 0) return false
  return true
}

export async function waitForCascade(traceId?: string) {
  const key = traceId ?? "__global__"
  for (;;) {
    const set = pendingByTrace.get(key)
    if (!set || set.size === 0) return
    await Promise.allSettled(set)
  }
}

function getPublicPath() {
  const { config, program } = store.getState()
  const pathPrefix = (program.prefixPaths && config.pathPrefix) || ""
  const assetPrefix = (program.prefixPaths && config.assetPrefix) || ""
  if (assetPrefix) return `${assetPrefix}${pathPrefix}`
  return pathPrefix
}

function createLocalReporter(pluginName: string) {
  const running = new Set<{ end(): void }>()
  const local = Object.create(reporter)
  local.activityTimer = (...args: Parameters<typeof reporter.activityTimer>) => {
    const activity = reporter.activityTimer(...args)
    const end = activity.end
    activity.end = () => {
      running.delete(activity)
      end()
    }
    running.add(activity)
    return activity
  }
  local.createProgress = (...args: Parameters<typeof reporter.createProgress>) => {
    const progress = reporter.createProgress(...args)
    const end = progress.end
    progress.end = () => {
      running.delete(progress)
      end()
    }
    running.add(progress)
    return progress
  }
  local.panicOnBuild = (meta: unknown, error?: unknown) => {
    reporter.panicOnBuild(meta, error)
  }
  local.pluginName = pluginName
  return { reporter: local, endAll: () => running.forEach((a) => a.end()) }
}

export function getPluginTracing() {
  const parentSpan = noopTracer.startSpan()
  return { tracer: noopTracer, parentSpan, startSpan: () => noopTracer.startSpan() }
}

/**
 * Builds the first argument passed to every Node API, identical in shape to Gatsby's.
 */
export function buildApiArgs(plugin: FlattenedPlugin, api: string, args: Record<string, any>) {
  const actions = getActionsForApi(api, plugin, {
    traceId: args.traceId,
    parentSpan: args.parentSpan,
  })
  const { config, program } = store.getState()
  const basePath = (program.prefixPaths && config.pathPrefix) || ""
  const local = createLocalReporter(plugin.name)
  const apiArgs = {
    ...args,
    parentSpan: args.parentSpan ?? noopTracer.startSpan(),
    basePath,
    pathPrefix: getPublicPath(),
    actions,
    loadNodeContent,
    store,
    emitter,
    getCache,
    getNodes,
    getNode,
    getNodesByType,
    reporter: local.reporter,
    getNodeAndSavePathDependency,
    cache: getCache(plugin.name),
    createNodeId: (id: string) => createNodeId(id, plugin.name),
    createContentDigest: createNodeContentDigest,
    tracing: getPluginTracing(),
    schema: typeBuilders,
  }
  return { apiArgs, endActivities: local.endAll }
}

async function runPluginApi(
  plugin: FlattenedPlugin,
  api: string,
  args: Record<string, any>,
): Promise<unknown> {
  const fn = plugin.module?.[api]
  if (typeof fn !== "function") return null
  const { apiArgs, endActivities } = buildApiArgs(plugin, api, args)
  try {
    if (fn.length === 3) {
      return await new Promise((resolve, reject) => {
        try {
          fn(apiArgs, plugin.pluginOptions, (err: Error | null, value?: unknown) =>
            err ? reject(err) : resolve(value),
          )
        } catch (e) {
          reject(e)
        }
      })
    }
    return await fn(apiArgs, plugin.pluginOptions)
  } finally {
    endActivities()
  }
}

function reportApiError(plugin: FlattenedPlugin, api: string, err: unknown) {
  const pluginName = plugin.name === "default-site-plugin" ? "gatsby-node" : plugin.name
  reporter.panicOnBuild({
    id: "11321",
    context: { pluginName, api, sourceMessage: (err as Error)?.message ?? String(err) },
    error: err,
  })
}

function implementingPlugins(api: string, pluginSource?: string): FlattenedPlugin[] {
  return store
    .getState()
    .flattenedPlugins.filter((p) => p.nodeAPIs.includes(api) && p.name !== pluginSource)
}

/**
 * Runs a Node API for all plugins implementing it, sequentially in plugin order
 * (same semantics as Gatsby's `apiRunnerNode`). Returns the array of non-empty results.
 */
export async function apiRunnerNode(
  api: string,
  args: Record<string, any> = {},
  options: ApiRunnerOptions = {},
): Promise<unknown[]> {
  let plugins = implementingPlugins(api, options.pluginSource)
  if (api === "onPluginInit")
    plugins = [...plugins, ...implementingPlugins("unstable_onPluginInit", options.pluginSource)]
  if (api === "sourceNodes" && args.pluginName)
    plugins = plugins.filter((p) => p.name === args.pluginName)
  if (plugins.length === 0) {
    if (args.waitForCascadingActions) await waitForCascade(args.traceId)
    return []
  }
  const page = api === "onCreatePage" ? args.page : undefined
  const results: unknown[] = []
  try {
    for (const plugin of plugins) {
      // stop when a previous plugin deleted the page (Gatsby semantics)
      if (page && !store.getState().pages.has(page.path)) break
      const name = api === "unstable_onPluginInit" ? "onPluginInit" : api
      const implName = plugin.nodeAPIs.includes(name) ? name : api
      try {
        const result = await runPluginApi(plugin, implName, args)
        if (
          result !== undefined &&
          result !== null &&
          !(typeof result === "object" && Object.keys(result).length === 0)
        ) {
          results.push(result)
        }
      } catch (err) {
        if ((err as any)?.isPanic) throw err
        reportApiError(plugin, api, err)
      }
    }
  } finally {
    // nothing to clean up
  }
  if (args.waitForCascadingActions) await waitForCascade(args.traceId)
  return results
}

/** Runs onCreateNode for a newly created node (respecting shouldOnCreateNode). */
export function runOnCreateNode(
  node: Node,
  traceId?: string,
  parentSpan?: unknown,
): Promise<unknown> {
  const plugins = implementingPlugins("onCreateNode")
  if (plugins.length === 0) return Promise.resolve()
  const run = (async () => {
    for (const plugin of plugins) {
      const mod = plugin.module!
      const should = mod.shouldOnCreateNode ?? mod.unstable_shouldOnCreateNode
      if (typeof should === "function" && !should({ node }, plugin.pluginOptions)) continue
      try {
        await runPluginApi(plugin, "onCreateNode", {
          node,
          traceId,
          parentSpan,
          traceTags: { nodeId: node.id, nodeType: node.internal.type },
        })
      } catch (err) {
        if ((err as any)?.isPanic) throw err
        reportApiError(plugin, "onCreateNode", err)
      }
    }
  })()
  trackCascade(traceId, run)
  return run
}

/** Runs a single plugin's API (used e.g. for `loadNodeContent`). */
export async function runSinglePluginApi(
  pluginName: string,
  api: string,
  args: Record<string, any>,
) {
  const plugin = store.getState().flattenedPlugins.find((p) => p.name === pluginName)
  if (!plugin) return undefined
  return runPluginApi(plugin, api, args)
}
