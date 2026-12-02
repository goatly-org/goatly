import type { Node } from "../types"

/**
 * Pluggable node storage. Gatsby hard-codes LMDB – goatly ships the logfile store (the
 * default: nodes in an append-only file, read through the OS page cache) and lets you plug in your
 * own (e.g. the SQLite package).
 */
export interface DataStore {
  /** human readable name, used in logs */
  readonly name: string
  /**
   * The store is shared between threads (e.g. a database file): query workers read nodes on demand
   * instead of loading a copy of all nodes, so they need much less memory.
   */
  readonly sharedAcrossThreads?: boolean
  /**
   * Nodes are read on demand (e.g. from disk) instead of living in memory: the query engine keeps
   * node ids instead of node objects in its caches and never loads all nodes at once. Object
   * identity is not stable – mutated nodes are written back with `setNode`.
   */
  readonly lazy?: boolean
  /** node ids of a type in insertion order (lazy stores) */
  getNodeIdsByType?(typeName: string): string[]
  /** type of a node without loading it (lazy stores) */
  getNodeType?(id: string): string | undefined
  /** parent id of a node without loading it (lazy stores) */
  getNodeParent?(id: string): string | null | undefined
  /** highest `internal.counter` of all nodes, without loading them (restored stores) */
  getMaxNodeCounter?(): number
  /** `internal.contentDigest` of a node without loading it (unchanged nodes are only touched) */
  getNodeDigest?(id: string): string | undefined
  /**
   * `internal.owner` of a node without loading it ("" for a node without one): stale nodes of
   * stateful source plugins are skipped without reading them. Undefined: not known (e.g. a node
   * restored from an index written before owners were kept), the node is read.
   */
  getNodeOwner?(id: string): string | undefined
  /** batched lookup, same order as `ids` (lazy stores) */
  getNodesByIds?(ids: readonly string[], options?: { cache?: boolean }): Array<Node | undefined>
  getNode(id: string): Node | undefined
  getTypes(): string[]
  countNodes(typeName?: string): number
  getNodes(): Node[]
  getNodesByType(typeName: string): Node[]
  iterateNodes(): Iterable<Node>
  iterateNodesByType(typeName: string): Iterable<Node>
  /**
   * The store's own working copy of a stored node, for an action that changes it in place (adds a
   * child: createParentChildLink) and then passes it to `setNode()` right away: a node changed many
   * times is encoded once when the writes are stored, not once per change. The copy is private to
   * the store (reads get other objects), so values put into it must not be shared with plugins.
   * Undefined: the node is not stored (or the store is read-only).
   */
  getNodeForUpdate?(id: string): Node | undefined
  /**
   * A node's encoded bytes (`NODE_CODEC`, with the shared structures of `getNodeStructures`), for
   * the engine, which decodes them itself: a view valid until the store's next read or write.
   * Undefined: no such node.
   */
  getRawNode?(id: string): Uint8Array | undefined
  /** `[id, encoded bytes]` of the nodes of a type in insertion order (views, as `getRawNode`) */
  iterateRawNodesByType?(typeName: string): Iterable<[string, Uint8Array]>
  /** the shared record structures the encoded nodes use (a new array when they change) */
  getNodeStructures?(): readonly unknown[]
  /** the object `getNode(id)` returns now, when there is one already (nothing is read) */
  peekNode?(id: string): Node | undefined
  /** insert or replace a node */
  setNode(node: Node, oldNode?: Node): void
  deleteNode(node: Node): void
  /** resolves once all pending writes are flushed */
  ready(): Promise<void>
  clear(): void | Promise<void>
  /**
   * Drops decoded nodes kept for reuse (memory pressure in read-only query workers): what reads
   * return is unchanged
   */
  trimCache?(): void
  /**
   * Load persisted nodes (called once on startup). Returns true when a cache was restored. When it
   * returns false, the plugin caches (`cache`, `getCache`) are deleted as well.
   */
  load?(): Promise<boolean>
  /** Persist nodes (called at the end of a build / on dev shutdown) */
  persist?(): Promise<void>
}
