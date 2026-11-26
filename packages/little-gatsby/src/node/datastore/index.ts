import { inspect } from "node:util"
import { isMainThread } from "node:worker_threads"
import type { Node } from "../types"
import type { DataStore } from "./types"
import { LogFileDataStore } from "./logfile"

export type { DataStore }
export {
  LogFileDataStore,
  logFileDataStore,
  type LogFileDataStoreOptions,
  type LogFileInspection,
  type LogFileRecordInfo,
  type LogFileSegmentInfo,
} from "./logfile"

// (replaced by the configured store during bootstrap; the constructor touches no files)
let current: DataStore = new LogFileDataStore()

/** changes with every setDataStore (cached query results of another store are not valid) */
let generation = 0

export function setDataStore(store: DataStore) {
  current = store
  generation++
}
export function getDataStoreGeneration() {
  return generation
}
export function getDataStore(): DataStore {
  return current
}

/**
 * Called before code reads SitePage nodes – while that has to be known (see `site-page-nodes.ts`:
 * the nodes are only created once something can read them). Unset when nobody needs to know.
 */
let sitePageReads: ((read: string) => void) | null = null

export function watchSitePageReads(fn: ((read: string) => void) | null) {
  sitePageReads = fn
}
export function getSitePageReadWatcher() {
  return sitePageReads
}
/** the id prefix of SitePage nodes (`SitePage <path>`) */
export const SITE_PAGE_ID_PREFIX = "SitePage "
/** reports a read of nodes of these types (queries, `nodeModel`) when it includes SitePage nodes */
export function readingNodesOfTypes(typeNames: readonly string[]) {
  if (sitePageReads !== null && typeNames.includes("SitePage"))
    sitePageReads(`nodes of type ${typeNames.length > 1 ? typeNames.join(" | ") : "SitePage"}`)
}
/** reports a read of all nodes (they include SitePage nodes) */
export function readingAllNodes(read: string) {
  sitePageReads?.(read)
}

export const getNode = (id: string): Node | undefined => {
  if (id == null) return undefined
  if (sitePageReads !== null && typeof id === "string" && id.startsWith(SITE_PAGE_ID_PREFIX))
    sitePageReads(`getNode("${id}")`)
  return current.getNode(id)
}
/** a node's type – without loading the node when the store has a type index */
export const nodeTypeOf = (id: string): string | undefined =>
  id == null
    ? undefined
    : typeof current.getNodeType === "function"
      ? current.getNodeType(id)
      : current.getNode(id)?.internal.type
/**
 * `getNodes()` / `getNodesByType()` for plugins. In query workers lazy stores return an array that
 * loads nodes when an element is read (in chunks, without filling the store's cache): plugins often
 * keep such a list for the life of the process (e.g. gatsby-transformer-remark's File nodes) without
 * reading most of it. Loaded elements are kept, so scanning the list again does not load them
 * again (each read still costs a proxy trap). Only in workers: their store is read-only, so no node
 * of the list is deleted before it is read, and nothing there stores node lists in nodes or page
 * context (a proxy cannot be serialized). The main thread gets plain arrays.
 */
const lazyLists = () =>
  !isMainThread && current.lazy === true && typeof current.getNodeIdsByType === "function"
export const getNodes = (): Node[] => {
  readingAllNodes("getNodes()")
  return lazyLists()
    ? lazyNodeList(current.getTypes().flatMap((type) => current.getNodeIdsByType!(type)))
    : current.getNodes()
}
export const getNodesByType = (type: string): Node[] => {
  if (type === "SitePage") readingNodesOfTypes([type])
  return lazyLists() ? lazyNodeList(current.getNodeIdsByType!(type)) : current.getNodesByType(type)
}

const LIST_CHUNK = 500

/** @internal (exported for tests) */
export function lazyNodeList(ids: string[]): Node[] {
  const store = current
  const target: Node[] = Array.from({ length: ids.length })
  const loaded = new Uint8Array(ids.length)
  // console.log / util.inspect look at the target (not through the traps): show the loaded list
  Object.defineProperty(target, inspect.custom, {
    value(this: Node[], depth: number, options: object) {
      return inspect(Array.from(this), { ...options, depth })
    },
  })
  const load = (i: number) => {
    if (loaded[i]) return
    const start = i - (i % LIST_CHUNK)
    const end = Math.min(ids.length, start + LIST_CHUNK)
    const chunk = ids.slice(start, end)
    const nodes =
      typeof store.getNodesByIds === "function"
        ? store.getNodesByIds(chunk, { cache: false })
        : chunk.map((id) => store.getNode(id))
    for (let k = start; k < end; k++) {
      if (!loaded[k]) target[k] = nodes[k - start] as Node
      loaded[k] = 1
    }
  }
  const indexOf = (key: string | symbol) => {
    if (typeof key !== "string") return -1
    const n = Number(key)
    return Number.isInteger(n) && n >= 0 && n < ids.length && String(n) === key ? n : -1
  }
  return new Proxy(target, {
    get(t, key, receiver) {
      const i = indexOf(key)
      if (i !== -1) load(i)
      return Reflect.get(t, key, receiver)
    },
    getOwnPropertyDescriptor(t, key) {
      const i = indexOf(key)
      if (i !== -1) load(i)
      return Reflect.getOwnPropertyDescriptor(t, key)
    },
    has(t, key) {
      return indexOf(key) !== -1 || Reflect.has(t, key)
    },
    set(t, key, value, receiver) {
      const i = indexOf(key)
      if (i !== -1) loaded[i] = 1
      return Reflect.set(t, key, value, receiver)
    },
    ownKeys(t) {
      for (let i = 0; i < ids.length; i += LIST_CHUNK) load(i)
      return Reflect.ownKeys(t)
    },
  })
}
export const getTypes = (): string[] => current.getTypes()
export const countNodes = (type?: string) => {
  if (type === undefined) readingAllNodes("countNodes()")
  else if (type === "SitePage") readingNodesOfTypes([type])
  return current.countNodes(type)
}
export const iterateNodesByType = (type: string) => {
  if (type === "SitePage") readingNodesOfTypes([type])
  return current.iterateNodesByType(type)
}
