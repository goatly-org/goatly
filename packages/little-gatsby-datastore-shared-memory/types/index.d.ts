import type { DataStore, Node } from "little-gatsby/node"

export interface SharedMemoryDataStoreOptions {
  /** directory of the persisted nodes (default: `<cacheDir>/data/shared-memory`) */
  dir?: string
  /** decoded nodes kept in memory per thread (default: 10,000; 2,000 in query workers) */
  cacheSize?: number
}

/**
 * Node datastore that query workers share without copying: nodes are msgpack-encoded into
 * SharedArrayBuffer segments, decoded on demand (recently used ones stay decoded), and persisted
 * incrementally. No native dependencies (Node.js and Bun).
 */
export declare class SharedMemoryDataStore implements DataStore {
  constructor(options?: SharedMemoryDataStoreOptions & { cacheDir?: string })
  readonly name: "shared-memory"
  readonly sharedAcrossThreads: true
  readonly lazy: true
  getNode(id: string): Node | undefined
  getNodesByIds(ids: readonly string[], options?: { cache?: boolean }): Array<Node | undefined>
  getNodeIdsByType(typeName: string): string[]
  getNodeType(id: string): string | undefined
  getNodeParent(id: string): string | null | undefined
  getMaxNodeCounter(): number
  getNodeDigest(id: string): string | undefined
  getTypes(): string[]
  countNodes(typeName?: string): number
  getNodes(): Node[]
  getNodesByType(typeName: string): Node[]
  iterateNodes(): Iterable<Node>
  iterateNodesByType(typeName: string): Iterable<Node>
  setNode(node: Node, oldNode?: Node): void
  deleteNode(node: Node): void
  ready(): Promise<void>
  clear(): void
  load(): Promise<boolean>
  persist(): Promise<void>
  close(): void
}

/** `datastore: sharedMemoryDataStore()` in gatsby-config */
export declare function sharedMemoryDataStore(
  options?: SharedMemoryDataStoreOptions,
): (ctx: { cacheDir: string }) => SharedMemoryDataStore
export default sharedMemoryDataStore
