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
export const getNodes = (): Node[] => current.getNodes()
export const getNodesByType = (type: string): Node[] => current.getNodesByType(type)
export const getTypes = (): string[] => current.getTypes()
export const countNodes = (type?: string) => current.countNodes(type)
export const iterateNodesByType = (type: string) => current.iterateNodesByType(type)
