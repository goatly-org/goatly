import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { isMainThread } from "node:worker_threads"
import { createSelfContainedNodeCodec, encodeReused, PendingBytes } from "./datastore/codec"
import { reporter } from "./reporter"
import { isBun } from "./utils/runtime"
import { isSerializable, sanitize } from "./utils/serializable"
import { PARTITIONED_PLUGIN_CACHE_DIR, type CacheLayout } from "./cache-layout"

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
 * restores. Query workers log their writes under the main thread's run.
 *
 * With `cacheLayout: "partitioned"` the entries are spread over the SQLite files of
 * `caches-db/` by key, which are only opened for writing when the run writes one of their keys
 * (`PartitionedBackend`): the same semantics, made for caches kept as image layers.
 *
 * Values are stored like node values: `set()` encodes them right away with the node stores'
 * msgpackr codec, after createNode's sanitizing (functions, symbols and cycles are dropped). A
 * value comes back with the same types and fields in every thread and run, before and after it was
 * written, and changing an object after `set()` changes nothing. Values read recently stay decoded
 * and are shared by the thread's readers (like nodes from `getNode()`, they must not be changed).
 */

export interface Statement {
  get(...args: unknown[]): any
  all(...args: unknown[]): any[]
  run(...args: unknown[]): unknown
}
export interface SqliteDb {
  exec(sql: string): void
  prepare(sql: string): Statement
  close(): void
}

const require = createRequire(import.meta.url)

/** `readOnly`: fails when the file does not exist, and never opens it for writing */
function openSqlite(file: string, readOnly = false): SqliteDb {
  if (isBun) {
    const { Database } = require("bun:sqlite")
    const db = new Database(file, readOnly ? { readonly: true } : { create: true })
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
  // (an options argument of undefined is rejected)
  return (
    readOnly ? new DatabaseSync(file, { readOnly: true }) : new DatabaseSync(file)
  ) as SqliteDb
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
   * read before may be outdated. The backend's own commits don't count. `name`/`key`: the entry
   * whose value is about to be served from memory (a partitioned backend only asks its partition).
   */
  othersCommitted(name: string, key: string): boolean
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
   * the run the writes are logged under until it is committed (query workers: the main thread's),
   * undefined: writes are permanent once written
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

// the key's state before the run's first write of it (OR IGNORE keeps the record of the first
// write; checking for a record first, or reading the key with a left join, makes first writes
// slower)
const LOG_SQL = `INSERT OR IGNORE INTO cache_undo (run, name, key, existed, value) VALUES (?1, ?2, ?3,
       EXISTS (SELECT 1 FROM cache WHERE name = ?2 AND key = ?3),
       (SELECT value FROM cache WHERE name = ?2 AND key = ?3))`
const LOG_ALL_SQL =
  "INSERT OR IGNORE INTO cache_undo (run, name, key, existed, value) SELECT ?, name, key, 1, value FROM cache WHERE name = ?"

/**
 * Reverts what the runs that did not commit wrote (in the caller's transaction), returns the number
 * of entries reverted. Each key gets the state of its earliest record: as if the records were
 * applied newest first. (Newest first by rowid, not by run: the records of two runs at the same
 * time interleave.)
 */
function revertUncommitted(db: SqliteDb): number {
  const reverted = Number(db.prepare(`SELECT count(*) AS n FROM (${FIRST_RECORDS})`).get().n)
  if (reverted) {
    db.exec(
      `DELETE FROM cache WHERE (name, key) IN (SELECT name, key FROM cache_undo
       WHERE existed = 0 AND rowid IN (${FIRST_RECORDS}))`,
    )
    db.exec(
      `INSERT OR REPLACE INTO cache (name, key, value) SELECT name, key, value FROM cache_undo
       WHERE existed = 1 AND rowid IN (${FIRST_RECORDS})`,
    )
    db.exec("DELETE FROM cache_undo")
  }
  return reverted
}

/** a buffered write (`value`: a view of the pending bytes, null: deleted) */
interface PendingWrite {
  name: string
  key: string
  value: Buffer | null
}

interface WriteStatements {
  log: Statement
  set: Statement
  del: Statement
}

/**
 * Writes `rows` in one transaction, each logged under `run` first. Nothing throws (flushes also
 * run in a timer), and an entry SQLite cannot store (e.g. a constraint or trigger rejects the row)
 * does not discard the other writes of the batch.
 */
function writeRows(
  db: SqliteDb,
  stmts: WriteStatements,
  rows: PendingWrite[],
  run: number | undefined,
  /** runs first in the transaction (its failure does not stop the writes) */
  before?: () => void,
) {
  try {
    db.exec("BEGIN IMMEDIATE")
  } catch (e) {
    warnWriteFailure(e)
    return
  }
  try {
    before?.()
  } catch {}
  let failures = 0
  let first: { name: string; key: string; error: unknown } | undefined
  for (const r of rows) {
    try {
      // (logged first: a write whose previous state could not be logged is not made)
      if (run !== undefined) stmts.log.run(run, r.name, r.key)
      if (r.value) stmts.set.run(r.name, r.key, r.value)
      else stmts.del.run(r.name, r.key)
    } catch (error) {
      failures++
      first ??= { name: r.name, key: r.key, error }
    }
  }
  try {
    db.exec("COMMIT")
  } catch (e) {
    try {
      db.exec("ROLLBACK")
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
  private pending = new Map<string, PendingWrite>()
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
    this.logStmt = db.prepare(LOG_SQL)
    this.logAllStmt = db.prepare(LOG_ALL_SQL)
    this.commitStmt = db.prepare("DELETE FROM cache_undo WHERE run = ?")
    this.newRunStmt = db.prepare("INSERT INTO cache_runs DEFAULT VALUES RETURNING id")
    // (AUTOINCREMENT keeps the largest id in sqlite_sequence: the rows are not needed)
    this.oldRunsStmt = db.prepare("DELETE FROM cache_runs WHERE id < ?")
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
    transaction(this.db, () => {
      reverted = revertUncommitted(this.db)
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

  // (one database: every commit of another connection counts)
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
    const run = this.run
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
    writeRows(this.db, { log: this.logStmt, set: this.setStmt, del: this.delStmt }, rows, this.run)
    // (the rows' views of the pending bytes are not used any more: SQLite copied them)
    this.bytes?.clear()
  }

  close() {
    this.flush()
    this.db.close()
  }
}

function userVersion(db: SqliteDb): number {
  return Number(db.prepare("PRAGMA user_version").get().user_version)
}

const TABLES = {
  // a rowid table (not WITHOUT ROWID): values are often several KB (e.g. remark ASTs). In a
  // WITHOUT ROWID table they would sit in the primary key's b-tree, so the key comparisons of a
  // lookup read whole records including their overflow pages (misses take 3-4 times as long),
  // and depending on the value size the file needs up to 2.3 times the space (1.4 times for
  // remark ASTs)
  cache:
    "CREATE TABLE cache (name TEXT NOT NULL, key TEXT NOT NULL, value BLOB, PRIMARY KEY (name, key))",
  // the runs of all processes (AUTOINCREMENT: a later run gets a larger id, ids are not reused)
  cache_runs: "CREATE TABLE cache_runs (id INTEGER PRIMARY KEY AUTOINCREMENT)",
  // the undo log: the state of each key before a run's first write of it (existed = 0: no entry),
  // until the run is committed
  cache_undo:
    "CREATE TABLE cache_undo (run INTEGER NOT NULL, name TEXT NOT NULL, key TEXT NOT NULL, existed INTEGER NOT NULL, value BLOB, PRIMARY KEY (run, name, key))",
  // the partitioned layout's committed runs (meta.sqlite): their undo records in the partitions
  // count as deleted (IF NOT EXISTS: also added to a meta file without it)
  cache_commits: "CREATE TABLE IF NOT EXISTS cache_commits (run INTEGER PRIMARY KEY)",
}

type Table = keyof typeof TABLES

/**
 * Creates the tables of a new database, or empties a database of another version (e.g. v8 values:
 * msgpackr can't decode them, so every read would be a miss, and their rows would stay). In one
 * transaction: a thread that opens the database at the same time waits, then finds the current
 * version. `tables`: those of the file (a partition has no runs, the runs database no entries).
 */
function migrate(db: SqliteDb, tables: Table[] = ["cache", "cache_runs", "cache_undo"]) {
  transaction(db, () => {
    if (userVersion(db) === SCHEMA_VERSION) return
    for (const table of ["cache", "cache_runs", "cache_undo", "cache_commits"])
      db.exec(`DROP TABLE IF EXISTS ${table}`)
    for (const table of tables) db.exec(TABLES[table])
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

/**
 * The partitioned layout (`cacheLayout: "partitioned"`): the entries are spread over
 * `PARTITIONS` SQLite files `caches-db/part-NN.sqlite` by a hash of their name and key, each with
 * its own `cache` and `cache_undo` tables (and `user_version`), and the run ids are allocated in
 * `caches-db/meta.sqlite`. Made for caches that travel as image layers, where a file that is
 * opened for writing is copied whole into the next layer:
 *
 * - a partition is opened when one of its keys is read, read-only, and is only opened for writing
 *   when the run writes one of its keys (or reverts or resets entries in it): partitions
 *   nobody wrote to keep their bytes, inode and mtime.
 * - rollback journal instead of WAL: a reader needs no `-wal`/`-shm` files (WAL keeps them until
 *   the last connection closes, and a read-only connection can't remove them), and the `-journal`
 *   of a write is deleted at its commit. Nothing but the database files is left between runs, also
 *   when a process never closes. Writers of one partition take turns (busy timeout), readers wait
 *   while a commit is written.
 * - a process killed during a commit leaves a hot journal: the next connection that opens the
 *   partition rolls it back (opened for writing for that). One transaction per partition: a key's
 *   entry and its undo records are always in the same file.
 * - a missing partition is not created by a read (a miss).
 * - a commit is one row in `meta.sqlite` (`cache_commits`), so a run's writes become permanent in
 *   all partitions at once or in none (deleting its undo records partition by partition is not
 *   atomic: a crash in between would keep some of its writes and revert the others). The undo
 *   records of committed runs stay until their partition is written again, then are deleted in
 *   that write's transaction; a start reverts only those of runs that are not committed, and
 *   forgets the commits whose records are gone. A commit doesn't open the partitions either.
 * - each connection gets a small page cache (`PARTITION_CACHE_KIB`): a thread can have all
 *   partitions open, with SQLite's default (2 MB each) that is 128 MB of native memory, which the
 *   query workers' heap guard doesn't see.
 * - writes are flushed in larger batches than the single layout's (`PARTITIONED_PENDING`): a
 *   batch is split into a transaction per partition, each with a journal created and deleted.
 */
const PARTITION_BITS = 6
/** (changing it moves keys to other partitions: it needs a new directory or schema version) */
const PARTITIONS = 1 << PARTITION_BITS

const PARTITION_FILE = /^part-(\d+)\.sqlite$/

/**
 * The page cache of a partition connection (KiB): about the single database's default (2000 KiB)
 * over all partitions. Lookups by key need few pages, and the OS caches the files anyway.
 */
const PARTITION_CACHE_KIB = 64

/**
 * Buffered writes that trigger a flush (the single layout: 500): about 60 rows per partition
 * transaction instead of 8, which halves the time of a cold build's writes. Bounded in bytes like
 * the single layout's (`PendingBytes.full`).
 */
const PARTITIONED_PENDING = 4000

// the runs with undo records, one index seek per run (DISTINCT would read every record)
const RUNS_SQL = `WITH RECURSIVE runs (run) AS (SELECT min(run) FROM cache_undo
  UNION ALL SELECT (SELECT min(run) FROM cache_undo WHERE run > runs.run) FROM runs
  WHERE runs.run IS NOT NULL) SELECT run FROM runs WHERE run IS NOT NULL`

function partitionFile(dir: string, index: number) {
  return path.join(dir, `part-${String(index).padStart(2, "0")}.sqlite`)
}

/**
 * The partition of an entry: FNV-1a over the UTF-16 code units of name + "\0" + key (the same in
 * every runtime and run), mixed with murmur3's finalizer (without it, keys that only differ in the
 * last characters, e.g. "node-1", "node-2", fall into a few partitions)
 */
export function partitionOf(name: string, key: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 0x01000193)
  h = Math.imul(h, 0x01000193)
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193)
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  h ^= h >>> 16
  return h >>> (32 - PARTITION_BITS)
}

/** the indices of the partition files in `dir` */
function existingPartitions(dir: string): number[] {
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return []
  }
  const indices: number[] = []
  for (const name of names) {
    const index = Number(PARTITION_FILE.exec(name)?.[1] ?? NaN)
    if (index < PARTITIONS) indices.push(index)
  }
  return indices.sort((a, b) => a - b)
}

/** a connection for writing to a file of the partitioned layout */
function openWritable(file: string, tables: Table[]): SqliteDb {
  const db = openSqlite(file)
  try {
    db.exec("PRAGMA busy_timeout = 60000")
    // (the default of a new file; a file another version left in WAL mode is switched back)
    db.exec("PRAGMA journal_mode = DELETE")
    db.exec("PRAGMA synchronous = OFF")
    if (userVersion(db) !== SCHEMA_VERSION) migrate(db, tables)
    return db
  } catch (e) {
    try {
      db.close()
    } catch {}
    throw e
  }
}

interface ReadStatements {
  get: Statement
  /** the runs with undo records */
  runs: Statement
  /** whether there are entries of a cache */
  anyOfName: Statement
}

const readVersion = (stmt: Statement) => Number(stmt.get().data_version)

/**
 * Partitions a thread keeps open (`LITTLE_GATSBY_CACHE_OPEN_PARTITIONS`, default: all). Beyond it,
 * and when opening one fails while others are open (e.g. too many open files: 64 partitions per
 * thread, times the query workers), the least recently used ones are closed.
 */
const MAX_OPEN_PARTITIONS = Math.max(
  1,
  Number(process.env.LITTLE_GATSBY_CACHE_OPEN_PARTITIONS) || PARTITIONS,
)

/** one partition file of the partitioned layout, opened read-only until it is written */
class Partition {
  private db: SqliteDb
  /** whether `db` may write (opening a file for writing copies it into the next image layer) */
  private writable: boolean
  /** read statements (prepared once the file has the tables of this version) */
  private reads: ReadStatements | undefined
  private writes:
    | (WriteStatements & { reset: Statement; logAll: Statement; dropRun: Statement })
    | undefined
  private dataVersion: number
  /** `PRAGMA data_version` / `user_version` of `db` (prepared once: asked before every LRU hit) */
  private dataVersionStmt: Statement
  private userVersionStmt: Statement | undefined
  /**
   * another connection may have committed unseen: before the read-only connection was replaced, or
   * while the partition was closed (values read before may be outdated)
   */
  private changed: boolean

  constructor(
    readonly file: string,
    writable: boolean,
    changed = false,
  ) {
    this.changed = changed
    // (a hot journal, e.g. of a process killed during a commit: rolled back by the next reader,
    // which a read-only connection can't do)
    if (!writable && fs.existsSync(`${file}-journal`)) writable = true
    this.writable = writable
    this.db = writable ? openWritable(file, ["cache", "cache_undo"]) : openSqlite(file, true)
    try {
      this.db.exec("PRAGMA busy_timeout = 60000")
      this.db.exec(`PRAGMA cache_size = -${PARTITION_CACHE_KIB}`)
      this.dataVersionStmt = this.db.prepare("PRAGMA data_version")
      this.dataVersion = readVersion(this.dataVersionStmt)
    } catch (e) {
      this.close()
      throw e
    }
  }

  /** the read statements, undefined while the file has no tables of this version (no entries) */
  private ready() {
    if (this.reads) return this.reads
    // (e.g. a file another thread is creating, or of another version: a writer migrates it)
    this.userVersionStmt ??= this.db.prepare("PRAGMA user_version")
    if (Number(this.userVersionStmt.get().user_version) !== SCHEMA_VERSION) return undefined
    const db = this.db
    this.reads = {
      get: db.prepare("SELECT value FROM cache WHERE name = ? AND key = ?"),
      runs: db.prepare(RUNS_SQL),
      anyOfName: db.prepare("SELECT EXISTS (SELECT 1 FROM cache WHERE name = ?) AS found"),
    }
    return this.reads
  }

  /**
   * reads with `fn` (`missing`: the result without tables), on a writable connection when a hot
   * journal appeared (another process was killed during a commit: a read-only connection fails)
   */
  private read<T>(fn: (reads: ReadStatements) => T, missing: T): T {
    try {
      const reads = this.ready()
      return reads ? fn(reads) : missing
    } catch (e) {
      if (this.writable || !fs.existsSync(`${this.file}-journal`)) throw e
      this.makeWritable()
      const reads = this.ready()
      return reads ? fn(reads) : missing
    }
  }

  /** replaces the read-only connection by one that may write (creates the tables if needed) */
  private makeWritable() {
    if (this.writable) return
    const db = openWritable(this.file, ["cache", "cache_undo"])
    let version: number
    let versionStmt: Statement
    try {
      db.exec("PRAGMA busy_timeout = 60000")
      db.exec(`PRAGMA cache_size = -${PARTITION_CACHE_KIB}`)
      versionStmt = db.prepare("PRAGMA data_version")
      version = readVersion(versionStmt)
    } catch (e) {
      db.close()
      throw e
    }
    // (the new connection's version is read first: a commit after it is seen by the new
    // connection, one before it by the old one)
    try {
      if (readVersion(this.dataVersionStmt) !== this.dataVersion) this.changed = true
    } catch {
      this.changed = true
    }
    try {
      this.db.close()
    } catch {}
    this.db = db
    this.writable = true
    this.dataVersion = version
    this.dataVersionStmt = versionStmt
    this.userVersionStmt = undefined
    this.reads = undefined
  }

  private writeStatements() {
    this.makeWritable()
    const db = this.db
    return (this.writes ??= {
      log: db.prepare(LOG_SQL),
      set: db.prepare("INSERT OR REPLACE INTO cache (name, key, value) VALUES (?, ?, ?)"),
      del: db.prepare("DELETE FROM cache WHERE name = ? AND key = ?"),
      reset: db.prepare("DELETE FROM cache WHERE name = ?"),
      logAll: db.prepare(LOG_ALL_SQL),
      dropRun: db.prepare("DELETE FROM cache_undo WHERE run = ?"),
    })
  }

  /** the runs with undo records in this partition (committed or not) */
  runs(): number[] {
    return this.read((r) => r.runs.all().map((row: any) => Number(row.run)), [])
  }

  /** deletes the undo records of the `committed` runs (in the caller's write transaction) */
  private dropCommitted(committed: ReadonlySet<number>) {
    if (!committed.size) return
    const dropRun = this.writeStatements().dropRun
    for (const run of this.runs()) if (committed.has(run)) dropRun.run(run)
  }

  othersCommitted(): boolean {
    let version: number
    try {
      version = readVersion(this.dataVersionStmt)
    } catch {
      return true
    }
    const changed = this.changed || version !== this.dataVersion
    this.changed = false
    this.dataVersion = version
    return changed
  }

  get(name: string, key: string): Buffer | undefined {
    const row = this.read((r) => r.get.get(name, key), undefined)
    if (!row || row.value == null) return undefined
    const value = row.value as Uint8Array
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  }

  /** `committed`: runs whose undo records are deleted in the same transaction */
  write(rows: PendingWrite[], run: number | undefined, committed: ReadonlySet<number>) {
    let stmts: WriteStatements
    try {
      stmts = this.writeStatements()
    } catch (e) {
      warnWriteFailure(e)
      return
    }
    writeRows(this.db, stmts, rows, run, () => this.dropCommitted(committed))
  }

  /**
   * Reverts the writes of the runs that are not `committed` (only opened for writing when there
   * are some). Returns the number of entries reverted and the runs whose records are left.
   */
  revert(committed: ReadonlySet<number>): { reverted: number; runs: number[] } {
    const runs = this.runs()
    if (runs.every((run) => committed.has(run))) return { reverted: 0, runs }
    this.writeStatements()
    let reverted = 0
    transaction(this.db, () => {
      // (the committed runs' records first: what is left belongs to the runs to revert)
      this.dropCommitted(committed)
      reverted = revertUncommitted(this.db)
    })
    return { reverted, runs: [] }
  }

  /** deletes the entries of cache `name` (only opened for writing when there are some) */
  reset(name: string, run: number | undefined, committed: ReadonlySet<number>) {
    if (!this.read((r) => !!r.anyOfName.get(name).found, false)) return
    const stmts = this.writeStatements()
    if (run === undefined) stmts.reset.run(name)
    else
      transaction(this.db, () => {
        this.dropCommitted(committed)
        stmts.logAll.run(run, name)
        stmts.reset.run(name)
      })
  }

  /** a pragma's value on the connection (tests) */
  pragma(name: string): unknown {
    return Object.values(this.db.prepare(`PRAGMA ${name}`).get())[0]
  }

  close() {
    this.reads = undefined
    this.writes = undefined
    this.userVersionStmt = undefined
    this.db.close()
  }
}

class PartitionedBackend implements CacheBackend {
  /** the open partitions (by index) */
  private partitions: (Partition | undefined)[] = []
  /** the open partitions' indexes, least recently used first */
  private openOrder = new Set<number>()
  /** partitions closed to stay below the limit (their values in the LRUs may be outdated) */
  private closed = new Set<number>()
  /** run ids (`cache_runs`) and commits (`cache_commits`), opened for writing by every thread */
  private meta: SqliteDb
  private newRunStmt: Statement
  private oldRunsStmt: Statement
  private commitStmt: Statement
  private committedStmt: Statement
  private forgetStmt: Statement
  run: number | undefined
  /** buffered writes, like SqliteBackend's (flushed in a transaction per partition) */
  private pending = new Map<string, PendingWrite & { partition: number }>()
  private bytes: PendingBytes | undefined
  private timer: NodeJS.Timeout | undefined

  constructor(readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true })
    this.meta = openWritable(path.join(dir, "meta.sqlite"), ["cache_runs", "cache_commits"])
    try {
      this.meta.exec(TABLES.cache_commits)
      this.newRunStmt = this.meta.prepare("INSERT INTO cache_runs DEFAULT VALUES RETURNING id")
      this.oldRunsStmt = this.meta.prepare("DELETE FROM cache_runs WHERE id < ?")
      this.commitStmt = this.meta.prepare("INSERT OR IGNORE INTO cache_commits (run) VALUES (?)")
      this.committedStmt = this.meta.prepare("SELECT run FROM cache_commits")
      this.forgetStmt = this.meta.prepare("DELETE FROM cache_commits WHERE run = ?")
    } catch (e) {
      this.meta.close()
      throw e
    }
  }

  /** partition `index`, opened read-only (`create`: for writing, created if missing) */
  private partition(index: number, create: boolean): Partition | undefined {
    let partition = this.partitions[index]
    if (partition) {
      if (this.openOrder.size > 1) {
        this.openOrder.delete(index)
        this.openOrder.add(index)
      }
      return partition
    }
    const file = partitionFile(this.dir, index)
    // (a missing partition has no entries: not created by a read)
    if (!create && !fs.existsSync(file)) return undefined
    if (this.openOrder.size >= MAX_OPEN_PARTITIONS) this.closeLeastUsed(1)
    const open = () => new Partition(file, create, this.closed.has(index))
    try {
      try {
        partition = open()
      } catch (e) {
        // (e.g. too many open files: retried with half of the others closed)
        if (!this.openOrder.size) throw e
        this.closeLeastUsed(Math.ceil(this.openOrder.size / 2))
        partition = open()
      }
    } catch (e) {
      if (create) throw e
      // (e.g. removed meanwhile: a miss, opened again by the next read)
      return undefined
    }
    this.partitions[index] = partition
    this.openOrder.add(index)
    this.closed.delete(index)
    return partition
  }

  /** closes the `count` least recently used partitions */
  private closeLeastUsed(count: number) {
    for (const index of [...this.openOrder].slice(0, count)) {
      this.openOrder.delete(index)
      try {
        this.partitions[index]?.close()
      } catch {}
      this.partitions[index] = undefined
      this.closed.add(index)
    }
  }

  /**
   * the partitions on disk, opened (read-only) one at a time: each is used before the next is
   * opened, which may close it again
   */
  private *existing(): Generator<Partition> {
    for (const index of existingPartitions(this.dir)) {
      const partition = this.partition(index, false)
      if (partition) yield partition
    }
  }

  /** a new run id, larger than all before (in a transaction of `meta`) */
  private newRun(): number {
    const run = Number(this.newRunStmt.get().id)
    this.oldRunsStmt.run(run)
    return run
  }

  private allocateRun(): number {
    let run = 0
    transaction(this.meta, () => {
      run = this.newRun()
    })
    return run
  }

  private committed(): Set<number> {
    return new Set(this.committedStmt.all().map((row: any) => Number(row.run)))
  }

  /** the committed runs, none when they can't be read (their records are then kept longer) */
  private committedOrNone(): Set<number> {
    try {
      return this.committed()
    } catch {
      return new Set()
    }
  }

  startRun(): number {
    this.flush()
    let committed = new Set<number>()
    let run = 0
    // (the commits are read with the run's allocation: a run is reverted when it had not
    // committed at the start, as with the single database. A run of another process that commits
    // while the partitions are reverted keeps its writes in those reverted after: like with the
    // single database, that process's later writes are kept and its earlier ones reverted)
    transaction(this.meta, () => {
      committed = this.committed()
      run = this.newRun()
    })
    let reverted = 0
    const left = new Set<number>()
    // every partition on disk (opened for writing only when it has records of runs that did not
    // commit): one transaction per partition, as a key's records are all in its partition. A start
    // that fails in between leaves the records of the other partitions for the next start.
    for (const partition of this.existing()) {
      const result = partition.revert(committed)
      reverted += result.reverted
      for (const r of result.runs) left.add(r)
    }
    // the commits no partition has records of any more (read before the partitions: a commit
    // made meanwhile is kept)
    const forget = [...committed].filter((r) => !left.has(r))
    if (forget.length)
      try {
        transaction(this.meta, () => {
          for (const r of forget) this.forgetStmt.run(r)
        })
      } catch {}
    this.run = run
    return reverted
  }

  nextRun(): number | undefined {
    const run = this.run
    if (run === undefined) return undefined
    this.flush()
    let next: number
    try {
      next = this.allocateRun()
    } catch (e) {
      warnRotationFailure(e)
      return undefined
    }
    this.run = next
    return run
  }

  /**
   * One row in `meta.sqlite`: all of the run's writes, also those query workers made in other
   * partitions, become permanent at once (their records are deleted with later writes)
   */
  commitRun(run: number) {
    try {
      this.commitStmt.run(run)
    } catch (e) {
      // (the next start reverts the run's writes in every partition)
      warnWriteFailure(e)
    }
  }

  /**
   * Only the entry's partition is asked: a value of the entry can only change with a commit of its
   * partition, and every commit of another connection to that file changes its `data_version`.
   * Commits to other partitions change other keys. A partition this backend has not opened yet
   * had no reads: the entry's value came from the write buffer, which wins over what others commit
   * until it is flushed (which opens the partition before writing).
   */
  othersCommitted(name: string, key: string): boolean {
    const index = partitionOf(name, key)
    const partition = this.partitions[index]
    // (closed to stay below the limit: others may have committed meanwhile)
    if (!partition) return this.closed.has(index)
    return partition.othersCommitted()
  }

  get(name: string, key: string): Buffer | undefined {
    const p = this.pending.get(`${name}\0${key}`)
    if (p) return p.value ?? undefined
    return this.partition(partitionOf(name, key), false)?.get(name, key)
  }

  private schedule() {
    if (this.pending.size >= PARTITIONED_PENDING || this.bytes?.full) this.flush()
    else if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), 2000)
      this.timer.unref?.()
    }
  }

  set(name: string, key: string, value: Uint8Array) {
    const bytes = (this.bytes ??= new PendingBytes()).add(value)
    const partition = partitionOf(name, key)
    this.pending.set(`${name}\0${key}`, { name, key, value: bytes, partition })
    this.schedule()
  }

  del(name: string, key: string) {
    const partition = partitionOf(name, key)
    this.pending.set(`${name}\0${key}`, { name, key, value: null, partition })
    this.schedule()
  }

  reset(name: string) {
    this.flush()
    const committed = this.committedOrNone()
    for (const partition of this.existing()) partition.reset(name, this.run, committed)
  }

  flush() {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.pending.size === 0) return
    const byPartition = new Map<number, PendingWrite[]>()
    for (const row of this.pending.values()) {
      let rows = byPartition.get(row.partition)
      if (!rows) byPartition.set(row.partition, (rows = []))
      rows.push(row)
    }
    this.pending.clear()
    const committed = this.committedOrNone()
    // (nothing throws: flush() also runs in a timer)
    for (const [index, rows] of byPartition) {
      let partition: Partition | undefined
      try {
        partition = this.partition(index, true)
      } catch (e) {
        warnWriteFailure(e)
        continue
      }
      partition!.write(rows, this.run, committed)
    }
    this.bytes?.clear()
  }

  /** the value of a pragma on each open partition connection (tests) */
  pragma(name: string): unknown[] {
    return this.partitions.filter((p) => p !== undefined).map((p) => p.pragma(name))
  }

  close() {
    this.flush()
    for (const partition of this.partitions) {
      try {
        partition?.close()
      } catch {}
    }
    this.partitions = []
    this.openOrder.clear()
    this.closed.clear()
    this.meta.close()
  }
}

/**
 * @internal (exported for tests) the value of a pragma on each partition connection of the current
 * cache root that is open
 */
export function partitionPragma(name: string): unknown[] {
  const backend = backends.get(cacheRoot)
  return backend instanceof PartitionedBackend ? backend.pragma(name) : []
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
    if (cacheLayout === "partitioned")
      return new PartitionedBackend(path.join(rootDir, PARTITIONED_PLUGIN_CACHE_DIR))
    db = openSqlite(path.join(rootDir, "caches.sqlite"))
    // (its statements fail e.g. for a file that is not a database: opening it succeeds)
    return new SqliteBackend(db)
  } catch (e) {
    try {
      db?.close()
    } catch {}
    // (caches.sqlite / caches-db is left as it is)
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
  private dropOutdated(backend?: CacheBackend, key?: string) {
    if (backend?.othersCommitted(this.name, key!)) lruGeneration++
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
    if (this.memory.has(key)) this.dropOutdated(backend, key)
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
/** how the plugin cache is stored: one database, or partitions (see `cache-layout.ts`) */
let cacheLayout: CacheLayout = "single"

/**
 * Sets the layout of the plugin cache (before it is opened: the backends opened with another
 * layout are closed). Call `setCacheRoot` after it to drop the caches' decoded values.
 */
export function setCacheLayout(layout: CacheLayout) {
  if (layout === cacheLayout) return
  closeCaches()
  cacheLayout = layout
}

export function getCacheLayout(): CacheLayout {
  return cacheLayout
}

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

/** query workers: logs their writes under the main thread's run (`getCacheRun()` there) */
export function setCacheRun(run: number | undefined) {
  if (run !== undefined) getBackend(cacheRoot).run = run
}

/** the run the writes to the current cache root are logged under */
export function getCacheRun(): number | undefined {
  return backends.get(cacheRoot)?.run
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
 * Flushes the caches and drops their in-memory values – the query workers' heap guard calls it
 * under memory pressure (a memory backend keeps its entries)
 */
export function releaseCaches() {
  persistCaches()
  for (const cache of caches.values()) cache.release()
}

/**
 * The end of a build, of develop or of a query worker: the partitioned layout writes the buffered
 * entries and closes its files, so they are complete and no connection holds them when `.cache` is
 * copied into an image layer (reopened if something reads later). The single layout keeps its
 * connection, as it always did.
 */
export function finishCaches() {
  if (cacheLayout === "partitioned") closeCaches()
}

export function closeCaches() {
  for (const backend of backends.values()) backend.close()
  backends.clear()
  // (a new connection can't tell what other connections committed in the meantime)
  lruGeneration++
}
