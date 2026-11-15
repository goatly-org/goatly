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
export const getNodes = (): Node[] => current.getNodes()
export const getNodesByType = (type: string): Node[] => current.getNodesByType(type)
export const getTypes = (): string[] => current.getTypes()
export const countNodes = (type?: string) => current.countNodes(type)
export const iterateNodesByType = (type: string) => current.iterateNodesByType(type)
