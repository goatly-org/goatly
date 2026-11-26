import type { DataStore, Node } from "little-gatsby/node"

export interface SqliteDataStoreOptions {
  /** database file (default: `<cacheDir>/data/nodes.sqlite`) */
  file?: string
  /** decoded nodes kept in memory per thread (default: 10,000) */
  cacheSize?: number
  /** SQLite page cache per connection in MB (default: 64) */
  sqliteCacheMb?: number
}

/**
 * Disk-backed, lazy node datastore: nodes live in the runtime's built-in SQLite (`node:sqlite` /
 * `bun:sqlite`), only recently used nodes stay in memory, query workers share the database.
 */
export declare class SqliteDataStore implements DataStore {
  constructor(options?: SqliteDataStoreOptions & { cacheDir?: string })
  readonly name: "sqlite"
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
  /** writes the database through to the disk (fsync): called at the end of a run */
  sync(): void
  close(): void
}

/** `datastore: sqliteDataStore()` in gatsby-config */
export declare function sqliteDataStore(
  options?: SqliteDataStoreOptions,
): (ctx: { cacheDir: string }) => SqliteDataStore
export default sqliteDataStore
