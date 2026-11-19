import fs from "node:fs"
import path from "node:path"
import { isMainThread } from "node:worker_threads"
import { Packr } from "msgpackr"
import { LruCache } from "./lru"
import { openDatabase, type Database, type Statement } from "./sqlite"

/**
 * A disk-backed, lazy node datastore for little-gatsby (`datastore` in gatsby-config).
 *
 * Nodes live in a SQLite database (the runtime's built-in SQLite: `node:sqlite` / `bun:sqlite`),
 * only recently used nodes are kept deserialized in memory. Query workers open the same database
 * read-only instead of loading a copy of all nodes, so memory stays bounded for 100k+ page sites.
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

export interface SqliteDataStoreOptions {
  /** database file (default: `<cacheDir>/data/nodes.sqlite`) */
  file?: string
  /** deserialized nodes kept in memory per thread (default: 10,000; 2,000 in query workers) */
  cacheSize?: number
  /** SQLite page cache per connection in MB (default: 64) */
  sqliteCacheMb?: number
}

const SCHEMA_VERSION = 5
const FLUSH_EVERY = 1000
/**
 * How nodes are encoded: the same msgpackr options as little-gatsby's own datastores
 * (`src/node/datastore/codec.ts` there), so a node has the same values whichever store holds it.
 * Structured clone keeps plain data, Map, Set, Date, RegExp, Error, BigInt, typed arrays and
 * cycles; an object with a `toJSON()` method is stored as what it returns; decoded Buffers are
 * copies. The format does not depend on the runtime.
 */
const NODE_CODEC = { structuredClone: true, maxSharedStructures: 8160, copyBuffers: true } as const
/** encodes the record structures for the meta table */
const structuresCodec = new Packr({ useRecords: false })
/** msgpackr's record structures */
type Structures = {}[]
/** bound parameters per `IN (...)` lookup */
const LOOKUP_CHUNK = 500

/**
 * A write that is not in the database yet: the node as it was encoded when it was set (changing
 * the object passed to `setNode()` afterwards does not change it, as in every datastore), `null`
 * for a deleted node. `node` is decoded on the first read. `recreate`: deleted or retyped before:
 * written as a new row (insertion order like the memory store).
 */
type Pending = {
  data: Buffer | null
  type: string
  parent: string | null
  counter: number | null
  digest: string | null
  recreate?: boolean
  node?: Node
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
  /** set while load() opens the database (the nodes are kept) */
  private restoring = false
  /** highest `internal.counter` written (restored by load()) */
  private maxCounter = 0
  /** the database was changed since the last persist() (it is not marked clean) */
  private dirty = false
  /** msgpackr's shared record structures (kept in the meta table) */
  private structures: Structures = []
  private structuresChanged = false
  private codec = this.createCodec([])

  constructor(options: SqliteDataStoreOptions & { cacheDir?: string } = {}) {
    this.options = options
    this.file = options.file ?? path.join(options.cacheDir ?? ".cache", "data", "nodes.sqlite")
    this.readonly = !isMainThread
    // (query workers read most nodes once per page: a small cache is enough there)
    this.cache = new LruCache(Math.max(1, options.cacheSize ?? (this.readonly ? 2_000 : 10_000)))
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
      db.exec("PRAGMA journal_mode = WAL")
      // a cache: losing the last writes on a power failure only means rebuilding it
      db.exec("PRAGMA synchronous = OFF")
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
        "CREATE TABLE IF NOT EXISTS nodes (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, type TEXT NOT NULL, parent TEXT, counter INTEGER, digest TEXT, data BLOB NOT NULL)",
      )
      db.exec("CREATE INDEX IF NOT EXISTS nodes_type ON nodes (type, seq)")
      // only load() restores nodes – a store opened without it starts empty (like the memory store)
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
    this.structures = structures
    return new Packr({
      ...NODE_CODEC,
      structures,
      // (a query worker reads structures again that were added after it opened the database)
      getStructures: () =>
        this.readonly && this.db ? decodeStructures(readMeta(this.db).structures) : this.structures,
      saveStructures: (s: Structures) => {
        if (this.readonly) return false
        this.structures = s
        this.structuresChanged = true
        return true
      },
    })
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
    const db = this.open()
    // (the nodes were encoded by setNode())
    const rows: Array<
      [string, string, string | null, number | null, string | null, Buffer | null]
    > = []
    const recreated: string[] = []
    for (const [id, { data, type, parent, counter, digest, recreate }] of this.pending) {
      if (data && recreate) recreated.push(id)
      rows.push(
        data ? [id, type, parent, counter, digest, data] : [id, type, parent, null, null, null],
      )
      // later reads get what was written, like a query worker would (mutating a node without
      // setting it again does not change the stored node)
      this.cache.delete(id)
    }
    this.pending.clear()
    this.markDirty()
    const { upsert, delete: del } = this.stmt
    db.exec("BEGIN")
    try {
      // the record structures the rows use, in the same transaction
      if (this.structuresChanged) {
        setMeta(db, "structures", encodeStructures(this.structures))
        this.structuresChanged = false
      }
      // a new row (seq) for recreated nodes: scans keep the order of the type index
      for (const id of recreated) del.run(id)
      for (const [id, type, parent, counter, digest, data] of rows) {
        if (data) upsert.run(id, type, parent, counter, digest, data)
        else del.run(id)
      }
      db.exec("COMMIT")
    } catch (e) {
      try {
        db.exec("ROLLBACK")
      } catch {}
      throw e
    }
  }

  private index(id: string, type: string, parent: string | null | undefined) {
    if (parent) this.parentOf.set(id, parent)
    else this.parentOf.delete(id)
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
    if (!pending.data) return undefined
    return (pending.node ??= this.decode(pending.data))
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
    this.cache.set(id, node)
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
        if (cache) this.cache.set(ids[i]!, node)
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
    const rows =
      typeName === undefined
        ? db.prepare("SELECT id, data FROM nodes ORDER BY seq").iterate()
        : db.prepare("SELECT id, data FROM nodes WHERE type = ? ORDER BY seq").iterate(typeName)
    for (const row of rows) {
      const cached = this.cache.peek(row.id)
      yield cached ?? this.decode(row.data)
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
    // (opening the database restores the record structures the codec encodes with)
    this.open()
    let data: Buffer
    try {
      // (a copy: the codec reuses its buffer)
      data = Buffer.from(this.codec.pack(node))
    } catch (e) {
      throw new Error(
        `The sqlite datastore could not serialize node "${node.id}" (${type}): ${(e as Error).message}`,
        { cause: e },
      )
    }
    if (oldNode && oldNode.id !== node.id) this.deleteNode(oldNode)
    const parent = typeof node.parent === "string" && node.parent ? node.parent : null
    const previous = this.pending.get(node.id)
    const previousType = this.typeOf.get(node.id)
    const recreate =
      previous?.recreate ||
      previous?.data === null ||
      (previousType !== undefined && previousType !== type)
    this.index(node.id, type, parent)
    const counter = counterOf(node)
    if (counter !== null && counter > this.maxCounter) this.maxCounter = counter
    const digest = digestOf(node)
    if (digest === null) this.digestOf.delete(node.id)
    else this.digestOf.set(node.id, digest)
    this.pending.set(node.id, {
      data,
      type,
      parent,
      counter,
      digest,
      ...(recreate && { recreate }),
    })
    this.cache.delete(node.id)
    if (this.pending.size >= FLUSH_EVERY) this.flush()
  }

  deleteNode(node: Node): void {
    if (this.readonly) throw new Error("The sqlite datastore is read-only in worker threads")
    const type = this.typeOf.get(node.id)
    if (type === undefined) return
    this.byType.get(type)?.delete(node.id)
    this.typeOf.delete(node.id)
    this.parentOf.delete(node.id)
    this.digestOf.delete(node.id)
    this.cache.delete(node.id)
    this.pending.set(node.id, { data: null, type, parent: null, counter: null, digest: null })
    if (this.pending.size >= FLUSH_EVERY) this.flush()
  }

  async ready(): Promise<void> {
    this.flush()
  }

  clear(): void {
    this.pending.clear()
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
    this.dirty = true
    setMeta(this.open(), "clean", "0")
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
 * import { sqliteDataStore } from "little-gatsby-datastore-sqlite"
 * export default { datastore: sqliteDataStore() }
 * ```
 */
export function sqliteDataStore(options: SqliteDataStoreOptions = {}) {
  return ({ cacheDir }: { cacheDir: string }) => new SqliteDataStore({ ...options, cacheDir })
}

export default sqliteDataStore
