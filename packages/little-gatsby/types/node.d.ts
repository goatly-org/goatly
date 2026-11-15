import type { DataStore, GatsbyConfig, Node, Page } from "./index"
export type { DataStore }

export interface BuildOptions {
  directory: string
  prefixPaths?: boolean
  verbose?: boolean
}
export interface BuildResult {
  pages: number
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
export declare function createContentDigest(input: string | object): string
export declare function createNodeId(id: string, namespace?: string): string
/** Identity helper for typed gatsby-config files */
export declare function defineConfig<T extends GatsbyConfig>(config: T): T
export type { Page }
