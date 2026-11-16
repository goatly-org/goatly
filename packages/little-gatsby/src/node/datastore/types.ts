import type { Node } from "../types"

/**
 * Pluggable node storage. Gatsby hard-codes LMDB – little-gatsby ships an
 * in-memory store (fastest for most sites) and lets you plug in your own,
 * e.g. an LMDB / SQLite backed store for gigantic sites.
 */
export interface DataStore {
  /** human readable name, used in logs */
  readonly name: string
  /**
   * The store is shared between threads (e.g. a database file): query workers read nodes on demand
   * instead of loading a copy of all nodes, so they need much less memory.
   */
  readonly sharedAcrossThreads?: boolean
  getNode(id: string): Node | undefined
  getTypes(): string[]
  countNodes(typeName?: string): number
  getNodes(): Node[]
  getNodesByType(typeName: string): Node[]
  iterateNodes(): Iterable<Node>
  iterateNodesByType(typeName: string): Iterable<Node>
  /** insert or replace a node */
  setNode(node: Node, oldNode?: Node): void
  deleteNode(node: Node): void
  /** resolves once all pending writes are flushed */
  ready(): Promise<void>
  clear(): void | Promise<void>
  /** Load persisted nodes (called once on startup). Returns true when a cache was restored. */
  load?(): Promise<boolean>
  /** Persist nodes (called at the end of a build / on dev shutdown) */
  persist?(): Promise<void>
}
