import type { Node } from "../types"
import type { DataStore } from "./types"
import { MemoryDataStore } from "./memory"

export type { DataStore }
export { MemoryDataStore, createMemoryDataStore } from "./memory"

let current: DataStore = new MemoryDataStore()

export function setDataStore(store: DataStore) {
  current = store
}
export function getDataStore(): DataStore {
  return current
}

export const getNode = (id: string): Node | undefined =>
  id == null ? undefined : current.getNode(id)
/** a node's type – without loading the node when the store has a type index */
export const nodeTypeOf = (id: string): string | undefined =>
  id == null
    ? undefined
    : typeof current.getNodeType === "function"
      ? current.getNodeType(id)
      : current.getNode(id)?.internal.type
/**
 * `getNodes()` / `getNodesByType()` for plugins. Lazy stores return an array that loads nodes when
 * an element is read (in chunks, without filling the store's cache): plugins often keep such a list
 * for the life of the process (e.g. gatsby-transformer-remark's File nodes) without reading most of
 * it. Loaded elements are kept, so scanning the list again costs nothing.
 */
export const getNodes = (): Node[] =>
  current.lazy && typeof current.getNodeIdsByType === "function"
    ? lazyNodeList(current.getTypes().flatMap((type) => current.getNodeIdsByType!(type)))
    : current.getNodes()
export const getNodesByType = (type: string): Node[] =>
  current.lazy && typeof current.getNodeIdsByType === "function"
    ? lazyNodeList(current.getNodeIdsByType(type))
    : current.getNodesByType(type)

const LIST_CHUNK = 500

function lazyNodeList(ids: string[]): Node[] {
  const store = current
  const target: Node[] = Array.from({ length: ids.length })
  const loaded = new Uint8Array(ids.length)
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
export const countNodes = (type?: string) => current.countNodes(type)
export const iterateNodesByType = (type: string) => current.iterateNodesByType(type)
