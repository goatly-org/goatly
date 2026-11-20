import type { DataStore, Node } from "little-gatsby/node"

export interface LmdbDataStoreOptions {
  /** database file (default: `<cacheDir>/data/nodes.mdb`) */
  file?: string
  /** decoded nodes kept in memory per thread (default: 10,000; 2,000 in query workers) */
  cacheSize?: number
}

/**
 * Disk-backed, lazy node datastore on LMDB: nodes live in a memory-mapped database (msgpack with
 * shared record structures), only recently used nodes stay decoded in memory, query workers read
 * the same database.
 */
export declare class LmdbDataStore implements DataStore {
  constructor(options?: LmdbDataStoreOptions & { cacheDir?: string })
  readonly name: "lmdb"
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
  trimCache(): void
  clear(): void
  load(): Promise<boolean>
  persist(): Promise<void>
  close(): Promise<void>
}

/** `datastore: lmdbDataStore()` in gatsby-config */
export declare function lmdbDataStore(
  options?: LmdbDataStoreOptions,
): (ctx: { cacheDir: string }) => LmdbDataStore
export default lmdbDataStore
