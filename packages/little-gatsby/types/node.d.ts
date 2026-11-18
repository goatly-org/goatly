import type { DataStore, GatsbyConfig, Node, Page } from "./index"
export type { DataStore, Node }

export interface BuildOptions {
  directory: string
  prefixPaths?: boolean
  verbose?: boolean
  /** reporter transports (override `reporter` in gatsby-config) */
  reporter?: import("./reporter").ReporterTransport | Array<import("./reporter").ReporterTransport>
}
export interface BuildResult {
  pages: number
  /** page queries that ran (the others were unchanged – incremental query running) */
  queries: number
  rendered: number
  skipped: number
  parallelQueries: boolean
  timings: Record<string, number>
}
export declare function build(options: BuildOptions): Promise<BuildResult>

export interface DevelopOptions {
  directory: string
  host?: string
  port?: number
  verbose?: boolean
  open?: boolean
  prefixPaths?: boolean
  /** reporter transports (override `reporter` in gatsby-config) */
  reporter?: import("./reporter").ReporterTransport | Array<import("./reporter").ReporterTransport>
}
export declare function develop(
  options: DevelopOptions,
): Promise<{ port: number; close(): Promise<void> }>
export declare function serve(options: {
  directory: string
  host: string
  port: number
  prefixPaths?: boolean
  open?: boolean
}): Promise<unknown>

export declare class MemoryDataStore implements DataStore {
  constructor(options?: { cacheDir?: string })
  readonly name: string
  getNode(id: string): Node | undefined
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
}
export declare function createMemoryDataStore(options?: { cacheDir?: string }): DataStore
/** The in-memory datastore for gatsby-config, persisted in `.cache`: `datastore: memoryDataStore()` */
export declare function memoryDataStore(): (ctx: { cacheDir: string }) => MemoryDataStore

export interface LogFileDataStoreOptions {
  /** directory of the data and index files (default: `<cacheDir>/data/logfile`) */
  dir?: string
  /** decoded nodes kept in memory per thread (default: 10,000; 2,000 in query workers) */
  cacheSize?: number
}
/**
 * The default datastore: nodes are msgpack-encoded and appended to a file in `.cache`, read back with
 * positional reads (through the OS page cache, outside the process's memory), with a compact index per
 * thread. Query workers read the same file.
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
/** The logfile datastore (the default) with options: `datastore: logFileDataStore({ cacheSize })` */
export declare function logFileDataStore(
  options?: LogFileDataStoreOptions,
): (ctx: { cacheDir: string }) => LogFileDataStore
export declare function createContentDigest(input: string | object): string
export declare function createNodeId(id: string, namespace?: string): string
/** Identity helper for typed gatsby-config files */
export declare function defineConfig<T extends GatsbyConfig>(config: T): T
export type { Page }
