import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { isMainThread } from "node:worker_threads"
import { createSelfContainedNodeCodec, encodeReused, PendingBytes } from "./datastore/codec"
import { reporter } from "./reporter"
import { isBun } from "./utils/runtime"
import { isSerializable, sanitize } from "./utils/serializable"

/**
 * Gatsby compatible plugin cache (`cache.get/set/del`, `cache.directory`).
 *
 * Storage backend: the runtime's built-in SQLite (`node:sqlite` / `bun:sqlite`) – similar to
 * Gatsby's LMDB cache it is shared by the main process and all query workers, reads are lazy
 * (per key) and writes are incremental (batched transactions). When the database cannot be opened,
 * the entries are kept in memory instead (with a warning): correct within the thread, but neither
 * persisted nor shared with the other threads – the page queries then run in the main thread, and
 * a query worker that cannot open it fails to start.
 *
 * Between threads and processes: a thread sees the writes of the others once they are committed
 * (all its decoded values are dropped whenever another connection has committed: `PRAGMA
 * data_version`). Writes are buffered for up to 2 s (or until `persistCaches`) before they are
 * committed: until then, only the thread that wrote them sees them. So a read-modify-write of one
 * key by several query workers at the same time still loses updates (write-behind, no locking):
 * only reads after another thread's commit see its writes, e.g. the main thread's after the query
 * workers finished.
 *
 * The writes of a run become permanent together with its nodes: they go straight into the cache,
 * and the state of a key before the run's first write of it is logged (`cache_undo`) until the
 * nodes persisted after the write are on disk (`commitCacheRun`: what is written while they are
 * being written is logged under the next run id). The next run reverts what was never committed
 * (`startCacheRun`), so a source plugin's sync token can't get ahead of the nodes the next run
 * restores. What `gatsby build`'s query workers write (also while they start: `bootstrapWorker`)
 * and what its static and page queries write in the main thread is permanent once written (query
 * workers never log, nor does the main thread while it runs them: `withPermanentCacheWrites`):
 * sourcing is over then, and resolvers write memos of node contents, which must hold up in a later
 * run with changed nodes anyway.
 *
 * Values are stored like node values: `set()` encodes them right away with the node stores'
 * msgpackr codec, after createNode's sanitizing (functions, symbols and cycles are dropped). A
 * value comes back with the same types and fields in every thread and run, before and after it was
 * written, and changing an object after `set()` changes nothing. Values read recently stay decoded
 * and are shared by the thread's readers (like nodes from `getNode()`, they must not be changed).
 */

export interface Statement {
  get(...args: unknown[]): any
  run(...args: unknown[]): unknown
}
export interface SqliteDb {
  exec(sql: string): void
  prepare(sql: string): Statement
  close(): void
}

const require = createRequire(import.meta.url)

function openSqlite(file: string): SqliteDb {
  if (isBun) {
    const { Database } = require("bun:sqlite")
    const db = new Database(file, { create: true })
    // (finalized on close(): Bun closes the connection only once its statements are, so a deleted
    // database would stay open, and keep its disk space, until they are garbage collected)
    const statements: { finalize(): void }[] = []
    return {
      exec: (sql) => db.exec(sql),
      prepare: (sql) => {
        const statement = db.prepare(sql)
        statements.push(statement)
        return statement
      },
      close: () => {
        for (const statement of statements) statement.finalize()
        db.close()
      },
    }
  }
  const originalEmit = process.emitWarning
  process.emitWarning = ((warning: unknown, ...args: unknown[]) => {
    if (String((warning as Error)?.message ?? warning).includes("SQLite")) return
    return (originalEmit as any).call(process, warning, ...args)
  }) as typeof process.emitWarning
  let DatabaseSync: any
  try {
    ;({ DatabaseSync } = require("node:sqlite"))
  } finally {
    process.emitWarning = originalEmit
  }
  return new DatabaseSync(file) as SqliteDb
}

/** a database of the runtime's built-in SQLite (`bun:sqlite` / `node:sqlite`), or null */
export function openBuiltinSqlite(file: string): SqliteDb | null {
  try {
    return openSqlite(file)
  } catch {
    return null
  }
}

/** where a thread's plugin caches keep their encoded entries (one per cache root) */
interface CacheBackend {
  /** the encoded value, valid until the backend's next write or flush (decode it right away) */
  get(name: string, key: string): Buffer | undefined
  /**
   * whether another connection (another thread or process) committed since the last call: values
   * read before may be outdated. The backend's own commits don't count.
   */
  othersCommitted(): boolean
  /** `value`: the encoded value, copied before set() returns (may be msgpackr's reused buffer) */
  set(name: string, key: string, value: Uint8Array): void
  del(name: string, key: string): void
  reset(name: string): void
  /** writes buffered entries */
  flush(): void
  close(): void
  /**
   * Reverts what runs that were never committed wrote, then starts a run (main thread). Returns
   * the number of entries reverted.
   */
  startRun(): number
  /**
   * the run the writes are logged under until it is committed (outside `withPermanentCacheWrites`),
   * undefined: writes are permanent once written (e.g. query workers)
   */
  run: number | undefined
  /**
   * Writes the buffered entries, then logs later writes under a new run id, without reverting
   * anything (main thread). Returns the run the writes so far are logged under (undefined: none).
   */
  nextRun(): number | undefined
  /** makes the writes logged under `run` permanent (main thread) */
  commitRun(run: number): void
}

/**
 * The version of the database's tables and of the values in them (`PRAGMA user_version`): a
 * database of another version is emptied when it is opened. 0: values encoded with v8.serialize,
 * 1: no undo log.
 */
const SCHEMA_VERSION = 2

/**
 * The earliest log record of each key: its state before the first write that was not committed.
 * (A new record gets a larger rowid than all others: rowids are in the order of the writes.)
 */
const FIRST_RECORDS = "SELECT min(rowid) FROM cache_undo GROUP BY name, key"

/**
 * `withPermanentCacheWrites` scopes running in this thread: while there are any, writes are not
 * logged under the run (read when they are written to SQLite)
 */
let permanentScopes = 0

class SqliteBackend implements CacheBackend {
  private db: SqliteDb
  private getStmt: Statement
  private setStmt: Statement
  private delStmt: Statement
  private resetStmt: Statement
  private dataVersionStmt: Statement
  private logStmt: Statement
  private logAllStmt: Statement
  private commitStmt: Statement
  private newRunStmt: Statement
  private oldRunsStmt: Statement
  run: number | undefined
  /**
   * `PRAGMA data_version` when it was last read. It changes when another connection commits, not
   * with this connection's own commits.
   */
  private dataVersion: number
  /**
   * buffered writes (`value`: a view of `bytes`, null: deleted) – flushed in short transactions so
   * concurrent workers rarely wait for the lock. Other threads and processes see them once they
   * are committed.
   */
  private pending = new Map<string, { name: string; key: string; value: Buffer | null }>()
  /** the encoded values of the buffered writes (created on the first write) */
  private bytes: PendingBytes | undefined
  private timer: NodeJS.Timeout | undefined

  constructor(db: SqliteDb) {
    this.db = db
    db.exec("PRAGMA busy_timeout = 60000")
    db.exec("PRAGMA journal_mode = WAL")
    db.exec("PRAGMA synchronous = OFF")
    if (userVersion(db) !== SCHEMA_VERSION) migrate(db)
    this.getStmt = db.prepare("SELECT value FROM cache WHERE name = ? AND key = ?")
    this.setStmt = db.prepare("INSERT OR REPLACE INTO cache (name, key, value) VALUES (?, ?, ?)")
    this.delStmt = db.prepare("DELETE FROM cache WHERE name = ? AND key = ?")
    this.resetStmt = db.prepare("DELETE FROM cache WHERE name = ?")
    this.dataVersionStmt = db.prepare("PRAGMA data_version")
    this.dataVersion = this.readDataVersion()
    // the key's state before the run's first write of it (OR IGNORE keeps the record of the first
    // write; checking for a record first, or reading the key with a left join, makes first writes
    // slower)
    this.logStmt = db.prepare(
      `INSERT OR IGNORE INTO cache_undo (run, name, key, existed, value) VALUES (?1, ?2, ?3,
       EXISTS (SELECT 1 FROM cache WHERE name = ?2 AND key = ?3),
       (SELECT value FROM cache WHERE name = ?2 AND key = ?3))`,
    )
    this.logAllStmt = db.prepare(
      "INSERT OR IGNORE INTO cache_undo (run, name, key, existed, value) SELECT ?, name, key, 1, value FROM cache WHERE name = ?",
    )
    this.commitStmt = db.prepare("DELETE FROM cache_undo WHERE run = ?")
    this.newRunStmt = db.prepare("INSERT INTO cache_runs DEFAULT VALUES RETURNING id")
    // (AUTOINCREMENT keeps the largest id in sqlite_sequence: the rows are not needed)
    this.oldRunsStmt = db.prepare("DELETE FROM cache_runs WHERE id < ?")
  }

  /** the run a write made now is logged under (undefined: permanent once written) */
  private loggedRun(): number | undefined {
    return permanentScopes ? undefined : this.run
  }

  /** a new run id, larger than all before (in a transaction) */
  private allocateRun(): number {
    const run = Number(this.newRunStmt.get().id)
    this.oldRunsStmt.run(run)
    return run
  }

  startRun(): number {
    // (buffered writes are logged under the run they belong to)
    this.flush()
    let reverted = 0
    let run: number | undefined
    // Every run that did not commit is reverted, also one of another process that is still
    // running (e.g. a build started next to develop): its uncommitted writes go back to older
    // values, which only makes a plugin fetch or transform again (no locking between processes).
    // Each key gets the state of its earliest record: as if the records were applied newest first.
    // (Newest first by rowid, not by run: the records of two runs at the same time interleave.)
    transaction(this.db, () => {
      reverted = Number(this.db.prepare(`SELECT count(*) AS n FROM (${FIRST_RECORDS})`).get().n)
      if (reverted) {
        this.db.exec(
          `DELETE FROM cache WHERE (name, key) IN (SELECT name, key FROM cache_undo
           WHERE existed = 0 AND rowid IN (${FIRST_RECORDS}))`,
        )
        this.db.exec(
          `INSERT OR REPLACE INTO cache (name, key, value) SELECT name, key, value FROM cache_undo
           WHERE existed = 1 AND rowid IN (${FIRST_RECORDS})`,
        )
        this.db.exec("DELETE FROM cache_undo")
      }
      run = this.allocateRun()
    })
    this.run = run
    return reverted
  }

  nextRun(): number | undefined {
    const run = this.run
    if (run === undefined) return undefined
    // (the buffered writes were made before: they belong to `run`)
    this.flush()
    let next: number | undefined
    try {
      transaction(this.db, () => {
        next = this.allocateRun()
      })
    } catch (e) {
      // (later writes are logged under `run` as well: the next commit or start takes care of them)
      warnRotationFailure(e)
      return undefined
    }
    this.run = next
    return run
  }

  commitRun(run: number) {
    try {
      this.commitStmt.run(run)
    } catch (e) {
      // (the next start reverts the run's writes, as after a run that did not persist its nodes)
      warnWriteFailure(e)
    }
  }

  private readDataVersion(): number {
    return Number(this.dataVersionStmt.get().data_version)
  }

  othersCommitted(): boolean {
    let version: number
    try {
      version = this.readDataVersion()
    } catch {
      // (e.g. an I/O error: as if something changed, the reads that follow report it)
      return true
    }
    if (version === this.dataVersion) return false
    this.dataVersion = version
    return true
  }

  get(name: string, key: string): Buffer | undefined {
    const p = this.pending.get(`${name}\0${key}`)
    if (p) return p.value ?? undefined
    const row = this.getStmt.get(name, key)
    if (!row || row.value == null) return undefined
    const value = row.value as Uint8Array
    // (a Buffer, not a copy: Buffers in the value are decoded as Buffers then)
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  }

  private schedule() {
    if (this.pending.size >= 500 || this.bytes?.full) this.flush()
    else if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), 2000)
      this.timer.unref?.()
    }
  }

  set(name: string, key: string, value: Uint8Array) {
    const bytes = (this.bytes ??= new PendingBytes()).add(value)
    this.pending.set(`${name}\0${key}`, { name, key, value: bytes })
    this.schedule()
  }

  del(name: string, key: string) {
    this.pending.set(`${name}\0${key}`, { name, key, value: null })
    this.schedule()
  }

  reset(name: string) {
    this.flush()
    const run = this.loggedRun()
    if (run === undefined) this.resetStmt.run(name)
    else
      transaction(this.db, () => {
        this.logAllStmt.run(run, name)
        this.resetStmt.run(name)
      })
  }

  flush() {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.pending.size === 0) return
    const rows = [...this.pending.values()]
    this.pending.clear()
    // nothing may throw from here (flush() also runs in a timer), and an entry SQLite cannot store
    // (e.g. a constraint or trigger rejects the row) must not discard the other writes of the batch
    try {
      this.db.exec("BEGIN IMMEDIATE")
    } catch (e) {
      this.bytes?.clear()
      warnWriteFailure(e)
      return
    }
    let failures = 0
    let first: { name: string; key: string; error: unknown } | undefined
    const run = this.loggedRun()
    for (const r of rows) {
      try {
        // (logged first: a write whose previous state could not be logged is not made)
        if (run !== undefined) this.logStmt.run(run, r.name, r.key)
        if (r.value) this.setStmt.run(r.name, r.key, r.value)
        else this.delStmt.run(r.name, r.key)
      } catch (error) {
        failures++
        first ??= { name: r.name, key: r.key, error }
      }
    }
    // (the rows' views of the pending bytes are not used any more: SQLite copied them)
    this.bytes?.clear()
    try {
      this.db.exec("COMMIT")
    } catch (e) {
      try {
        this.db.exec("ROLLBACK")
      } catch {}
      // (e.g. a full disk: SQLite rolled back the transaction when a statement failed)
      warnWriteFailure(first?.error ?? e)
      return
    }
    if (first && process.env.LITTLE_GATSBY_VERBOSE)
      console.warn(
        `could not write ${failures} of ${rows.length} cache entries (first: key ${first.key} of cache "${first.name}")`,
        first.error,
      )
  }

  close() {
    this.flush()
    this.db.close()
  }
}

function userVersion(db: SqliteDb): number {
  return Number(db.prepare("PRAGMA user_version").get().user_version)
}

/**
 * Creates the tables of a new database, or empties a database of another version (e.g. v8 values:
 * msgpackr can't decode them, so every read would be a miss, and their rows would stay). In one
 * transaction: a thread that opens the database at the same time waits, then finds the current
 * version.
 */
function migrate(db: SqliteDb) {
  transaction(db, () => {
    if (userVersion(db) === SCHEMA_VERSION) return
    for (const table of ["cache", "cache_runs", "cache_undo"])
      db.exec(`DROP TABLE IF EXISTS ${table}`)
    // a rowid table (not WITHOUT ROWID): values are often several KB (e.g. remark ASTs). In a
    // WITHOUT ROWID table they would sit in the primary key's b-tree, so the key comparisons of a
    // lookup read whole records including their overflow pages (misses take 3-4 times as long),
    // and depending on the value size the file needs up to 2.3 times the space (1.4 times for
    // remark ASTs)
    db.exec(
      "CREATE TABLE cache (name TEXT NOT NULL, key TEXT NOT NULL, value BLOB, PRIMARY KEY (name, key))",
    )
    // the runs of all processes (AUTOINCREMENT: a later run gets a larger id, ids are not reused)
    db.exec("CREATE TABLE cache_runs (id INTEGER PRIMARY KEY AUTOINCREMENT)")
    // the undo log: the state of each key before a run's first write of it (existed = 0: no entry),
    // until the run is committed
    db.exec(
      "CREATE TABLE cache_undo (run INTEGER NOT NULL, name TEXT NOT NULL, key TEXT NOT NULL, existed INTEGER NOT NULL, value BLOB, PRIMARY KEY (run, name, key))",
    )
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
  })
}

/** runs `fn` in a write transaction (rolled back when it throws) */
function transaction(db: SqliteDb, fn: () => void) {
  db.exec("BEGIN IMMEDIATE")
  try {
    fn()
    db.exec("COMMIT")
  } catch (e) {
    try {
      db.exec("ROLLBACK")
    } catch {}
    throw e
  }
}

let warnedWriteFailure = false

/** a batch that could not be written (lock timeout, full disk …): warns once per thread */
function warnWriteFailure(e: unknown) {
  if (warnedWriteFailure) return
  warnedWriteFailure = true
  reporter.warn(
    `The plugin cache could not be written, cache entries are dropped: ${(e as Error)?.message ?? e}`,
  )
}

let warnedRotationFailure = false

/** a node persist could not start a new run (lock timeout …): warns once per thread */
function warnRotationFailure(e: unknown) {
  if (warnedRotationFailure) return
  warnedRotationFailure = true
  reporter.warn(
    `The plugin cache could not start a new run: ${(e as Error)?.message ?? e}. This run's cache writes become permanent with a later save of its nodes, or are reverted by the next start.`,
  )
}

/**
 * The backend when the database cannot be opened: keeps the encoded entries in memory until
 * `closeCaches` (nothing is persisted, and the other threads don't see them)
 */
class MemoryBackend implements CacheBackend {
  private entries = new Map<string, Buffer>()

  /** `error`: why the database could not be opened */
  constructor(readonly error: string) {}

  get(name: string, key: string): Buffer | undefined {
    return this.entries.get(`${name}\0${key}`)
  }

  // (a single thread's entries)
  othersCommitted() {
    return false
  }

  set(name: string, key: string, value: Uint8Array) {
    // (a copy of its own: `value` may be msgpackr's reused buffer)
    this.entries.set(`${name}\0${key}`, Buffer.from(value))
  }

  del(name: string, key: string) {
    this.entries.delete(`${name}\0${key}`)
  }

  reset(name: string) {
    for (const id of this.entries.keys()) {
      if (id.startsWith(`${name}\0`)) this.entries.delete(id)
    }
  }

  flush() {}

  close() {}

  // (nothing is kept for the next run: nothing to revert or commit)
  run: number | undefined

  startRun() {
    return 0
  }

  nextRun() {
    return undefined
  }

  commitRun() {}
}

let warnedOpenFailure = false

/** the database could not be opened: warns once (a query worker fails to start instead) */
function warnOpenFailure(error: string) {
  if (warnedOpenFailure || !isMainThread) return
  warnedOpenFailure = true
  reporter.warn(
    `The plugin cache could not be opened, cache entries are kept in memory for this run only: ${error}`,
  )
}

/** the backend of each cache root (also a memory backend: opening is not retried on every call) */
const backends = new Map<string, CacheBackend>()

function getBackend(rootDir: string): CacheBackend {
  let backend = backends.get(rootDir)
  if (!backend) {
    backend = openBackend(rootDir)
    backends.set(rootDir, backend)
  }
  return backend
}

function openBackend(rootDir: string): CacheBackend {
  let db: SqliteDb | undefined
  try {
    fs.mkdirSync(rootDir, { recursive: true })
    db = openSqlite(path.join(rootDir, "caches.sqlite"))
    // (its statements fail e.g. for a file that is not a database: opening it succeeds)
    return new SqliteBackend(db)
  } catch (e) {
    try {
      db?.close()
    } catch {}
    // (caches.sqlite is left as it is)
    const error = String((e as Error)?.message ?? e)
    warnOpenFailure(error)
    return new MemoryBackend(error)
  }
}

/**
 * Recently read values kept decoded in memory per cache. Everything is in the backend, so evicted
 * values are read back when needed again – with SQLite this keeps memory flat even when plugins
 * cache large values (e.g. remark ASTs) for every node.
 */
const MEMORY_ENTRIES = Number(process.env.LITTLE_GATSBY_CACHE_MEMORY_ENTRIES ?? 500)

/**
 * How values are encoded: the node stores' codec (structured clone, decoded Buffers are copies),
 * without shared record structures (every value carries its own: nothing else to store)
 */
const codec = createSelfContainedNodeCodec()

/**
 * Incremented when the decoded values of all caches of the thread may be outdated (another
 * connection committed, the database was closed): a cache whose LRU was filled in an older
 * generation drops it at its next get.
 */
let lruGeneration = 0

export class GatsbyCache {
  readonly name: string
  readonly directory: string
  /**
   * LRU of recently read values, decoded (avoids decoding them again; shared by the readers in
   * this thread, like the node stores' decoded nodes)
   */
  private memory = new Map<string, unknown>()
  /** the `lruGeneration` the LRU's values belong to */
  private generation = lruGeneration
  private readonly rootDir: string

  constructor(name: string, rootDir: string) {
    this.name = name
    this.rootDir = rootDir
    this.directory = path.join(rootDir, "caches", name.replace(/[/\\]/g, "-"))
  }

  init() {
    fs.mkdirSync(this.directory, { recursive: true })
    return this
  }

  private get backend() {
    return getBackend(this.rootDir)
  }

  private remember(key: string, value: unknown) {
    this.memory.delete(key)
    this.memory.set(key, value)
    if (this.memory.size > MEMORY_ENTRIES) this.memory.delete(this.memory.keys().next().value!)
  }

  /**
   * The key as stored: a number becomes its string form, so `1` and `"1"` are the same entry in the
   * LRU, the write buffer and SQLite (bound as a number, SQLite would store it in a
   * runtime-dependent text form: "1.0" with node:sqlite). Other types are rejected: SQLite cannot
   * store most of them, and the plugin that passed one gets the error instead of a write that is
   * dropped later.
   */
  private toKey(key: unknown): string {
    if (typeof key === "string") return key
    if (typeof key === "number") return String(key)
    let type: string = typeof key
    if (key === null) type = "null"
    else if (Array.isArray(key)) type = "array"
    else if (ArrayBuffer.isView(key) || key instanceof ArrayBuffer) {
      // Buffer, Uint8Array, ArrayBuffer … (a class without a name: typeof)
      const name: unknown = key.constructor?.name
      if (typeof name === "string" && name) type = name
    }
    throw new TypeError(`cache "${this.name}": keys must be strings or numbers, got ${type}`)
  }

  /**
   * Drops the LRU when its values may be outdated. With `backend`: when another connection (a query
   * worker, another process) committed since a cache of the same database last asked. Asked before
   * every LRU hit (`PRAGMA data_version`, about 1 µs, a few µs when several threads contend): a
   * check once per macrotask, with a flag reset by setImmediate, would miss a worker's commit
   * announced by another callback of the same event loop iteration. Writes another thread still
   * buffers can't be seen until they are committed.
   */
  private dropOutdated(backend?: CacheBackend) {
    if (backend?.othersCommitted()) lruGeneration++
    if (this.generation !== lruGeneration) {
      this.memory.clear()
      this.generation = lruGeneration
    }
  }

  // (async: an invalid key or a value that can't be encoded rejects the returned promise)
  async get<T = any>(rawKey: string | number): Promise<T | undefined> {
    const key = this.toKey(rawKey)
    const backend = this.backend
    // (checked before a hit only: a value read from the backend is current)
    if (this.memory.has(key)) this.dropOutdated(backend)
    if (this.memory.has(key)) {
      const hit = this.memory.get(key)
      this.remember(key, hit)
      return hit as T
    }
    const bytes = backend.get(this.name, key)
    if (!bytes) return undefined
    let value: unknown
    try {
      value = codec.unpack(bytes)
    } catch {
      // not a value of this codec: a miss
      return undefined
    }
    if (value !== undefined) {
      this.dropOutdated()
      this.remember(key, value)
    }
    return value as T | undefined
  }

  async set<T>(rawKey: string | number, value: T): Promise<T> {
    const key = this.toKey(rawKey)
    // encoded now (sanitized like createNode's nodes first): changing the object later changes
    // nothing, and a value that can't be encoded rejects this call, not a later write
    let bytes: Buffer
    try {
      bytes = encodeReused(codec, isSerializable(value) ? value : sanitize(value))
    } catch (e) {
      throw new Error(
        `cache "${this.name}": could not encode the value of key "${key}": ${(e as Error)?.message ?? e}`,
        { cause: e },
      )
    }
    // (copied by the backend before anything else can encode; the next get decodes that copy)
    this.backend.set(this.name, key, bytes)
    this.memory.delete(key)
    return value
  }

  async del(rawKey: string | number): Promise<void> {
    const key = this.toKey(rawKey)
    this.memory.delete(key)
    this.backend.del(this.name, key)
  }

  async reset(): Promise<void> {
    this.memory.clear()
    this.backend.reset(this.name)
  }

  /** drops the in-memory values (the backend keeps them) */
  release() {
    this.memory.clear()
  }
}

const caches = new Map<string, GatsbyCache>()
let cacheRoot = path.join(process.cwd(), ".cache")

export function setCacheRoot(dir: string) {
  cacheRoot = dir
  caches.clear()
}

export function getCache(name: string): GatsbyCache {
  let cache = caches.get(name)
  if (!cache) {
    cache = new GatsbyCache(name, cacheRoot).init()
    caches.set(name, cache)
  }
  return cache
}

/**
 * Opens the backend of the current cache root. `shared`: its caches are in the database the other
 * threads use – not when it could not be opened (`error`), then they are kept in memory.
 */
export function openPluginCache(): { shared: boolean; error?: string } {
  const backend = getBackend(cacheRoot)
  return backend instanceof MemoryBackend
    ? { shared: false, error: backend.error }
    : { shared: true }
}

export function persistCaches() {
  // (opens the database of the caches in use: the main thread creates it before the query workers
  // start – threads that switch a new file to WAL at the same time fail with "database is locked")
  if (caches.size) getBackend(cacheRoot)
  for (const backend of backends.values()) backend.flush()
}

let warnedRunFailure = false

/** the entries of unfinished runs could not be reverted: warns once per thread */
function warnRunFailure(e: unknown) {
  if (warnedRunFailure) return
  warnedRunFailure = true
  reporter.warn(
    `The plugin cache could not revert the entries written after the last run that saved its nodes: ${(e as Error)?.message ?? e}. Source plugins may miss content for this run (until \`gatsby clean\`).`,
  )
}

/**
 * Starts the run of the plugin caches in the current cache root (main thread, before plugins use
 * them): reverts what was written and never committed, then logs this run's writes until
 * `commitCacheRun`. Returns the number of entries reverted (the caller reports them).
 */
export function startCacheRun(): number {
  const backend = getBackend(cacheRoot)
  let reverted: number
  try {
    reverted = backend.startRun()
  } catch (e) {
    // (e.g. another process held the lock for longer than the busy timeout: this run's writes are
    // permanent once written then)
    backend.run = undefined
    warnRunFailure(e)
    return 0
  }
  // (values read before are outdated)
  if (reverted) lruGeneration++
  return reverted
}

/**
 * Persists the run's nodes with `persist` and then makes the plugin cache writes made before the
 * call permanent (main thread). A datastore takes its snapshot when persist() is called, so what is
 * written while it runs (e.g. by a source plugin's refetch) is not in these nodes: it is logged
 * under a new run id, like all later writes, until the next commit (or reverted by the next start).
 * Nothing is committed when `persist` throws.
 */
export async function commitCacheRun(persist?: () => unknown): Promise<void> {
  persistCaches()
  const run = backends.get(cacheRoot)?.nextRun()
  await persist?.()
  // (writes what was buffered meanwhile, under the new run)
  persistCaches()
  if (run !== undefined) backends.get(cacheRoot)?.commitRun(run)
}

/**
 * Runs `fn` with the plugin cache writes made meanwhile not logged: they are permanent once written
 * (main thread; query workers never log, see `bootstrapWorker`). For `gatsby build`'s static and
 * page queries: the undo log keeps state that describes the nodes (a source plugin's sync token)
 * from getting ahead of the nodes the next run restores, and a build's sourcing is over when its
 * queries run. What resolvers write is a memo of node contents (gatsby-transformer-remark keys its
 * ASTs by content digest and checks the digests of the files they used): it must already hold up in
 * a later run whose nodes changed, so one written by a failed run is no different, and reverting it
 * only makes the next build transform again. Everything else the thread writes meanwhile is not
 * logged either (e.g. a Vite plugin while bundling runs next to the page queries). Not for develop:
 * sourcing (refreshes, refetches) can run while its queries do. A key the run wrote before (logged)
 * still goes back to its state before the run. Scopes may overlap: logging resumes when the last
 * one has ended.
 */
export async function withPermanentCacheWrites<T>(fn: () => Promise<T>): Promise<T> {
  // (the buffered writes were made before: logged under the run)
  if (permanentScopes === 0) persistCaches()
  permanentScopes++
  try {
    return await fn()
  } finally {
    // (what the scopes buffered is written before logging resumes)
    if (permanentScopes === 1) persistCaches()
    permanentScopes--
  }
}

/**
 * Flushes the caches and drops their in-memory values – the query workers' heap guard calls it
 * under memory pressure (a memory backend keeps its entries)
 */
export function releaseCaches() {
  persistCaches()
  for (const cache of caches.values()) cache.release()
}

export function closeCaches() {
  for (const backend of backends.values()) backend.close()
  backends.clear()
  // (a new connection can't tell what other connections committed in the meantime)
  lruGeneration++
}
