import fs from "node:fs"
import path from "node:path"
import { isMainThread } from "node:worker_threads"
import { Packr, RESET_BUFFER_MODE } from "msgpackr"
import { LruCache } from "./lru"
import { openDatabase, type Database, type Statement } from "./sqlite"

/**
 * A disk-backed, lazy node datastore for goatly (`datastore` in gatsby-config).
 *
 * Nodes live in a SQLite database (the runtime's built-in SQLite: `node:sqlite` / `bun:sqlite`),
 * only recently used nodes are kept deserialized in memory. Query workers open the same database
 * read-only instead of loading a copy of all nodes, so memory stays bounded for 100k+ page sites.
 */

/** Gatsby node (structural – no dependency on goatly's types at runtime) */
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

export interface SqliteDataStoreOptions {
  /** database file (default: `<cacheDir>/data/nodes.sqlite`) */
  file?: string
  /** deserialized nodes kept in memory per thread (default: 10,000; 2,000 in query workers) */
  cacheSize?: number
  /**
   * about the most bytes of nodes kept deserialized per thread, counted as their encoded size
   * (default: 256 MB; 64 MB in query workers)
   */
  cacheBytes?: number
  /** SQLite page cache per connection in MB (default: 64) */
  sqliteCacheMb?: number
}

const SCHEMA_VERSION = 6
const FLUSH_EVERY = 1000
/**
 * How nodes are encoded: the same msgpackr options as goatly's own datastores
 * (`src/node/datastore/codec.ts` there), so a node has the same values whichever store holds it.
 * Structured clone keeps plain data, Map, Set, Date, RegExp, Error, BigInt, typed arrays and
 * cycles; a class instance with a `toJSON()` method (e.g. a `URL`) is stored as what it returns;
 * decoded Buffers are copies. The format does not depend on the runtime.
 */
const NODE_CODEC = { structuredClone: true, maxSharedStructures: 8160, copyBuffers: true } as const
/**
 * The shared structures of a structures list (msgpackr also puts a node's own record definitions
 * after them, from index `maxSharedStructures` on): what the store saves and loads.
 */
/** encoded rows `getRawNode` keeps */
const RAW_RECENT = 64
const sharedStructures = (structures: Structures): Structures =>
  structures.slice(0, Math.min(structures.length, NODE_CODEC.maxSharedStructures))
/** encodes the record structures for the meta table */
const structuresCodec = new Packr({ useRecords: false })
/** msgpackr's record structures */
type Structures = {}[]
const PENDING_BYTES = 1024 * 1024
/**
 * The encoded nodes of writes that are not stored yet, back to back in a buffer that is reused for
 * every batch (like goatly's own stores, `src/node/datastore/codec.ts` there): `add()` copies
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

/** bound parameters per `IN (...)` lookup */
const LOOKUP_CHUNK = 500

/**
 * A write that is not in the database yet: the node as it was encoded when it was set (changing
 * the object passed to `setNode()` afterwards does not change it, as in every datastore), `null`
 * for a deleted node. `node` is decoded on the first read. `recreate`: deleted or retyped before:
 * written as a new row (insertion order like the other datastores).
 */
type Pending = {
  /**
   * (a view of the store's `PendingBytes`, valid until the batch is written); undefined: `work`
   * changed since it was encoded
   */
  data: Buffer | null | undefined
  type: string
  parent: string | null
  counter: number | null
  digest: string | null
  recreate?: boolean
  node?: Node
  /** the store's working copy (`getNodeForUpdate()`), changed in place by actions */
  work?: Node
}

const counterOf = (node: Node) =>
  typeof node.internal.counter === "number" ? node.internal.counter : null
const digestOf = (node: Node) =>
  typeof node.internal.contentDigest === "string" ? node.internal.contentDigest : null

export class SqliteDataStore {
  readonly name = "sqlite"
  /** query workers open the database instead of loading a copy of all nodes */
  readonly sharedAcrossThreads = true
  /** nodes are deserialized on demand: object identity is not stable, mutated nodes have to be set again */
  readonly lazy = true

  private readonly file: string
  private readonly readonly: boolean
  private readonly options: SqliteDataStoreOptions
  private db: Database | undefined
  private statements:
    | {
        get: Statement
        upsert: Statement
        delete: Statement
        clear: Statement
        index: Statement
        lookup: Statement
      }
    | undefined
  private readonly cache: LruCache<string, Node>
  /** type → ids in insertion order, id → type, id → parent id (the whole index is small) */
  private readonly byType = new Map<string, Set<string>>()
  private readonly typeOf = new Map<string, string>()
  private readonly parentOf = new Map<string, string>()
  /** id → contentDigest: createNode/createPage detect unchanged nodes without loading them */
  private readonly digestOf = new Map<string, string>()
  /** writes not in the database yet (null: deleted) */
  private readonly pending = new Map<string, Pending>()
  /** the encoded nodes of the pending writes (cleared with them) */
  private readonly pendingBytes = new PendingBytes()
  /** set while load() opens the database (the nodes are kept) */
  private restoring = false
  /** highest `internal.counter` written (restored by load()) */
  private maxCounter = 0
  /** the database was changed since the last persist() (it is not marked clean) */
  private dirty = false
  /** encoded rows read last (`getRawNode`), dropped on any write */
  private readonly rawRecent = new Map<string, Uint8Array>()
  /** msgpackr's shared record structures (kept in the meta table) */
  private structures: Structures = []
  private structuresChanged = false
  private codec = this.createCodec([])

  constructor(options: SqliteDataStoreOptions & { cacheDir?: string } = {}) {
    this.options = options
    this.file = options.file ?? path.join(options.cacheDir ?? ".cache", "data", "nodes.sqlite")
    this.readonly = !isMainThread
    // (query workers read most nodes once per page: a small cache is enough there)
    this.cache = new LruCache(
      Math.max(1, options.cacheSize ?? (this.readonly ? 2_000 : 10_000)),
      options.cacheBytes ?? (this.readonly ? 64 : 256) * 1024 * 1024,
    )
  }

  // ---- database -------------------------------------------------------------------------------

  private open() {
    if (this.db) return this.db
    if (!this.readonly) fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const db = openDatabase(this.file, { readonly: this.readonly })
    const cacheKb = Math.round((this.options.sqliteCacheMb ?? 64) * 1024)
    db.exec(`PRAGMA cache_size = -${cacheKb}`)
    db.exec("PRAGMA temp_store = MEMORY")
    db.exec("PRAGMA mmap_size = 268435456")
    if (!this.readonly) {
      db.exec("PRAGMA page_size = 8192")
      // a cache: losing the last writes on a power failure only means rebuilding it (set before
      // journal_mode: switching a new database to WAL fsyncs with the default synchronous = FULL)
      db.exec("PRAGMA synchronous = OFF")
      db.exec("PRAGMA journal_mode = WAL")
      db.exec(
        "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID",
      )
      // another schema version: start over
      const meta = readMeta(db)
      const compatible = isCompatible(meta) && hasColumns(db)
      if (!compatible) {
        db.exec("DROP TABLE IF EXISTS nodes")
        db.exec("DELETE FROM meta WHERE key = 'structures'")
      }
      this.codec = this.createCodec(compatible ? decodeStructures(meta.structures) : [])
      db.exec(
        // (AUTOINCREMENT: a seq is never used again, so a scan can go on with the rows after the
        // last one it saw)
        "CREATE TABLE IF NOT EXISTS nodes (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, type TEXT NOT NULL, parent TEXT, counter INTEGER, digest TEXT, data BLOB NOT NULL)",
      )
      db.exec("CREATE INDEX IF NOT EXISTS nodes_type ON nodes (type, seq)")
      // only load() restores nodes – a store opened without it starts empty (like every datastore)
      if (compatible && !this.restoring) db.exec("DELETE FROM nodes")
      setMeta(db, "version", String(SCHEMA_VERSION))
    } else {
      db.exec("PRAGMA query_only = ON")
      this.codec = this.createCodec(decodeStructures(readMeta(db).structures))
    }
    this.db = db
    this.statements = {
      get: db.prepare("SELECT data FROM nodes WHERE id = ?"),
      upsert: this.readonly
        ? (undefined as unknown as Statement)
        : db.prepare(
            "INSERT INTO nodes (id, type, parent, counter, digest, data) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET type = excluded.type, parent = excluded.parent, counter = excluded.counter, digest = excluded.digest, data = excluded.data",
          ),
      delete: this.readonly
        ? (undefined as unknown as Statement)
        : db.prepare("DELETE FROM nodes WHERE id = ?"),
      clear: this.readonly ? (undefined as unknown as Statement) : db.prepare("DELETE FROM nodes"),
      index: db.prepare("SELECT id, type, parent, counter, digest FROM nodes ORDER BY seq"),
      lookup: db.prepare(
        `SELECT id, data FROM nodes WHERE id IN (${Array.from({ length: LOOKUP_CHUNK }, () => "?").join(",")})`,
      ),
    }
    return db
  }

  private get stmt() {
    this.open()
    return this.statements!
  }

  private createCodec(structures: Structures) {
    this.structures = sharedStructures(structures)
    const codec = new Packr({
      ...NODE_CODEC,
      // Stored structures reach msgpackr only through getStructures: it marks the structures it
      // loads that way (e.g. two-byte record ids from the 33rd structure on), not those passed as
      // the `structures` option. A query worker reads them again (the main thread may have added
      // some); the writer returns a copy of its list (msgpackr marks the array it merges).
      getStructures: () =>
        this.readonly && this.db
          ? sharedStructures(decodeStructures(readMeta(this.db).structures))
          : [...this.structures],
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

  private decode(data: Uint8Array): Node {
    // (a Buffer view: the codec decodes binary values as copies of its input's type, Buffers like
    // in the other stores)
    const buffer = Buffer.isBuffer(data)
      ? data
      : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
    return this.codec.unpack(buffer) as Node
  }

  /** writes buffered changes in one transaction */
  private flush() {
    if (!this.pending.size || this.readonly) return
    // (rows change)
    this.rawRecent.clear()
    // working copies changed since they were encoded
    for (const pending of this.pending.values())
      if (pending.data === undefined) pending.data = this.encodeWork(pending.work!)
    const db = this.open()
    this.markDirty()
    const { upsert, delete: del } = this.stmt
    db.exec("BEGIN")
    try {
      // the record structures the rows use, in the same transaction
      if (this.structuresChanged) setMeta(db, "structures", encodeStructures(this.structures))
      // a new row (seq) for recreated nodes: scans keep the order of the type index
      for (const [id, { data, recreate }] of this.pending) if (data && recreate) del.run(id)
      // (the nodes were encoded by setNode())
      for (const [id, { data, type, parent, counter, digest }] of this.pending) {
        if (data) upsert.run(id, type, parent, counter, digest, data)
        else del.run(id)
      }
      db.exec("COMMIT")
    } catch (e) {
      try {
        db.exec("ROLLBACK")
      } catch {}
      // (the writes and the structures stay buffered)
      throw e
    }
    this.structuresChanged = false
    // later reads get what was written, like a query worker would
    for (const id of this.pending.keys()) this.cache.delete(id)
    this.pending.clear()
    this.pendingBytes.clear()
  }

  private index(id: string, type: string, parent: string | null | undefined) {
    // (a string only when it changed: strings of a decoded node can be slices that keep a larger
    // string alive)
    if (!parent) this.parentOf.delete(id)
    else if (this.parentOf.get(id) !== parent) this.parentOf.set(id, parent)
    const previous = this.typeOf.get(id)
    if (previous === type) return
    if (previous !== undefined) this.byType.get(previous)?.delete(id)
    this.typeOf.set(id, type)
    let ids = this.byType.get(type)
    if (!ids) {
      ids = new Set()
      this.byType.set(type, ids)
    }
    ids.add(id)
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
        `The sqlite datastore could not serialize node "${work.id}" (${work.internal.type}): ${(e as Error).message}`,
        { cause: e },
      )
    }
  }

  /** the store's working copy of a node, changed in place by actions (see goatly's DataStore) */
  getNodeForUpdate(id: string): Node | undefined {
    if (this.readonly || id == null) return undefined
    this.open()
    let pending = this.pending.get(id)
    if (pending?.data === null) return undefined
    if (!pending?.work) {
      if (pending) pending.work = this.decode(pending.data!)
      else {
        const type = this.typeOf.get(id)
        const row = type === undefined ? undefined : this.stmt.get.get(id)
        if (!row) return undefined
        // (decoded again: the cached object is the readers')
        const work = this.decode(row.data)
        pending = {
          data: undefined,
          type: type!,
          parent: this.parentOf.get(id) ?? null,
          counter: counterOf(work),
          digest: digestOf(work),
          work,
        }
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
    if (!this.typeOf.has(id)) return undefined
    const row = this.stmt.get.get(id)
    if (!row) return undefined
    const node = this.decode(row.data)
    this.cache.set(id, node, row.data.byteLength)
    return node
  }

  /** batched lookup (keeps the order of `ids`, undefined for missing nodes) */
  getNodesByIds(
    ids: readonly string[],
    options: { cache?: boolean } = {},
  ): Array<Node | undefined> {
    const cache = options.cache !== false
    const result: Array<Node | undefined> = Array.from({ length: ids.length })
    const missing: number[] = []
    ids.forEach((id, i) => {
      const pending = this.pending.get(id)
      if (pending) result[i] = this.pendingNode(pending)
      else {
        const cached = this.cache.get(id)
        if (cached) result[i] = cached
        else if (this.typeOf.has(id)) missing.push(i)
      }
    })
    const db = this.open()
    for (let start = 0; start < missing.length; start += LOOKUP_CHUNK) {
      const chunk = missing.slice(start, start + LOOKUP_CHUNK)
      const params = chunk.map((i) => ids[i])
      const rows =
        chunk.length === LOOKUP_CHUNK
          ? this.stmt.lookup.all(...params)
          : db
              .prepare(`SELECT id, data FROM nodes WHERE id IN (${chunk.map(() => "?").join(",")})`)
              .all(...params)
      const byId = new Map<string, Uint8Array>(rows.map((r: any) => [r.id, r.data]))
      for (const i of chunk) {
        const data = byId.get(ids[i]!)
        if (!data) continue
        const node = this.decode(data)
        if (cache) this.cache.set(ids[i]!, node, data.byteLength)
        result[i] = node
      }
    }
    return result
  }

  getTypes(): string[] {
    return [...this.byType].filter(([, ids]) => ids.size > 0).map(([type]) => type)
  }

  countNodes(typeName?: string): number {
    if (!typeName) return this.typeOf.size
    return this.byType.get(typeName)?.size ?? 0
  }

  /** type of a node without loading it */
  getNodeType(id: string): string | undefined {
    return this.typeOf.get(id)
  }

  /** parent id of a node without loading it */
  getNodeParent(id: string): string | null | undefined {
    if (!this.typeOf.has(id)) return undefined
    return this.parentOf.get(id) ?? null
  }

  /** `internal.contentDigest` of a node – without deserializing it */
  getNodeDigest(id: string): string | undefined {
    return this.digestOf.get(id)
  }

  /** highest `internal.counter` of all nodes – without deserializing nodes */
  getMaxNodeCounter(): number {
    return this.maxCounter
  }

  /** node ids of a type in insertion order – without deserializing nodes */
  getNodeIdsByType(typeName: string): string[] {
    return [...(this.byType.get(typeName) ?? [])]
  }

  /**
   * Scans nodes (all or of one type) in insertion order. Nodes found in the cache (or pending
   * writes) are returned as they are; scanned nodes are not put into the cache, so one scan
   * over 200k nodes does not evict the recently used ones.
   */
  private *scan(typeName?: string): Generator<Node> {
    this.flush()
    if (typeName !== undefined && !this.byType.get(typeName)?.size) return
    // a statement per scan: scans may interleave (async resolvers between nodes), and running a
    // statement again resets the cursor of a running iteration
    const db = this.open()
    // Nodes set while the scan waits (new, re-created or retyped ones) get a higher seq: after the
    // rows it started with, the scan goes on with those, like the other stores.
    let after = -1
    for (;;) {
      const rows =
        typeName === undefined
          ? db.prepare("SELECT seq, id, data FROM nodes WHERE seq > ? ORDER BY seq").iterate(after)
          : db
              .prepare("SELECT seq, id, data FROM nodes WHERE type = ? AND seq > ? ORDER BY seq")
              .iterate(typeName, after)
      let found = false
      for (const row of rows) {
        found = true
        after = Number(row.seq)
        // (resolved at every step: nodes may change while a scan waits, e.g. for async resolvers)
        const pending = this.pending.get(row.id)
        if (pending) {
          // (a node re-created meanwhile comes at the end)
          if (pending.recreate) continue
          const node = this.pendingNode(pending)
          if (node && (typeName === undefined || pending.type === typeName)) yield node
          continue
        }
        const type = this.typeOf.get(row.id)
        if (type === undefined || (typeName !== undefined && type !== typeName)) continue
        yield this.cache.peek(row.id) ?? this.decode(row.data)
      }
      if (!found) return
      // (writes made meanwhile get their rows)
      this.flush()
    }
  }

  // ---- encoded nodes, for goatly's engine (which decodes them itself) ---------------------------

  /** the shared record structures the encoded nodes use (a new array when they change) */
  getNodeStructures(): readonly unknown[] {
    this.open()
    return this.structures
  }

  /** a node's encoded bytes (`NODE_CODEC`): a view valid until the store's next read or write */
  getRawNode(id: string): Uint8Array | undefined {
    if (id == null) return undefined
    const pending = this.pending.get(id)
    if (pending) {
      if (pending.data === null) return undefined
      return (pending.data ??= this.encodeWork(pending.work!))
    }
    if (!this.typeOf.has(id)) return undefined
    // (the engine reads a node slim, then whole when a query reads a left-out field: soon after)
    const recent = this.rawRecent.get(id)
    if (recent) return recent
    const data = this.stmt.get.get(id)?.data
    if (data) {
      if (this.rawRecent.size >= RAW_RECENT)
        this.rawRecent.delete(this.rawRecent.keys().next().value!)
      this.rawRecent.set(id, data)
    }
    return data
  }

  /** `[id, encoded bytes]` of the nodes of a type, in insertion order (as `iterateNodesByType`) */
  *iterateRawNodesByType(typeName: string): Generator<[string, Uint8Array]> {
    this.flush()
    if (!this.byType.get(typeName)?.size) return
    const db = this.open()
    let after = -1
    for (;;) {
      const rows = db
        .prepare("SELECT seq, id, data FROM nodes WHERE type = ? AND seq > ? ORDER BY seq")
        .iterate(typeName, after)
      let found = false
      for (const row of rows) {
        found = true
        after = Number(row.seq)
        const pending = this.pending.get(row.id)
        if (pending) {
          if (pending.recreate || pending.data === null || pending.type !== typeName) continue
          yield [row.id, (pending.data ??= this.encodeWork(pending.work!))]
          continue
        }
        if (this.typeOf.get(row.id) !== typeName) continue
        yield [row.id, row.data]
      }
      if (!found) return
      this.flush()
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
    if (this.readonly) throw new Error("The sqlite datastore is read-only in worker threads")
    const type = node.internal.type
    const current = this.pending.get(node.id)
    if (current?.work === node && current.type === type && (!oldNode || oldNode.id === node.id)) {
      // the store's working copy, changed in place: encoded when the writes are stored
      current.data = undefined
      current.node = undefined
      current.parent = typeof node.parent === "string" && node.parent ? node.parent : null
      this.index(node.id, type, current.parent)
      current.counter = counterOf(node)
      if (current.counter !== null && current.counter > this.maxCounter)
        this.maxCounter = current.counter
      current.digest = digestOf(node)
      if (current.digest === null) this.digestOf.delete(node.id)
      else if (this.digestOf.get(node.id) !== current.digest)
        this.digestOf.set(node.id, current.digest)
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
        `The sqlite datastore could not serialize node "${node.id}" (${type}): ${(e as Error).message}`,
        { cause: e },
      )
    }
    // (the delete doesn't write the batch: the copied bytes stay valid until the node is pending)
    if (oldNode && oldNode.id !== node.id) this.remove(oldNode.id)
    const parent = typeof node.parent === "string" && node.parent ? node.parent : null
    const previous = this.pending.get(node.id)
    const previousType = this.typeOf.get(node.id)
    // this call re-creates the node (deleted or another type before): it moves to the end
    const moved = previous?.data === null || (previousType !== undefined && previousType !== type)
    const recreate = previous?.recreate || moved
    this.index(node.id, type, parent)
    const counter = counterOf(node)
    if (counter !== null && counter > this.maxCounter) this.maxCounter = counter
    const digest = digestOf(node)
    if (digest === null) this.digestOf.delete(node.id)
    else if (this.digestOf.get(node.id) !== digest) this.digestOf.set(node.id, digest)
    // (a recreated node is written after the nodes set before it, like in the other stores)
    if (moved) this.pending.delete(node.id)
    this.pending.set(node.id, {
      data,
      type,
      parent,
      counter,
      digest,
      ...(recreate && { recreate }),
    })
    this.cache.delete(node.id)
    if (this.pending.size >= FLUSH_EVERY || this.pendingBytes.full) this.flush()
  }

  deleteNode(node: Node): void {
    if (this.readonly) throw new Error("The sqlite datastore is read-only in worker threads")
    this.remove(node.id)
    if (this.pending.size >= FLUSH_EVERY) this.flush()
  }

  /** deletes a node without writing the batch (setNode() writes it when it is full) */
  private remove(id: string) {
    const type = this.typeOf.get(id)
    if (type === undefined) return
    this.byType.get(type)?.delete(id)
    this.typeOf.delete(id)
    this.parentOf.delete(id)
    this.digestOf.delete(id)
    this.cache.delete(id)
    this.pending.set(id, { data: null, type, parent: null, counter: null, digest: null })
  }

  async ready(): Promise<void> {
    this.flush()
  }

  /** drops decoded nodes kept for reuse (memory pressure in query workers) */
  trimCache(): void {
    this.cache.clear()
  }

  clear(): void {
    this.rawRecent.clear()
    this.pending.clear()
    this.pendingBytes.clear()
    this.cache.clear()
    this.byType.clear()
    this.typeOf.clear()
    this.parentOf.clear()
    this.digestOf.clear()
    this.maxCounter = 0
    if (!this.readonly) {
      this.markDirty()
      this.stmt.clear.run()
    }
  }

  /** before the first write after load()/persist(): the database is no longer a complete state */
  private markDirty() {
    if (this.dirty || this.readonly) return
    setMeta(this.open(), "clean", "0")
    // (after the write: a failed one is tried again with the next write)
    this.dirty = true
  }

  /** opens the database and reads the indexes. Returns true when nodes were restored. */
  async load(): Promise<boolean> {
    if (this.readonly && !fs.existsSync(this.file)) return false
    if (!this.db) {
      this.restoring = true
      try {
        this.open()
      } finally {
        this.restoring = false
      }
    }
    // worker threads: only a database written by the same version
    if (this.readonly && !isCompatible(readMeta(this.db!))) return false
    // a run that did not finish (crash, Ctrl+C while sourcing) left a partial state: restoring it
    // would only touch nodes whose derived nodes were never created
    if (!this.readonly && readMeta(this.db!).clean !== "1") {
      this.clear()
      return false
    }
    this.byType.clear()
    this.typeOf.clear()
    this.parentOf.clear()
    this.digestOf.clear()
    this.maxCounter = 0
    for (const row of this.stmt.index.iterate()) {
      this.index(row.id, row.type, row.parent)
      const counter = row.counter === null ? 0 : Number(row.counter)
      if (counter > this.maxCounter) this.maxCounter = counter
      if (!this.readonly && typeof row.digest === "string") this.digestOf.set(row.id, row.digest)
    }
    return this.typeOf.size > 0
  }

  /** writes everything, so query workers (separate connections) see all nodes */
  async persist(): Promise<void> {
    if (this.readonly) return
    this.flush()
    const db = this.open()
    setMeta(db, "clean", "1")
    this.dirty = false
    try {
      db.exec("PRAGMA wal_checkpoint(PASSIVE)")
    } catch {}
  }

  /** closes the database (flushes first) */
  close() {
    if (!this.db) return
    this.flush()
    this.db.close()
    this.db = undefined
    this.statements = undefined
    // (a database closed without persist() stays marked as not clean)
    this.dirty = false
  }
}

function setMeta(db: Database, key: string, value: string) {
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value)
}

const COLUMNS = ["seq", "id", "type", "parent", "counter", "digest", "data"]

/** an existing nodes table has every column of this version (or there is none yet) */
function hasColumns(db: Database) {
  const names = new Set(
    db
      .prepare("PRAGMA table_info(nodes)")
      .all()
      .map((r: any) => r.name),
  )
  return names.size === 0 || COLUMNS.every((c) => names.has(c))
}

function readMeta(db: Database): Record<string, string> {
  try {
    return Object.fromEntries(
      db
        .prepare("SELECT key, value FROM meta")
        .all()
        .map((r: any) => [r.key, r.value]),
    )
  } catch {
    return {}
  }
}

function isCompatible(meta: Record<string, string>) {
  return meta.version === String(SCHEMA_VERSION)
}

function encodeStructures(structures: Structures) {
  return Buffer.from(structuresCodec.pack(structures)).toString("base64")
}

function decodeStructures(value: string | undefined): Structures {
  if (!value) return []
  return structuresCodec.unpack(Buffer.from(value, "base64")) as Structures
}

/**
 * The datastore factory for gatsby-config:
 *
 * ```ts
 * import { sqliteDataStore } from "@goatly/datastore-sqlite"
 * export default { datastore: sqliteDataStore() }
 * ```
 */
export function sqliteDataStore(options: SqliteDataStoreOptions = {}) {
  return ({ cacheDir }: { cacheDir: string }) => new SqliteDataStore({ ...options, cacheDir })
}

export default sqliteDataStore
