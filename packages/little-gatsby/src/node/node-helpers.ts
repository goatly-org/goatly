import { getNode } from "./datastore"
import { store } from "./redux"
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
  return fn(node)
}

/** Dependency tracking is coarse-grained in little-gatsby (see develop/index). */
export function getNodeAndSavePathDependency(id: string, _path?: string): Node | undefined {
  return getNode(id)
}
