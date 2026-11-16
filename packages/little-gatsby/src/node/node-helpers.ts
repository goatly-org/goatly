import { getNode } from "./datastore"
import { store } from "./redux"
import { recordPathDependency } from "./query/dependencies"
import type { Node } from "./types"
import { importModule, normalizeModuleExports } from "./loader/import-module"
import { resolvePluginModulePath } from "./plugins/resolve-plugin"

const mainModules = new Map<string, Promise<Record<string, any>>>()

function loadMainModule(pluginName: string, resolve: string, version: string) {
  let p = mainModules.get(pluginName)
  if (!p) {
    p = (async () => {
      const file = resolvePluginModulePath({
        name: pluginName,
        resolve,
        version,
        id: "",
        packageJson: {},
      })
      if (!file) return {}
      try {
        return normalizeModuleExports(await importModule(file))
      } catch {
        return {}
      }
    })()
    mainModules.set(pluginName, p)
  }
  return p
}

/**
 * Concurrent `loadNodeContent` calls: transformers call it for every node they get in
 * `onCreateNode`, i.e. for every file at once on large sites – without a limit that exceeds the
 * open files limit (EMFILE).
 */
const MAX_CONCURRENT_LOADS = 256
let activeLoads = 0
const waitingLoads: Array<() => void> = []

async function limitLoad<T>(fn: () => Promise<T>): Promise<T> {
  if (activeLoads >= MAX_CONCURRENT_LOADS)
    await new Promise<void>((resolve) => waitingLoads.push(resolve))
  activeLoads++
  try {
    return await fn()
  } finally {
    activeLoads--
    waitingLoads.shift()?.()
  }
}

/**
 * Same as Gatsby's `loadNodeContent`: asks the owner plugin's `loadNodeContent`
 * (exported from gatsby-node or – like gatsby-source-filesystem – from the main entry).
 */
export async function loadNodeContent(node: Node): Promise<string> {
  if (typeof node.internal.content === "string") return node.internal.content
  const owner = store.getState().flattenedPlugins.find((p) => p.name === node.internal.owner)
  let fn = owner?.module?.loadNodeContent
  if (!fn && owner)
    fn = (await loadMainModule(owner.name, owner.resolve, owner.version)).loadNodeContent
  if (typeof fn !== "function")
    throw new Error(`Could not find function loadNodeContent for plugin ${node.internal.owner}`)
  const load = fn
  return limitLoad(async () => load(node))
}

/** Gatsby API helper: reads a node and records it as a dependency of the query for `path`. */
export function getNodeAndSavePathDependency(id: string, path?: string): Node | undefined {
  recordPathDependency(path, { nodeId: id })
  return getNode(id)
}
