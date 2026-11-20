import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { isMainThread } from "node:worker_threads"
import { open, type Database, type RootDatabase } from "lmdb"
import { Packr, RESET_BUFFER_MODE } from "msgpackr"
import { NodeCache } from "./cache"

/**
 * A disk-backed, lazy node datastore for little-gatsby (`datastore` in gatsby-config) on LMDB.
 *
 * Nodes live in a memory-mapped LMDB database (lmdb-js), encoded by the store with the same
 * msgpackr codec as little-gatsby's own datastores (shared record structures, kept in the meta
 * database) – several times faster to decode than `v8.deserialize`. Only recently used nodes stay
 * decoded in memory. Query workers read the same database (LMDB is shared by all threads and
 * processes; reads come from the OS page cache through the memory map).
 */

/** Gatsby node (structural – no dependency on little-gatsby's types at runtime) */
export interface Node {
  id: string
  parent: string | null
  children: string[]
  internal: {
    type: string
    contentDigest: string
    owner?: string
    counter?: number
    [k: string]: unknown
  }
  [key: string]: unknown
}

export interface LmdbDataStoreOptions {
  /** database file (default: `<cacheDir>/data/nodes.mdb`) */
  file?: string
  /** decoded nodes kept in memory per thread (default: 10,000; 2,000 in query workers) */
  cacheSize?: number
}

/** database format version (a database of another version is started over) */
const SCHEMA_VERSION = 2
const FLUSH_EVERY = 1000
/**
 * How nodes are encoded: the same msgpackr options as little-gatsby's own datastores
 * (`src/node/datastore/codec.ts` there), so a node has the same values whichever store holds it.
 * Structured clone keeps plain data, Map, Set, Date, RegExp, Error, BigInt, typed arrays and
 * cycles; a class instance with a `toJSON()` method (e.g. a `URL`) is stored as what it returns;
 * decoded Buffers are copies.
 */
const NODE_CODEC = { structuredClone: true, maxSharedStructures: 8160, copyBuffers: true } as const
/** msgpackr's record structures */
type Structures = {}[]
/**
 * The shared structures of a structures list (msgpackr also puts a node's own record definitions
 * after them, from index `maxSharedStructures` on): what the store saves and loads.
 */
const sharedStructures = (structures: Structures): Structures =>
  structures.slice(0, Math.min(structures.length, NODE_CODEC.maxSharedStructures))
const PENDING_BYTES = 1024 * 1024
/**
 * The encoded nodes of writes that are not stored yet, back to back in a buffer that is reused for
 * every batch (like little-gatsby's own stores, `src/node/datastore/codec.ts` there): `add()` copies
 * a node's bytes right after it was encoded with `RESET_BUFFER_MODE` (into msgpackr's output buffer,
 * which all its codecs share) and returns a view of the copy, which stays valid until `clear()`,
 * called when the batch is stored. (Keeping msgpackr's own output buffers until then, a new one
 * every few nodes, made the garbage collector promote them, and writes took twice as long.)
 */
class PendingBytes {
  private buffer = Buffer.allocUnsafeSlow(PENDING_BYTES)
  private used = 0
  private added = 0

  add(bytes: Uint8Array): Buffer {
    if (this.used + bytes.length > this.buffer.length) {
      // a new buffer: the views of the full one keep it (they are valid until clear())
      this.buffer = Buffer.allocUnsafeSlow(Math.max(this.buffer.length * 2, bytes.length))
      this.used = 0
    }
    const at = this.used
    this.buffer.set(bytes, at)
    this.used += bytes.length
    this.added += bytes.length
    return this.buffer.subarray(at, this.used)
  }

  /**
   * The batch should be stored: 32 MB were added since `clear()` (a write that replaces a pending
   * one adds its bytes too, so updating a few nodes many times fills it before the batch is full).
   */
  get full() {
    return this.added >= 32 * PENDING_BYTES
  }

  /** the batch was stored: no view of it is used any more */
  clear() {
    this.used = 0
    this.added = 0
    if (this.buffer.length > 16 * PENDING_BYTES) this.buffer = Buffer.allocUnsafeSlow(PENDING_BYTES)
  }
}

/** ids longer than this (UTF-8 bytes) are stored under a hash: LMDB keys are at most ~2 KB */
const MAX_KEY_BYTES = 1024

/** per node: what builds ask without loading the node */
interface Entry {
  type: string
  parent: string | null
  /** (not kept by read-only worker threads: only writes compare digests) */
  digest: string | null
  /** insertion order (the key of the node's row in the index database) */
  seq: number
}

/**
 * A buffered write: the node as it was encoded when it was set (changing the object passed to
 * `setNode()` afterwards does not change it, as in every datastore), `null` for a deleted node.
 * `node` is decoded on the first read. `stored`: the seq of the node's index row in the database.
 */
interface Pending {
  /**
   * (a view of the store's `PendingBytes`, valid until the batch is written); undefined: `work`
   * changed since it was encoded
   */
  data: Buffer | null | undefined
  row?: IndexRow
  node?: Node
  stored: number | undefined
  /** the store's working copy (`getNodeForUpdate()`), changed in place by actions */
  work?: Node
}

/** a row of the index database (key: seq) */
type IndexRow = [
  id: string,
  type: string,
  parent: string | null,
  digest: string | null,
  counter: number | null,
]

const parentOf = (node: Node) => (typeof node.parent === "string" && node.parent) || null
const digestOf = (node: Node) =>
  typeof node.internal.contentDigest === "string" && node.internal.contentDigest
    ? node.internal.contentDigest
    : null
const counterOf = (node: Node) =>
  typeof node.internal.counter === "number" ? node.internal.counter : null
/** the key of a node: its id, or a hash of a very long id */
const keyOf = (id: string) =>
  id.length < MAX_KEY_BYTES / 3 || Buffer.byteLength(id) <= MAX_KEY_BYTES
    ? id
    : `\u0000sha256:${createHash("sha256").update(id).digest("hex")}`

export class LmdbDataStore {
  readonly name = "lmdb"
  /** query workers read the database instead of loading a copy of all nodes */
  readonly sharedAcrossThreads = true
  /** nodes are decoded on demand: object identity is not stable, mutated nodes have to be set again */
  readonly lazy = true

  private readonly file: string
  private readonly readonly: boolean
  private env: RootDatabase | undefined
  private nodes!: Database<Buffer, string>
  private index!: Database<IndexRow, number>
  private meta!: Database<number | Structures, string>
  private readonly cache: NodeCache<Node>
  /** id → entry, in insertion order */
  private readonly entries = new Map<string, Entry>()
  /** type → ids in insertion order */
  private readonly byType = new Map<string, Set<string>>()
  /** writes not in the database yet */
  private readonly pending = new Map<string, Pending>()
  /** the encoded nodes of the pending writes (cleared with them) */
  private readonly pendingBytes = new PendingBytes()
  /** msgpackr's shared record structures (kept in the meta database) */
  private structures: Structures = []
  private structuresChanged = false
  private codec = this.createCodec([])
  private seq = 0
  private maxCounter = 0
  /** set while load() opens the database (the nodes are kept) */
  private restoring = false
  /** the database was changed since the last persist() (it is not marked clean) */
  private dirty = false

  constructor(options: LmdbDataStoreOptions & { cacheDir?: string } = {}) {
    this.file = path.resolve(
      options.file ?? path.join(options.cacheDir ?? ".cache", "data", "nodes.mdb"),
    )
    this.readonly = !isMainThread
    // (query workers read most nodes once per page: a small cache is enough there)
    this.cache = new NodeCache(Math.max(1, options.cacheSize ?? (this.readonly ? 2_000 : 10_000)))
  }

  // ---- database -------------------------------------------------------------------------------

  private open() {
    if (this.env) return
    if (!this.readonly) fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const env = open({
      path: this.file,
      readOnly: this.readonly,
      // a cache: losing the last writes on a power failure only means rebuilding it
      ...(this.readonly ? {} : { noSync: true }),
      compression: false,
      maxDbs: 4,
    })
    this.env = env
    // (nodes are encoded by the store: the same codec as little-gatsby's own datastores)
    this.nodes = env.openDB<Buffer, string>("nodes", { encoding: "binary", cache: false })
    const indexOptions = { encoder: { useRecords: false }, cache: false }
    this.index = env.openDB<IndexRow, number>("index", indexOptions)
    this.meta = env.openDB<number | Structures, string>("meta", {})
    this.codec = this.createCodec(this.storedStructures())
    if (this.readonly) return
    // another format version: start over
    if (this.meta.get("version") !== SCHEMA_VERSION) {
      this.clearDatabases()
      this.meta.removeSync("structures")
      this.codec = this.createCodec([])
      this.meta.putSync("version", SCHEMA_VERSION)
    } else if (!this.restoring) {
      // only load() restores nodes – a store opened without it starts empty (like every datastore)
      this.clearDatabases()
    }
  }

  private createCodec(structures: Structures) {
    this.structures = sharedStructures(structures)
    const codec = new Packr({
      ...NODE_CODEC,
      // Stored structures reach msgpackr only through getStructures: it marks the structures it
      // loads that way (e.g. two-byte record ids from the 33rd structure on), not those passed as
      // the `structures` option. A query worker reads them again (the main thread may have added
      // some); the writer returns a copy of its list (msgpackr marks the array it merges).
      getStructures: () => (this.readonly ? this.storedStructures() : [...this.structures]),
      saveStructures: (s: Structures) => {
        if (this.readonly) return false
        this.structures = sharedStructures(s)
        this.structuresChanged = true
        return true
      },
    })
    // (loads the stored structures now: a decode that has to load them continues with a plain
    // Uint8Array copy of its input, and would return that node's Buffers as Uint8Arrays)
    codec.pack(null)
    return codec
  }

  private storedStructures(): Structures {
    const stored = this.meta?.get("structures")
    return Array.isArray(stored) ? sharedStructures(stored) : []
  }

  private decode(data: Uint8Array): Node {
    // (a Buffer view: the codec decodes binary values as copies of its input's type, Buffers like
    // in the other stores)
    const buffer = Buffer.isBuffer(data)
      ? data
      : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
    return this.codec.unpack(buffer) as Node
  }

  private pendingNode(pending: Pending): Node | undefined {
    if (pending.data === null) return undefined
    if (pending.node) return pending.node
    // (a changed working copy: encoded now, the flush writes these bytes unless it changes again)
    pending.data ??= this.encodeWork(pending.work!)
    return (pending.node = this.decode(pending.data))
  }

  private encodeWork(work: Node): Buffer {
    try {
      return this.pendingBytes.add(this.codec.pack(work, RESET_BUFFER_MODE))
    } catch (e) {
      throw new Error(
        `The lmdb datastore could not serialize node "${work.id}" (${work.internal.type}): ${(e as Error).message}`,
        { cause: e },
      )
    }
  }

  private clearDatabases() {
    this.nodes.clearSync()
    this.index.clearSync()
    this.meta.removeSync("clean")
    this.dirty = true
  }

  /** writes buffered changes in one transaction */
  private flush() {
    if (!this.pending.size || this.readonly) return
    this.open()
    // working copies changed since they were encoded
    for (const pending of this.pending.values())
      if (pending.data === undefined) pending.data = this.encodeWork(pending.work!)
    this.markDirty()
    try {
      this.env!.transactionSync(() => {
        // the record structures the nodes use, in the same transaction
        if (this.structuresChanged)
          this.meta.putSync(
            "structures",
            this.structures.map((s) => (Array.isArray(s) ? [...s] : s)),
          )
        for (const [id, { data, row, stored }] of this.pending) {
          const key = keyOf(id)
          if (data && row) {
            const { seq } = this.entries.get(id)!
            if (stored !== undefined && stored !== seq) this.index.removeSync(stored)
            this.nodes.putSync(key, data)
            this.index.putSync(seq, row)
          } else {
            this.nodes.removeSync(key)
            if (stored !== undefined) this.index.removeSync(stored)
          }
        }
      })
    } catch (e) {
      // (the transaction was rolled back: the writes stay buffered)
      throw new Error(`The lmdb datastore could not write nodes: ${(e as Error).message}`, {
        cause: e,
      })
    }
    // (after the commit: a rolled back transaction keeps the writes and the structures buffered)
    this.structuresChanged = false
    // later reads get what was written, like a query worker would (mutating a node without
    // setting it again does not change the stored node)
    for (const id of this.pending.keys()) this.cache.delete(id)
    this.pending.clear()
    this.pendingBytes.clear()
  }

  /** before the first write after load()/persist(): the database is no longer a complete state */
  private markDirty() {
    if (this.dirty || this.readonly) return
    this.meta.putSync("clean", 0)
    // (after the write: a failed one is tried again with the next write)
    this.dirty = true
  }

  private idsOf(type: string): Set<string> {
    let ids = this.byType.get(type)
    if (!ids) {
      ids = new Set()
      this.byType.set(type, ids)
    }
    return ids
  }

  private read(id: string): Node | undefined {
    this.open()
    // lmdb-js's reusable read buffer, decoded right away: the codec copies what it keeps (strings,
    // binary values with copyBuffers)
    const data = this.nodes.getBinaryFast(keyOf(id))
    return data ? this.decode(data) : undefined
  }

  /** the store's working copy of a node, changed in place by actions (see little-gatsby's DataStore) */
  getNodeForUpdate(id: string): Node | undefined {
    if (this.readonly || id == null) return undefined
    this.open()
    let pending = this.pending.get(id)
    if (pending?.data === null) return undefined
    if (!pending?.work) {
      if (pending) pending.work = this.decode(pending.data!)
      else {
        const entry = this.entries.get(id)
        // (decoded again: the cached object is the readers')
        const work = entry && this.read(id)
        if (!entry || !work) return undefined
        const row: IndexRow = [id, entry.type, entry.parent, entry.digest, counterOf(work)]
        pending = { data: undefined, row, stored: entry.seq, work }
        this.pending.set(id, pending)
      }
    }
    // (changed in place from now on: the encoded bytes and the decoded copy are stale)
    pending.data = undefined
    pending.node = undefined
    return pending.work
  }

  peekNode(id: string): Node | undefined {
    const pending = this.pending.get(id)
    return pending ? pending.node : this.cache.peek(id)
  }

  // ---- DataStore ---------------------------------------------------------------------------------

  getNode(id: string): Node | undefined {
    if (id == null) return undefined
    const pending = this.pending.get(id)
    if (pending) return this.pendingNode(pending)
    const cached = this.cache.get(id)
    if (cached) return cached
    if (!this.entries.has(id)) return undefined
    const node = this.read(id)
    if (node) this.cache.set(id, node)
    return node
  }

  /** batched lookup (keeps the order of `ids`, undefined for missing nodes) */
  getNodesByIds(
    ids: readonly string[],
    options: { cache?: boolean } = {},
  ): Array<Node | undefined> {
    if (options.cache !== false) return ids.map((id) => this.getNode(id))
    // without filling the cache (e.g. a lazy node list a plugin keeps)
    return ids.map((id) => {
      const pending = this.pending.get(id)
      if (pending) return this.pendingNode(pending)
      return this.entries.has(id) ? (this.cache.peek(id) ?? this.read(id)) : undefined
    })
  }

  getTypes(): string[] {
    return [...this.byType].filter(([, ids]) => ids.size > 0).map(([type]) => type)
  }

  countNodes(typeName?: string): number {
    if (!typeName) return this.entries.size
    return this.byType.get(typeName)?.size ?? 0
  }

  /** type of a node without loading it */
  getNodeType(id: string): string | undefined {
    return this.entries.get(id)?.type
  }

  /** parent id of a node without loading it */
  getNodeParent(id: string): string | null | undefined {
    return this.entries.get(id)?.parent
  }

  /** `internal.contentDigest` of a node without loading it */
  getNodeDigest(id: string): string | undefined {
    return this.entries.get(id)?.digest ?? undefined
  }

  /** highest `internal.counter` of all nodes, without loading nodes */
  getMaxNodeCounter(): number {
    return this.maxCounter
  }

  /** node ids of a type in insertion order, without loading nodes */
  getNodeIdsByType(typeName: string): string[] {
    return [...(this.byType.get(typeName) ?? [])]
  }

  /**
   * Nodes (all or of one type) in insertion order. Cached nodes are returned as they are; scanned
   * nodes are not put into the cache, so one scan over 200k nodes does not evict the recently used
   * ones.
   */
  private *scan(typeName?: string): Generator<Node> {
    this.flush()
    const ids = typeName === undefined ? this.entries.keys() : this.byType.get(typeName)
    if (!ids) return
    for (const id of ids) {
      // (resolved at every step: nodes may change while a scan waits, e.g. for async resolvers)
      const pending = this.pending.get(id)
      if (pending) {
        const node = this.pendingNode(pending)
        if (node) yield node
        continue
      }
      const node = this.cache.peek(id) ?? this.read(id)
      if (node) yield node
    }
  }

  getNodes(): Node[] {
    return [...this.scan()]
  }
  getNodesByType(typeName: string): Node[] {
    return [...this.scan(typeName)]
  }
  iterateNodes(): Iterable<Node> {
    return this.scan()
  }
  iterateNodesByType(typeName: string): Iterable<Node> {
    return this.scan(typeName)
  }

  setNode(node: Node, oldNode?: Node): void {
    if (this.readonly) throw new Error("The lmdb datastore is read-only in worker threads")
    const current = this.pending.get(node.id)
    const known = this.entries.get(node.id)
    if (
      current?.work === node &&
      known?.type === node.internal.type &&
      (!oldNode || oldNode.id === node.id)
    ) {
      // the store's working copy, changed in place: encoded when the writes are stored
      current.data = undefined
      current.node = undefined
      const parent = parentOf(node)
      if (known.parent !== parent) known.parent = parent
      const digest = digestOf(node)
      if (known.digest !== digest) known.digest = digest
      const counter = counterOf(node)
      if (counter !== null && counter > this.maxCounter) this.maxCounter = counter
      current.row = [node.id, known.type, known.parent, known.digest, counter]
      return
    }
    // (opening the database restores the record structures the codec encodes with)
    this.open()
    // (encoded first: a node the codec can't encode changes nothing; copied right away: the
    // output buffer is msgpackr's, shared by all its codecs)
    let data: Buffer
    try {
      data = this.pendingBytes.add(this.codec.pack(node, RESET_BUFFER_MODE))
    } catch (e) {
      throw new Error(
        `The lmdb datastore could not serialize node "${node.id}" (${node.internal.type}): ${(e as Error).message}`,
        { cause: e },
      )
    }
    // (the deletes don't write the batch: the copied bytes stay valid until the node is pending)
    if (oldNode && oldNode.id !== node.id) this.remove(oldNode.id)
    const { id } = node
    const type = node.internal.type
    let entry = this.entries.get(id)
    // a new type: written as a new node (the end of the insertion order, like after a delete)
    if (entry && entry.type !== type) {
      this.remove(id)
      entry = undefined
    }
    const stored = this.pending.has(id) ? this.pending.get(id)!.stored : entry?.seq
    if (entry) {
      // (a string only when it changed: strings of a decoded node can be slices that keep a larger
      // string alive)
      const parent = parentOf(node)
      if (entry.parent !== parent) entry.parent = parent
      const digest = digestOf(node)
      if (entry.digest !== digest) entry.digest = digest
    } else {
      entry = { type, parent: parentOf(node), digest: digestOf(node), seq: ++this.seq }
      this.entries.set(id, entry)
      this.idsOf(type).add(id)
    }
    const counter = counterOf(node)
    if (counter !== null && counter > this.maxCounter) this.maxCounter = counter
    const row: IndexRow = [id, type, entry.parent, entry.digest, counter]
    this.pending.set(id, { data, row, stored })
    if (this.pending.size >= FLUSH_EVERY || this.pendingBytes.full) this.flush()
  }

  deleteNode(node: Node): void {
    if (this.readonly) throw new Error("The lmdb datastore is read-only in worker threads")
    this.remove(node.id)
    if (this.pending.size >= FLUSH_EVERY) this.flush()
  }

  /** deletes a node without writing the batch (setNode() writes it when it is full) */
  private remove(id: string) {
    const entry = this.entries.get(id)
    if (!entry) return
    this.byType.get(entry.type)?.delete(id)
    this.entries.delete(id)
    this.cache.delete(id)
    const stored = this.pending.has(id) ? this.pending.get(id)!.stored : entry.seq
    // (a node that never reached the database has nothing to delete)
    if (stored === undefined) this.pending.delete(id)
    else this.pending.set(id, { data: null, stored })
  }

  async ready(): Promise<void> {
    this.flush()
  }

  /** drops decoded nodes kept for reuse (memory pressure in query workers) */
  trimCache(): void {
    this.cache.clear()
  }

  clear(): void {
    this.pending.clear()
    this.pendingBytes.clear()
    this.cache.clear()
    this.entries.clear()
    this.byType.clear()
    this.seq = 0
    this.maxCounter = 0
    if (!this.readonly) {
      this.open()
      this.clearDatabases()
    }
  }

  /** opens the database and reads the index. Returns true when nodes were restored. */
  async load(): Promise<boolean> {
    if (this.readonly && !fs.existsSync(this.file)) return false
    if (!this.env) {
      this.restoring = true
      try {
        this.open()
      } finally {
        this.restoring = false
      }
    }
    // worker threads: only a database of this version
    if (this.readonly && this.meta.get("version") !== SCHEMA_VERSION) return false
    // a run that did not finish (crash, Ctrl+C while sourcing) left a partial state: restoring it
    // would only touch nodes whose derived nodes were never created
    if (!this.readonly && this.meta.get("clean") !== 1) {
      this.clear()
      return false
    }
    this.pending.clear()
    this.pendingBytes.clear()
    this.cache.clear()
    this.entries.clear()
    this.byType.clear()
    this.seq = 0
    this.maxCounter = 0
    for (const { key: seq, value } of this.index.getRange()) {
      const [id, type, parent, digest, counter] = value
      this.entries.set(id, { type, parent, digest: this.readonly ? null : digest, seq })
      this.idsOf(type).add(id)
      if (seq > this.seq) this.seq = seq
      if (counter !== null && counter > this.maxCounter) this.maxCounter = counter
    }
    this.dirty = false
    return this.entries.size > 0
  }

  /** writes everything, so query workers see all nodes */
  async persist(): Promise<void> {
    if (this.readonly) return
    this.flush()
    this.open()
    this.meta.putSync("clean", 1)
    this.dirty = false
  }

  /** closes the database (flushes first) */
  async close(): Promise<void> {
    if (!this.env) return
    this.flush()
    const env = this.env
    this.env = undefined
    // (a database closed without persist() stays marked as not clean)
    this.dirty = false
    await env.close()
  }
}

/**
 * The datastore factory for gatsby-config:
 *
 * ```ts
 * import { lmdbDataStore } from "little-gatsby-datastore-lmdb"
 * export default { datastore: lmdbDataStore() }
 * ```
 */
export function lmdbDataStore(options: LmdbDataStoreOptions = {}) {
  return ({ cacheDir }: { cacheDir: string }) => new LmdbDataStore({ ...options, cacheDir })
}

export default lmdbDataStore
