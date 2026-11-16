import type { DataStore, Node } from "little-gatsby/node"

export interface LogFileDataStoreOptions {
  /** directory of the data and index files (default: `<cacheDir>/data/logfile`) */
  dir?: string
  /** decoded nodes kept in memory per thread (default: 10,000; 2,000 in query workers) */
  cacheSize?: number
}

/**
 * Log-structured node datastore: nodes are msgpack-encoded and appended to a data file, read back
 * with positional reads (through the OS page cache, outside the process's memory), with a compact
 * index per thread. Query workers read the same file. No native dependencies (Node.js and Bun).
 */
export declare class LogFileDataStore implements DataStore {
  constructor(options?: LogFileDataStoreOptions & { cacheDir?: string })
  readonly name: "logfile"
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

/** `datastore: logFileDataStore()` in gatsby-config */
export declare function logFileDataStore(
  options?: LogFileDataStoreOptions,
): (ctx: { cacheDir: string }) => LogFileDataStore
export default logFileDataStore
