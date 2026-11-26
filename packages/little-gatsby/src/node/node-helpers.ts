import fs from "node:fs"
import { getNode } from "./datastore"
import { store } from "./redux"
import { recordPathDependency } from "./query/dependencies"
import type { Node } from "./types"
import { importModule, normalizeModuleExports } from "./loader/import-module"
import { resolvePluginModulePath } from "./plugins/resolve-plugin"
import { isBun } from "./utils/runtime"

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
 * gatsby-source-filesystem's `loadNodeContent`, the same source since Gatsby v2 (`fs` is
 * fs-extra). On Node its async read costs 4 thread pool round trips per file, a synchronous read
 * of a small file is faster (on Bun it gains nothing).
 */
const SOURCE_FILESYSTEM_LOAD =
  "function loadNodeContent(fileNode) {\n  return fs.readFile(fileNode.absolutePath, `utf-8`);\n}"
/** regular files up to this size are read synchronously instead */
const SYNC_READ_MAX = 2 * 1024 * 1024
const isSourceFilesystemLoad = new WeakMap<object, boolean>()

/** The file to read for gatsby-source-filesystem's own `loadNodeContent` of a small regular file. */
function smallFileToRead(load: (node: Node) => unknown, node: Node): string | undefined {
  const { absolutePath, size, mode } = node
  if (
    typeof absolutePath !== "string" ||
    typeof size !== "number" ||
    size > SYNC_READ_MAX ||
    typeof mode !== "number" ||
    (mode & fs.constants.S_IFMT) !== fs.constants.S_IFREG
  )
    return undefined
  let known = isSourceFilesystemLoad.get(load)
  if (known === undefined) {
    known = Function.prototype.toString.call(load) === SOURCE_FILESYSTEM_LOAD
    isSourceFilesystemLoad.set(load, known)
  }
  return known ? absolutePath : undefined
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
  const file =
    !isBun && owner?.name === "gatsby-source-filesystem" ? smallFileToRead(load, node) : undefined
  if (file !== undefined) {
    // the plugin's result, read at once (on errors the plugin reads it again and rejects as before)
    try {
      return fs.readFileSync(file, "utf8")
    } catch {}
  }
  return limitLoad(async () => load(node))
}

/** Gatsby API helper: reads a node and records it as a dependency of the query for `path`. */
export function getNodeAndSavePathDependency(id: string, path?: string): Node | undefined {
  recordPathDependency(path, { nodeId: id })
  return getNode(id)
}
