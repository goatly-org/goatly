import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { isMainThread } from "node:worker_threads"
import { createSelfContainedNodeCodec, encodeReused, PendingBytes } from "./datastore/codec"
import { reporter } from "./reporter"
import { isBun } from "./utils/runtime"
import { isSerializable, sanitize } from "./utils/serializable"
import {
  getCacheLayout as getEffectiveLayout,
  PARTITIONED_PLUGIN_CACHE_DIR,
  setEffectiveCacheLayout,
  TMP_PREFIX,
  type CacheLayout,
} from "./cache-layout"
import { partitionHash } from "./utils/partition-hash"

/**
 * Gatsby compatible plugin cache (`cache.get/set/del`, `cache.directory`).
 *
 * Storage backend: the runtime's built-in SQLite (`node:sqlite` / `bun:sqlite`) – similar to
 * Gatsby's LMDB cache it is shared by the main process and all query workers, reads are lazy
 * (per key) and writes are incremental (batched transactions). A successful build or develop's
 * close gives back the pages its run freed (`vacuumCaches`). When the database cannot be opened,
 * the entries are kept in memory instead (with a warning): correct within the thread, but neither
 * persisted nor shared with the other threads – the page queries then run in the main thread, and
 * a query worker that cannot open it fails to start (unless it is damaged, below).
 *
 * A damaged database (SQLITE_CORRUPT, SQLITE_NOTADB: e.g. pages lost in a power loss, since it is
 * written with synchronous = OFF) is not repaired: a thread that finds it damaged records that in
 * `.cache` (`recordCacheDamage`), warns, and from then on its reads are misses and its writes are
 * dropped. The next start deletes the whole cache, nodes included, as after a changed cache key
 * (bootstrap): one cold build. Until then the build renders what plugins render without their
 * cache: e.g. a source plugin that misses its sync token fetches everything (with
 * `enableStatefulSourceNodes` it keeps the nodes of items deleted since), and a plugin that hands
 * data from `sourceNodes` to its resolvers through the cache hands a miss. (In the partitioned
 * layout that is meta.sqlite or the run's own file. A committed run file that is missing or damaged
 * is left out with the older files, see `RunFilesBackend`, and recorded too.) An OS crash or a power
 * loss can also leave the files torn without an error (e.g. an index page older than its table's):
 * the next start after one deletes `.cache` (cache-sync.ts).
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
 * restores. Query workers log their writes under the main thread's run. What `gatsby build` writes
 * from its static queries until onPostBuild, also in its query workers, is permanent once written,
 * until the build creates a job (`setPermanentCacheWrites`).
 *
 * With `cacheLayout: "partitioned"` each run writes a SQLite file of its own in `caches-lsm/`, and
 * earlier runs' files are only read (`RunFilesBackend`): the same semantics, except that nothing is
 * permanent once written (a failed build's file is deleted), made for caches kept as image layers or
 * synced file by file. (Another process's commits are seen within a second there, or at the next
 * check of a value served from memory.)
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

/**
 * Whether `e` is SQLite's error for a damaged database file: SQLITE_CORRUPT (11, "database disk
 * image is malformed") or SQLITE_NOTADB (26, "file is not a database"), also as an extended result
 * code. (node:sqlite reports the code as `errcode`, with `code` "ERR_SQLITE_ERROR"; bun:sqlite as
 * `errno`, with `code` "SQLITE_CORRUPT" and the like. Both report the extended code, e.g. 1555 for
 * a duplicate primary key.)
 */
export function isDamagedDatabaseError(e: unknown): boolean {
  const { code, errcode, errno } = (e ?? {}) as {
    code?: unknown
    errcode?: unknown
    errno?: unknown
  }
  const result =
    code === "ERR_SQLITE_ERROR"
      ? errcode
      : typeof code === "string" && code.startsWith("SQLITE_")
        ? errno
        : undefined
  if (typeof result !== "number") return false
  const primary = result & 0xff
  return primary === 11 || primary === 26
}

/** written into `.cache` by a thread that found the cache damaged (it holds the error) */
export const DAMAGE_MARKER = "little-gatsby-cache.damaged"

/** the error a thread recorded in `cacheDir` (`recordCacheDamage`), undefined: none */
export function readCacheDamage(cacheDir: string): string | undefined {
  try {
    return fs.readFileSync(path.join(cacheDir, DAMAGE_MARKER), "utf8") || "found by an earlier run"
  } catch {
    return undefined
  }
}

/** (also set while a run starts: bootstrap reports damage found then, see `startCacheRun`) */
let warnedDamage = false

/**
 * A database of the cache in `cacheDir` (`.cache`) is damaged (`e`, see `isDamagedDatabaseError`),
 * or a file of it is missing: writes the marker for the next start, which deletes the whole cache
 * (errors are ignored: the damage is found again then), and warns once per thread
 */
export function recordCacheDamage(cacheDir: string, e: unknown) {
  const error = String((e as Error)?.message ?? e)
  try {
    fs.writeFileSync(path.join(cacheDir, DAMAGE_MARKER), error)
  } catch {}
  if (warnedDamage) return
  warnedDamage = true
  reporter.warn(
    `The cache is damaged and is deleted at the next start. Until then plugins miss some or all of its entries, so this build's output may be incomplete or outdated: ${error}`,
  )
}

/** where a thread's plugin caches keep their encoded entries (one per cache root) */
interface CacheBackend {
  /** the encoded value, valid until the backend's next write or flush (decode it right away) */
  get(name: string, key: string): Buffer | undefined
  /**
   * whether another connection (another thread or process) committed since the last call: values
   * read before may be outdated. The backend's own commits don't count. `name`/`key`: the entry
   * whose value is about to be served from memory.
   */
  othersCommitted(name: string, key: string): boolean
  /** `value`: the encoded value, copied before set() returns (may be msgpackr's reused buffer) */
  set(name: string, key: string, value: Uint8Array): void
  del(name: string, key: string): void
  reset(name: string): void
  /** writes buffered entries */
  flush(): void
  close(): void
  /** the database is damaged: reads are misses and writes are dropped (see `recordCacheDamage`) */
  readonly damaged: boolean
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
const GET_SQL = "SELECT value FROM cache WHERE name = ? AND key = ?"
const SET_SQL = "INSERT OR REPLACE INTO cache (name, key, value) VALUES (?, ?, ?)"
const DEL_SQL = "DELETE FROM cache WHERE name = ? AND key = ?"
const RESET_SQL = "DELETE FROM cache WHERE name = ?"
const DROP_RUN_SQL = "DELETE FROM cache_undo WHERE run = ?"

/** the value of a `GET_SQL` row */
function rowValue(row: any): Buffer | undefined {
  if (!row || row.value == null) return undefined
  const value = row.value as Uint8Array
  // (a Buffer, not a copy: Buffers in the value are decoded as Buffers then)
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
}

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
  /** logs a key's state before the write (with a run) */
  log?: Statement
  set: Statement
  del: Statement
}

/**
 * Writes `rows` in one transaction, each logged under `run` first. Nothing throws (flushes also
 * run in a timer), and an entry SQLite cannot store (e.g. a constraint or trigger rejects the row)
 * does not discard the other writes of the batch. Returns the error when the database is damaged
 * (after a damaged page SQLite rejects the batch's later statements and its COMMIT), other
 * failures are warned about.
 */
function writeRows(
  db: SqliteDb,
  stmts: WriteStatements,
  rows: PendingWrite[],
  run: number | undefined,
  /** runs first in the transaction (its failure does not stop the writes) */
  before?: () => void,
): unknown {
  try {
    db.exec("BEGIN IMMEDIATE")
  } catch (e) {
    if (isDamagedDatabaseError(e)) return e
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
      if (run !== undefined) stmts.log?.run(run, r.name, r.key)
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
    if (isDamagedDatabaseError(e)) return e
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

/** What the SQLite backends share: the write buffer and the run ids (`cache_runs` of `runsDb`). */
abstract class BufferedBackend implements CacheBackend {
  abstract run: number | undefined
  /**
   * buffered writes (`value`: a view of `bytes`, null: deleted) – flushed in short transactions so
   * concurrent workers rarely wait for the lock. Other threads and processes see them once they
   * are committed.
   */
  private pending = new Map<string, PendingWrite>()
  /** the encoded values of the buffered writes (created on the first write) */
  private bytes: PendingBytes | undefined
  private timer: NodeJS.Timeout | undefined
  private newRunStmt: Statement
  private oldRunsStmt: Statement
  damaged = false

  constructor(
    private readonly runsDb: SqliteDb,
    /** buffered writes that trigger a flush (also bounded in bytes: `PendingBytes.full`) */
    private readonly threshold: number,
    /** the cache root (`.cache`: where the damage marker goes) */
    private readonly rootDir: string,
  ) {
    this.newRunStmt = runsDb.prepare("INSERT INTO cache_runs DEFAULT VALUES RETURNING id")
    // (AUTOINCREMENT keeps the largest id in sqlite_sequence: the rows are not needed)
    this.oldRunsStmt = runsDb.prepare("DELETE FROM cache_runs WHERE id < ?")
  }

  /** the stored value (not a buffered one) */
  protected abstract read(name: string, key: string): Buffer | undefined
  /** writes a batch of buffered rows (never throws: flushes also run in a timer) */
  protected abstract writeBatch(rows: PendingWrite[]): void
  abstract othersCommitted(name: string, key: string): boolean
  abstract reset(name: string): void
  abstract startRun(): number
  abstract commitRun(run: number): void
  abstract close(): void

  /**
   * Whether `e` says that the database is damaged: then it is recorded, and from now on this
   * thread's reads of it are misses and its writes are dropped (after a batch it rejected, the
   * older values of the batch's keys must not be read back)
   */
  damage(e: unknown): boolean {
    if (!isDamagedDatabaseError(e)) return false
    if (!this.damaged) {
      this.damaged = true
      recordCacheDamage(this.rootDir, e)
    }
    return true
  }

  /** a new id, larger than all before (in a transaction of `runsDb`) */
  protected newId(): number {
    const id = Number(this.newRunStmt.get().id)
    this.oldRunsStmt.run(id)
    return id
  }

  /** a new run (in a transaction of `runsDb`) */
  protected newRun(): number {
    return this.newId()
  }

  nextRun(): number | undefined {
    const run = this.run
    if (run === undefined) return undefined
    // (the buffered writes were made before: they belong to `run`)
    this.flush()
    let next = 0
    try {
      transaction(this.runsDb, () => {
        next = this.newRun()
      })
    } catch (e) {
      // (later writes are logged under `run` as well: the next commit or start takes care of them)
      if (!this.damage(e)) warnRotationFailure(e)
      return undefined
    }
    this.run = next
    return run
  }

  get(name: string, key: string): Buffer | undefined {
    if (this.damaged) return undefined
    const p = this.pending.get(`${name}\0${key}`)
    if (p) return p.value ?? undefined
    return this.read(name, key)
  }

  private schedule() {
    if (this.pending.size >= this.threshold || this.bytes?.full) this.flush()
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

  flush() {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.pending.size === 0) return
    const rows = [...this.pending.values()]
    this.pending.clear()
    if (!this.damaged) this.writeBatch(rows)
    // (the rows' views of the pending bytes are not used any more: SQLite copied them)
    this.bytes?.clear()
  }
}

/**
 * `setPermanentCacheWrites` in this thread: the single database's writes are not logged under the
 * run, unless a thread of the build created a job (both read when the writes are written to SQLite)
 */
let permanentWrites = false
/** 1 once a thread of the build created a job (`noteJobCreated`): shared with its query workers */
let jobMark: Int32Array = new Int32Array(new SharedArrayBuffer(4))

class SqliteBackend extends BufferedBackend {
  run: number | undefined
  private getStmt: Statement
  private dropRunStmt: Statement
  private writeStmts: WriteStatements
  private resetStmt: Statement
  private dataVersionStmt: Statement
  private logAllStmt: Statement
  /**
   * `PRAGMA data_version` when it was last read. It changes when another connection commits, not
   * with this connection's own commits.
   */
  private dataVersion: number

  /** `db`: opened with `openWritable(file, "WAL")` in `rootDir` */
  constructor(
    private db: SqliteDb,
    rootDir: string,
  ) {
    super(db, 500, rootDir)
    this.getStmt = db.prepare(GET_SQL)
    this.dropRunStmt = db.prepare(DROP_RUN_SQL)
    this.writeStmts = {
      log: db.prepare(LOG_SQL),
      set: db.prepare(SET_SQL),
      del: db.prepare(DEL_SQL),
    }
    this.resetStmt = db.prepare(RESET_SQL)
    this.dataVersionStmt = db.prepare("PRAGMA data_version")
    this.dataVersion = readVersion(this.dataVersionStmt)
    this.logAllStmt = db.prepare(LOG_ALL_SQL)
  }

  /** the run a write made now is logged under (undefined: permanent once written) */
  private loggedRun(): number | undefined {
    return permanentWrites && !Atomics.load(jobMark, 0) ? undefined : this.run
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
      run = this.newRun()
    })
    this.run = run
    return reverted
  }

  commitRun(run: number) {
    try {
      this.dropRunStmt.run(run)
    } catch (e) {
      // (the next start reverts the run's writes, as after a run that did not persist its nodes)
      if (!this.damage(e)) warnWriteFailure(e)
    }
  }

  // (one database: every commit of another connection counts)
  othersCommitted(): boolean {
    let version: number
    try {
      version = readVersion(this.dataVersionStmt)
    } catch {
      // (e.g. an I/O error: as if something changed, the reads that follow report it)
      return true
    }
    if (version === this.dataVersion) return false
    this.dataVersion = version
    return true
  }

  protected read(name: string, key: string): Buffer | undefined {
    try {
      return rowValue(this.getStmt.get(name, key))
    } catch (e) {
      // (a miss, not an error for the plugin: it computes the value again)
      if (this.damage(e)) return undefined
      throw e
    }
  }

  reset(name: string) {
    this.flush()
    if (this.damaged) return
    const run = this.loggedRun()
    try {
      if (run === undefined) this.resetStmt.run(name)
      else
        transaction(this.db, () => {
          this.logAllStmt.run(run, name)
          this.resetStmt.run(name)
        })
    } catch (e) {
      if (!this.damage(e)) throw e
    }
  }

  protected writeBatch(rows: PendingWrite[]) {
    this.damage(writeRows(this.db, this.writeStmts, rows, this.loggedRun()))
  }

  /** see `vacuumCaches` */
  vacuum() {
    try {
      // (exec: the pragma returns a row per page it frees, and node:sqlite's run() stops at the
      // first. It writes nothing without free pages, or in a database without auto-vacuum)
      this.db.exec("PRAGMA incremental_vacuum")
    } catch (e) {
      // (e.g. a lock timeout: the pages stay free for later writes)
      this.damage(e)
    }
  }

  close() {
    this.flush()
    this.db.close()
  }
}

function userVersion(db: SqliteDb): number {
  return Number(db.prepare("PRAGMA user_version").get().user_version)
}

const readVersion = (stmt: Statement) => Number(stmt.get().data_version)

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
  // the partitioned layout's run files (meta.sqlite): `file` holds the entries of run `run` (a
  // merged file: also of older runs), `bytes` its size once committed
  files:
    "CREATE TABLE files (run INTEGER PRIMARY KEY, file TEXT NOT NULL, bytes INTEGER, committed INTEGER NOT NULL)",
}

type Table = keyof typeof TABLES

/**
 * Creates the tables of a new database, or empties a database of another version (e.g. v8 values:
 * msgpackr can't decode them, so every read would be a miss, and their rows would stay). In one
 * transaction: a thread that opens the database at the same time waits, then finds the current
 * version. `tables`: those of the file (`meta.sqlite` has no entries).
 */
function migrate(db: SqliteDb, tables: Table[], version: number) {
  transaction(db, () => {
    if (userVersion(db) === version) return
    for (const table of Object.keys(TABLES)) db.exec(`DROP TABLE IF EXISTS ${table}`)
    for (const table of tables) db.exec(TABLES[table])
    db.exec(`PRAGMA user_version = ${version}`)
  })
}

/**
 * a connection for writing, closed when it can't be set up (its statements fail e.g. for a file
 * that is not a database: opening it succeeds). `journalMode`: WAL for the single database, DELETE
 * for the partitioned layout's `meta.sqlite` (no `-wal`/`-shm` files next to it).
 */
function openWritable(
  file: string,
  journalMode: "WAL" | "DELETE",
  tables: Table[] = ["cache", "cache_runs", "cache_undo"],
  version = SCHEMA_VERSION,
): SqliteDb {
  const db = openSqlite(file)
  try {
    db.exec("PRAGMA busy_timeout = 60000")
    // (before journal_mode: switching a new database to WAL is a write transaction, which
    // fsyncs 4 times with the default synchronous = FULL)
    db.exec("PRAGMA synchronous = OFF")
    // a new single database gives free pages back (`vacuumCaches`): set before journal_mode = WAL
    // writes its first page. Not on an existing one: the pragma can't change its layout there
    // (that takes a VACUUM, which rewrites the file and needs it to itself), and on one created
    // with it the pragma writes (it waits for the lock, and the other connections drop their
    // decoded values)
    if (journalMode === "WAL" && Number(db.prepare("PRAGMA page_count").get().page_count) === 0)
      db.exec("PRAGMA auto_vacuum = INCREMENTAL")
    db.exec(`PRAGMA journal_mode = ${journalMode}`)
    if (userVersion(db) !== version) migrate(db, tables, version)
    return db
  } catch (e) {
    try {
      db.close()
    } catch {}
    throw e
  }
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
 * `closeCaches` (nothing is persisted, and the other threads don't see them). None when it is
 * `damaged`: its entries are misses until the next start deletes it.
 */
class MemoryBackend implements CacheBackend {
  private entries = new Map<string, Buffer>()

  /** `error`: why the database could not be opened */
  constructor(
    readonly error: string,
    readonly damaged = false,
  ) {}

  get(name: string, key: string): Buffer | undefined {
    return this.entries.get(`${name}\0${key}`)
  }

  // (a single thread's entries)
  othersCommitted() {
    return false
  }

  set(name: string, key: string, value: Uint8Array) {
    // (a copy of its own: `value` may be msgpackr's reused buffer)
    if (!this.damaged) this.entries.set(`${name}\0${key}`, Buffer.from(value))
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
 * The partitioned layout (`cacheLayout: "partitioned"`): a build only creates files, and only the
 * small manifest `caches-lsm/meta.sqlite` is rewritten. Made for caches that travel as image layers
 * or are synced file by file, where a file that changes is copied whole:
 *
 * - each run writes its entries into a SQLite file of its own, `run-<run>.sqlite`, created when the
 *   run starts (the threads have it open) and removed again by the commit or close when nothing
 *   was written. Its row in `files` is inserted before the file exists, with `committed = 0`: a
 *   commit sets it to 1, so all of the run's
 *   writes, also those of query workers, become permanent at once. A start deletes the files of
 *   the runs that did not commit (also another live process's run, as with the single database).
 * - files of committed runs are never written again, only read, newest first: a run's entry wins
 *   over older ones, a tombstone is a deleted entry, and a `reset()` (`cache_resets`) hides the
 *   cache's entries in older files. A file other than the oldest is only probed when a hash of the
 *   key is in its filter (built at its first use); the oldest, largest one (the base) always is.
 * - after a commit (`mergeCacheRuns`), files are merged in size tiers: while the newest is at least
 *   a quarter of the next older one, or there are more than `MERGE.maxFiles`, the two are merged
 *   into a new file and deleted. A merge into the base (a rewrite of the whole cache) only happens
 *   once newer files reach about a quarter of it.
 * - a listed file that is missing or damaged (a torn copy of `.cache`) is left out with the older
 *   files, so no outdated value is read: their keys are misses, the next merge unlists them, and
 *   the next start deletes the cache (`recordCacheDamage`).
 * - the threads share the run's file (busy timeout), with a rollback journal: no `-wal`/`-shm`
 *   files, and the `-journal` of a write is deleted at its commit.
 */
const MERGE = { maxFiles: 12, ratio: 4 }

/** @internal (tests) the merge thresholds, `undefined`: the defaults */
export function setMergePolicy(policy?: Partial<typeof MERGE>) {
  Object.assign(MERGE, { maxFiles: 12, ratio: 4 }, policy)
}

/** (1: run files) the version of `meta.sqlite`: files of another version are not listed any more */
const MANIFEST_VERSION = 1

const RUN_FILE = /^run-\d+(-\d+)?\.sqlite$/

/** unlisted run files and merge outputs this old are removed by a start (younger: being written) */
const STALE_MS = 10 * 60_000

/** the page cache of a merge (KiB): the index of the entries is built in random order */
const MERGE_CACHE_KIB = 64 * 1024

// a rowid table, as the single database's (see `TABLES.cache`). `tombstone` 1: deleted in the run
const RUN_TABLES = [
  "CREATE TABLE IF NOT EXISTS cache (name TEXT NOT NULL, key TEXT NOT NULL, value BLOB, tombstone INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (name, key))",
  "CREATE TABLE IF NOT EXISTS cache_resets (name TEXT PRIMARY KEY)",
]

const ROW_SQL = "SELECT value, tombstone FROM cache WHERE name = ? AND key = ?"
// (a run that is still written: also whether another thread reset the cache in it)
const OPEN_ROW_SQL = `SELECT value, tombstone FROM cache WHERE name = ?1 AND key = ?2
  UNION ALL SELECT NULL, 2 FROM cache_resets WHERE name = ?1 ORDER BY 2 LIMIT 1`

const runFileName = (run: number) => `run-${run}.sqlite`

/** how often reads look for files other processes committed or merged (ms) */
let RELIST_MS = 1000

/** @internal (tests) how often reads list the files, `undefined`: the default */
export function setRelistInterval(ms = 1000) {
  RELIST_MS = ms
}

/** removes a run file and what SQLite may have left next to it (fails silently: Windows, EBUSY) */
function removeRunFile(file: string) {
  for (const suffix of ["", "-journal", "-wal", "-shm"])
    try {
      fs.rmSync(file + suffix, { force: true })
    } catch {}
}

/** the entries a run file holds (0 when it can't be read) */
function countEntries(file: string): number {
  let db: SqliteDb | undefined
  try {
    // (for writing: a hot journal, of a process killed while writing, is rolled back first)
    if (!fs.existsSync(file)) return 0
    db = openSqlite(file)
    return Number(
      db
        .prepare("SELECT (SELECT count(*) FROM cache) + (SELECT count(*) FROM cache_resets) AS n")
        .get().n,
    )
  } catch {
    return 0
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

/**
 * a listed file that is missing (e.g. merged by another process, or a torn restore) or damaged
 * (an empty or partly copied file)
 */
class MissingFile extends Error {
  constructor(readonly file: string) {
    super(`missing plugin cache file ${file}`)
  }
}

/**
 * whether a read failed because the file is not a complete run file (empty, truncated, not a
 * database), not for a reason that may pass (out of file descriptors, a lock): SQLITE_CORRUPT,
 * SQLITE_NOTADB, SQLITE_IOERR_SHORT_READ, or a missing table (`errcode`: node, `errno`: Bun)
 */
function isDamaged(e: unknown): boolean {
  const code = Number((e as any)?.errcode ?? (e as any)?.errno)
  if (code === 522) return true
  const primary = code & 0xff
  return (
    primary === 11 ||
    primary === 26 ||
    (primary === 1 && /no such table/.test(String((e as Error)?.message)))
  )
}

/** a run of this thread that is not committed: its file is written by this and other threads */
class OpenRun {
  private db: SqliteDb | undefined
  private rowStmt: Statement | undefined
  private writes: (WriteStatements & { reset: Statement; resetName: Statement }) | undefined
  private dataVersionStmt: Statement | undefined
  private dataVersion = 0
  /** whether the file may have appeared since it was found missing (another thread created it) */
  stale = true
  /** whether this thread wrote to the file, created it */
  wrote = false
  created = false

  constructor(
    readonly run: number,
    readonly file: string,
  ) {}

  /** opens the file when it exists (checked again once `stale`), whether it is open */
  private open(): boolean {
    if (this.db) return true
    if (!this.stale) return false
    this.stale = false
    if (!fs.existsSync(this.file)) return false
    this.connect()
    return true
  }

  private connect() {
    const db = openSqlite(this.file)
    try {
      db.exec("PRAGMA busy_timeout = 60000")
      db.exec("PRAGMA synchronous = OFF")
      this.dataVersionStmt = db.prepare("PRAGMA data_version")
      this.dataVersion = readVersion(this.dataVersionStmt)
    } catch (e) {
      try {
        db.close()
      } catch {}
      throw e
    }
    this.db = db
  }

  /** the entry in the run: a value, null (deleted or reset in the run), undefined (not written) */
  get(name: string, key: string): Buffer | null | undefined {
    if (!this.open()) return undefined
    try {
      // (no tables yet: another thread is creating the file)
      this.rowStmt ??= this.db!.prepare(OPEN_ROW_SQL)
    } catch {
      return undefined
    }
    const row = this.rowStmt.get(name, key)
    if (!row) return undefined
    return row.tombstone ? null : rowValue(row)
  }

  /**
   * the statements to write with, the file and its tables created if needed (in a transaction: the
   * threads may create it at the same time). `created`: called when this thread created the file.
   */
  writable(created: () => void) {
    if (this.writes) return this.writes
    const existed = fs.existsSync(this.file)
    if (!this.db) this.connect()
    const db = this.db!
    transaction(db, () => {
      for (const sql of RUN_TABLES) db.exec(sql)
    })
    if (!existed) {
      this.created = true
      created()
    }
    this.writes = {
      set: db.prepare(
        "INSERT OR REPLACE INTO cache (name, key, value, tombstone) VALUES (?, ?, ?, 0)",
      ),
      del: db.prepare(
        "INSERT OR REPLACE INTO cache (name, key, value, tombstone) VALUES (?, ?, NULL, 1)",
      ),
      reset: db.prepare(RESET_SQL),
      resetName: db.prepare("INSERT OR IGNORE INTO cache_resets (name) VALUES (?)"),
    }
    return this.writes
  }

  /** writes in one transaction (never throws): the error when the file is damaged */
  write(rows: PendingWrite[]): unknown {
    this.wrote = true
    return writeRows(this.db!, this.writes!, rows, undefined)
  }

  reset(name: string) {
    this.wrote = true
    const { reset, resetName } = this.writes!
    transaction(this.db!, () => {
      resetName.run(name)
      reset.run(name)
    })
  }

  /** whether another connection wrote to the file since the last call (a new file counts) */
  othersCommitted(): boolean {
    if (!this.db) return this.open()
    let version: number
    try {
      version = readVersion(this.dataVersionStmt!)
    } catch {
      return true
    }
    if (version === this.dataVersion) return false
    this.dataVersion = version
    return true
  }

  /** whether the file is missing or has no entries (false when it can't be read) */
  isEmpty(): boolean {
    try {
      if (!this.db) {
        if (!fs.existsSync(this.file)) return true
        this.connect()
      }
      return !this.db!.prepare(
        "SELECT EXISTS (SELECT 1 FROM cache) OR EXISTS (SELECT 1 FROM cache_resets) AS found",
      ).get().found
    } catch {
      return false
    }
  }

  close() {
    this.rowStmt = this.writes = this.dataVersionStmt = undefined
    try {
      this.db?.close()
    } catch {}
    this.db = undefined
    this.stale = true
  }
}

/** a committed run file (read-only, opened at its first read) */
class RunFile {
  private db: SqliteDb | undefined
  private rowStmt: Statement | undefined
  /** the sorted `partitionHash` of its entries' names and keys (tombstones included) */
  private hashes: Uint32Array | undefined
  private resetNames: Set<string> | undefined

  constructor(
    readonly run: number,
    readonly file: string,
    readonly bytes: number,
  ) {}

  /** runs a read of the file: a missing or damaged one throws `MissingFile` */
  private read<T>(fn: (db: SqliteDb) => T): T {
    try {
      return fn(this.connection())
    } catch (e) {
      if (isDamaged(e) || !fs.existsSync(this.file)) throw new MissingFile(path.basename(this.file))
      throw e
    }
  }

  private connection(): SqliteDb {
    if (this.db) return this.db
    const db = openSqlite(this.file, true)
    // the shared lock is kept after the first read: nobody writes the file again, and taking it
    // for each read costs as much as the lookup itself
    try {
      db.exec("PRAGMA locking_mode = EXCLUSIVE")
    } catch {}
    this.db = db
    return db
  }

  /** the entry's row (`value`, `tombstone`), undefined: not in the file */
  row(name: string, key: string): any {
    return this.read((db) => (this.rowStmt ??= db.prepare(ROW_SQL)).get(name, key) ?? undefined)
  }

  /** whether the file may have an entry with this `partitionHash` (also deleted) */
  mayHave(hash: number): boolean {
    if (!this.hashes) {
      const rows = this.read((db) => db.prepare("SELECT name, key FROM cache").all())
      const hashes = new Uint32Array(rows.length)
      for (let i = 0; i < rows.length; i++) hashes[i] = partitionHash(rows[i].name, rows[i].key)
      this.hashes = hashes.sort()
    }
    const hashes = this.hashes
    let lo = 0
    let hi = hashes.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (hashes[mid]! < hash) lo = mid + 1
      else hi = mid
    }
    return hashes[lo] === hash
  }

  /** whether the file's runs reset cache `name` (its entries in older files are gone) */
  wasReset(name: string): boolean {
    this.resetNames ??= new Set(
      this.read((db) => db.prepare("SELECT name FROM cache_resets").all()).map(
        (row: any) => row.name as string,
      ),
    )
    return this.resetNames.has(name)
  }

  /** whether every page of the file can be read (reads all of it) */
  intact(): boolean {
    try {
      return this.read((db) => db.prepare("PRAGMA quick_check").get().quick_check === "ok")
    } catch (e) {
      return !(e instanceof MissingFile)
    }
  }

  close() {
    this.rowStmt = undefined
    try {
      this.db?.close()
    } catch {}
    this.db = undefined
  }
}

let warnedDiscardedRun = false

/** the partitioned layout's backend (see above), one per thread and cache root */
class RunFilesBackend extends BufferedBackend {
  /** this thread's runs that are not committed, the one written to first */
  private open: OpenRun[] = []
  /** the committed files, newest first (the last one: the base) */
  private files: RunFile[] = []
  private byName = new Map<string, RunFile>()
  /**
   * listed files found missing or damaged: left out, with the older files, until the manifest no
   * longer lists them (a merge drops them)
   */
  private lost = new Set<string>()
  /** `PRAGMA data_version` of `meta` when the files were listed */
  private metaVersion: number | undefined
  /** the list was reloaded after another connection changed it (for `othersCommitted`) */
  private listChanged = false
  /** when a read last checked whether the list changed (`performance.now()`) */
  private checked = -Infinity
  /** a start that failed: the main thread starts the run at the first write (`ensureRun`) */
  private unstarted = false
  /** when `ensureRun` may try again (`performance.now()`): each try may wait the busy timeout */
  private retryAt = 0
  private stmts: Record<
    | "metaVersion"
    | "list"
    | "insert"
    | "uncommitted"
    | "deleteUncommitted"
    | "row"
    | "commit"
    | "deleteRow"
    | "touch"
    | "inputs"
    | "merged",
    Statement
  >

  constructor(
    readonly dir: string,
    private meta: SqliteDb,
  ) {
    super(meta, 500, path.dirname(dir))
    const prepare = (sql: string) => meta.prepare(sql)
    this.stmts = {
      metaVersion: prepare("PRAGMA data_version"),
      list: prepare("SELECT run, file, bytes, committed FROM files ORDER BY run DESC"),
      insert: prepare("INSERT INTO files (run, file, committed) VALUES (?, ?, 0)"),
      uncommitted: prepare("SELECT file FROM files WHERE committed = 0"),
      deleteUncommitted: prepare("DELETE FROM files WHERE committed = 0"),
      row: prepare("SELECT committed FROM files WHERE run = ?"),
      commit: prepare("UPDATE files SET committed = 1, bytes = ? WHERE run = ?"),
      deleteRow: prepare("DELETE FROM files WHERE run = ?"),
      // (changes `data_version` for the other connections: they look for the run's file again)
      touch: prepare("UPDATE files SET bytes = 0 WHERE run = ? AND committed = 0"),
      inputs: prepare(
        "SELECT count(*) AS n FROM files WHERE committed = 1 AND ((run = ? AND file = ?) OR (run = ? AND file = ?))",
      ),
      merged: prepare("INSERT INTO files (run, file, bytes, committed) VALUES (?, ?, ?, 1)"),
    }
    // (closed and opened again in the same thread, e.g. by `finishCaches`: still the same runs)
    for (const run of keptRuns.get(dir) ?? []) this.open.push(this.openRun(run))
  }

  get run(): number | undefined {
    return this.open[0]?.run
  }

  set run(run: number | undefined) {
    if (run === this.run) return
    this.flush()
    if (run === undefined) {
      for (const r of this.open) r.close()
      this.open = []
    } else this.open.unshift(this.openRun(run))
  }

  override nextRun(): number | undefined {
    const run = super.nextRun()
    // (created right away: query workers of the run open it when they start)
    if (run !== undefined) this.writable(false)
    return run
  }

  private openRun(run: number) {
    return new OpenRun(run, path.join(this.dir, runFileName(run)))
  }

  // (the row first, the file later: a start that deletes the files of runs that did not commit
  // never misses one being created. A file the new id names is not one of this manifest's runs: a
  // manifest that is gone or went back left it (a torn copy of `.cache`, a power loss), and the run
  // must not take its writes for its own)
  protected override newRun(): number {
    const run = super.newRun()
    this.stmts.insert.run(run, runFileName(run))
    removeRunFile(path.join(this.dir, runFileName(run)))
    return run
  }

  /** lists the committed files again (keeps the open ones) */
  private load() {
    let rows: any[]
    try {
      // (the version first: a change made while listing is seen by the next check)
      this.metaVersion = readVersion(this.stmts.metaVersion)
      rows = this.stmts.list.all()
    } catch {
      return
    }
    const files: RunFile[] = []
    const listed = new Set<string>()
    // (an older file may hold an outdated value of a key the lost one overwrote: its keys are
    // misses only when the older files are left out too)
    let hidden = false
    for (const row of rows) {
      const name = row.file as string
      listed.add(name)
      if (row.committed && this.lost.has(name)) hidden = true
      if (!row.committed || hidden) continue
      let file = this.byName.get(name)
      if (!file) {
        file = new RunFile(Number(row.run), path.join(this.dir, name), Number(row.bytes ?? 0))
        this.byName.set(name, file)
      }
      files.push(file)
    }
    for (const [name, file] of this.byName)
      if (!files.includes(file)) {
        file.close()
        this.byName.delete(name)
      }
    for (const name of this.lost) if (!listed.has(name)) this.lost.delete(name)
    this.files = files
    for (const r of this.open) r.stale = true
  }

  /** lists the files again when another connection changed the list; whether it did */
  private refresh(): boolean {
    this.checked = performance.now()
    let version: number
    try {
      version = readVersion(this.stmts.metaVersion)
    } catch {
      return false
    }
    if (version === this.metaVersion) return false
    this.load()
    this.listChanged = true
    return true
  }

  startRun(): number {
    this.flush()
    this.unstarted = true
    let run = 0
    let discarded: string[] = []
    // every run that did not commit is discarded, also one of another process that is still
    // running (as with the single database: its writes are lost, no locking between processes)
    transaction(this.meta, () => {
      discarded = this.stmts.uncommitted.all().map((row: any) => row.file as string)
      this.stmts.deleteUncommitted.run()
      run = this.newRun()
    })
    this.unstarted = false
    for (const r of this.open) r.close()
    this.open = [this.openRun(run)]
    this.writable(false)
    let reverted = 0
    for (const name of discarded) {
      const file = path.join(this.dir, name)
      reverted += countEntries(file)
      removeRunFile(file)
    }
    this.removeUnlisted()
    this.load()
    return reverted
  }

  /** removes old run files the manifest doesn't list, and merge outputs a process left */
  private removeUnlisted() {
    let names: string[]
    let listed: Set<string>
    try {
      names = fs.readdirSync(this.dir)
      listed = new Set(this.stmts.list.all().map((row: any) => row.file as string))
    } catch {
      return
    }
    const now = Date.now()
    for (const name of names) {
      const base = name.replace(/-(journal|wal|shm)$/, "")
      if (!(RUN_FILE.test(base) && !listed.has(base)) && !name.startsWith(TMP_PREFIX)) continue
      try {
        if (now - fs.statSync(path.join(this.dir, name)).mtimeMs > STALE_MS)
          fs.rmSync(path.join(this.dir, name), { force: true })
      } catch {}
    }
  }

  /**
   * Also commits this thread's earlier runs that are not committed (a persist that failed): their
   * writes were made before these nodes were persisted too. (No open run is then older than a
   * committed file, so the open runs are read first.)
   */
  commitRun(run: number) {
    const runs = [run, ...this.open.filter((r) => r.run < run).map((r) => r.run)]
    const files = runs.map((r) => {
      const file = path.join(this.dir, runFileName(r))
      const own = this.open.find((o) => o.run === r)
      const wrote = !!own?.wrote
      // (created when the run started: a run that wrote nothing leaves no file)
      if (own?.isEmpty()) {
        own.close()
        removeRunFile(file)
      }
      try {
        return { run: r, file, wrote, bytes: fs.statSync(file).size as number | undefined }
      } catch {
        return { run: r, file, wrote, bytes: undefined }
      }
    })
    const discarded: string[] = []
    try {
      transaction(this.meta, () => {
        for (const { run, file, wrote, bytes } of files) {
          const row = this.stmts.row.get(run)
          // (another process's start discarded the run, or deleted its file: its entries are
          // misses)
          if (!row || (wrote && bytes === undefined)) {
            if (bytes !== undefined || wrote) discarded.push(file)
            if (row) this.stmts.deleteRow.run(run)
          } else if (row.committed) continue
          // (a run that wrote nothing has no file)
          else if (bytes === undefined) this.stmts.deleteRow.run(run)
          else this.stmts.commit.run(bytes, run)
        }
      })
    } catch (e) {
      // (the next start discards the runs, as after a run that did not persist its nodes)
      if (!this.damage(e)) warnWriteFailure(e)
      return
    }
    for (const file of discarded) removeRunFile(file)
    if (discarded.length && !warnedDiscardedRun) {
      warnedDiscardedRun = true
      reporter.warn(
        "The plugin cache entries of this run were discarded by another process that started meanwhile",
      )
    }
    this.open = this.open.filter((r) => {
      if (!runs.includes(r.run)) return true
      r.close()
      return false
    })
    this.load()
  }

  // (the files of committed runs don't change: only the list and the open runs' files)
  othersCommitted(): boolean {
    let changed = this.refresh() || this.listChanged
    this.listChanged = false
    for (const r of this.open) if (r.othersCommitted()) changed = true
    return changed
  }

  protected read(name: string, key: string): Buffer | undefined {
    for (;;) {
      try {
        return this.lookup(name, key)
      } catch (e) {
        // (e.g. a damaged page of the run's own file: a miss, not an error for the plugin)
        if (this.damage(e)) return undefined
        if (!(e instanceof MissingFile)) throw e
        // merged by another process (maybe again since): listed anew. Missing or damaged in a
        // current list (e.g. a torn copy): left out with the older files, their keys are misses.
        if (!this.refresh()) this.markLost(e.file)
      }
    }
  }

  private markLost(name: string) {
    this.lost.add(name)
    this.load()
    this.listChanged = true
    // (it may have held what the nodes depend on, e.g. a source plugin's sync token)
    recordCacheDamage(
      path.dirname(this.dir),
      `the plugin cache file ${name} is missing or damaged (an incomplete copy of .cache?)`,
    )
  }

  /**
   * Reads check the list at most once per `RELIST_MS`: asking `meta.sqlite` costs about as much as
   * a lookup. The threads of a run share its file, which is always read, and a merged file that is
   * gone is listed anew; a value served from memory is checked every time (`othersCommitted`).
   */
  private lookup(name: string, key: string): Buffer | undefined {
    if (performance.now() - this.checked >= RELIST_MS) this.refresh()
    for (const r of this.open) {
      const value = r.get(name, key)
      if (value !== undefined) return value ?? undefined
    }
    const files = this.files
    let hash: number | undefined
    for (let i = 0; i < files.length; i++) {
      const file = files[i]!
      const base = i === files.length - 1
      if (base || file.mayHave((hash ??= partitionHash(name, key)))) {
        const row = file.row(name, key)
        if (row) return row.tombstone ? undefined : rowValue(row)
      }
      // (the base has nothing older to hide)
      if (!base && file.wasReset(name)) return undefined
    }
    return undefined
  }

  /**
   * Starts the run after a start that failed (main thread), without discarding the runs that did
   * not commit: their files are not read, and the next start discards them. Returns the run.
   */
  ensureRun(): number | undefined {
    if (this.open.length || !this.unstarted || !isMainThread) return this.run
    if (performance.now() < this.retryAt) return undefined
    let run = 0
    try {
      transaction(this.meta, () => {
        run = this.newRun()
      })
    } catch (e) {
      this.retryAt = performance.now() + 30_000
      warnWriteFailure(e)
      return undefined
    }
    this.unstarted = false
    this.open = [this.openRun(run)]
    this.writable(false)
    return run
  }

  /**
   * The run's file, created if needed (tells the other threads: they look for it again). The main
   * thread creates it when the run starts, so the threads have it open (an empty one is removed
   * by the commit or close).
   */
  private writable(warn = true): OpenRun | undefined {
    if (!this.open.length) this.ensureRun()
    const current = this.open[0]
    if (!current) {
      if (warn) warnWriteFailure(new Error("no run was started"))
      return undefined
    }
    try {
      current.writable(() => {
        try {
          this.stmts.touch.run(current.run)
        } catch {}
      })
    } catch (e) {
      if (!this.damage(e) && warn) warnWriteFailure(e)
      return undefined
    }
    return current
  }

  protected writeBatch(rows: PendingWrite[]) {
    this.damage(this.writable()?.write(rows))
  }

  reset(name: string) {
    this.flush()
    if (this.damaged) return
    try {
      this.writable()?.reset(name)
    } catch (e) {
      if (!this.damage(e)) warnWriteFailure(e)
    }
  }

  /** merges files in size tiers (main thread, after a commit) */
  merge() {
    this.flush()
    // (bounded: each merge removes a file, unless another process adds more meanwhile)
    for (let i = 0; i < 64; i++) {
      this.load()
      // (a merge into what is left of the files would drop tombstones that hide older entries)
      if (this.lost.size && !this.dropLost()) return
      const [newer, older] = this.files
      if (!newer || !older) return
      if (this.files.length <= MERGE.maxFiles && newer.bytes * MERGE.ratio < older.bytes) return
      if (!this.mergePair(newer, older, this.files.length === 2)) return
    }
  }

  /**
   * Unlists the lost files and the older ones (left out of reads already), so merges go on with
   * the files after them: the oldest of those becomes the base.
   */
  private dropLost(): boolean {
    const dropped: string[] = []
    try {
      transaction(this.meta, () => {
        let drop = false
        for (const row of this.stmts.list.all()) {
          if (!row.committed) continue
          if (this.lost.has(row.file)) drop = true
          if (!drop) continue
          this.stmts.deleteRow.run(row.run)
          dropped.push(row.file)
        }
      })
    } catch {
      return false
    }
    // (closes them: no longer listed)
    this.load()
    for (const name of dropped) removeRunFile(path.join(this.dir, name))
    return true
  }

  /**
   * Merges two adjacent files into a new one, listed instead of them in one transaction. `intoBase`:
   * `older` is the base (tombstones and resets have nothing older to hide). Returns whether it did,
   * or found the list changed or an input lost (the next round goes on from the new list).
   */
  private mergePair(newer: RunFile, older: RunFile, intoBase: boolean): boolean {
    let seq = 0
    try {
      transaction(this.meta, () => {
        seq = this.newId()
      })
    } catch {
      return false
    }
    const name = `run-${newer.run}-${seq}.sqlite`
    const out = path.join(this.dir, name)
    const tmp = path.join(this.dir, `${TMP_PREFIX}merge-${newer.run}-${seq}.sqlite`)
    try {
      // (ATTACH would create a missing one. Merged by another process meanwhile: listed anew.)
      const missing = [newer, older].find((f) => !fs.existsSync(f.file))
      if (missing) {
        if (!this.refresh()) this.markLost(path.basename(missing.file))
        return true
      }
      const db = openSqlite(tmp)
      try {
        db.exec("PRAGMA journal_mode = OFF")
        db.exec("PRAGMA synchronous = OFF")
        db.exec(`PRAGMA cache_size = -${MERGE_CACHE_KIB}`)
        for (const sql of RUN_TABLES) db.exec(sql)
        db.prepare("ATTACH DATABASE ? AS newer").run(newer.file)
        db.prepare("ATTACH DATABASE ? AS older").run(older.file)
        db.exec("BEGIN")
        db.exec(
          `INSERT INTO cache SELECT name, key, value, tombstone FROM older.cache
           WHERE name NOT IN (SELECT name FROM newer.cache_resets)${intoBase ? " AND tombstone = 0" : ""}`,
        )
        db.exec("INSERT OR REPLACE INTO cache SELECT name, key, value, tombstone FROM newer.cache")
        if (intoBase) db.exec("DELETE FROM cache WHERE tombstone = 1")
        else
          db.exec(
            "INSERT OR IGNORE INTO cache_resets SELECT name FROM older.cache_resets UNION SELECT name FROM newer.cache_resets",
          )
        db.exec("COMMIT")
        db.exec("DETACH DATABASE newer")
        db.exec("DETACH DATABASE older")
      } finally {
        db.close()
      }
      // (a new name: no file is ever overwritten, readers of the inputs keep reading them)
      fs.renameSync(tmp, out)
    } catch (e) {
      removeRunFile(tmp)
      if (process.env.LITTLE_GATSBY_VERBOSE) console.warn("could not merge plugin cache files", e)
      // (a damaged input would fail every merge: lost, dropped by the next round)
      const damaged = isDamaged(e) && [newer, older].find((f) => !f.intact())
      if (!damaged) return false
      this.markLost(path.basename(damaged.file))
      return true
    }
    let swapped = false
    try {
      const bytes = fs.statSync(out).size
      transaction(this.meta, () => {
        // (another process may have merged them meanwhile)
        const { n } = this.stmts.inputs.get(
          newer.run,
          path.basename(newer.file),
          older.run,
          path.basename(older.file),
        )
        if (Number(n) !== 2) return
        this.stmts.deleteRow.run(newer.run)
        this.stmts.deleteRow.run(older.run)
        this.stmts.merged.run(newer.run, name, bytes)
        swapped = true
      })
    } catch {}
    if (!swapped) {
      removeRunFile(out)
      return false
    }
    newer.close()
    older.close()
    removeRunFile(newer.file)
    removeRunFile(older.file)
    return true
  }

  close() {
    this.flush()
    keptRuns.set(
      this.dir,
      this.open.map((r) => r.run),
    )
    for (const r of this.open) {
      // (created when the run started, nothing written: not left in `.cache`, created again by
      // a later write)
      const empty = isMainThread && r.created && r.isEmpty()
      r.close()
      if (empty) removeRunFile(r.file)
    }
    for (const file of this.byName.values()) file.close()
    this.byName.clear()
    this.files = []
    this.meta.close()
  }
}

/** the runs of a closed `RunFilesBackend` (by directory), for the next one in the thread */
const keptRuns = new Map<string, number[]>()

/** merges the partitioned plugin cache's run files in size tiers (main thread, after a commit) */
export function mergeCacheRuns() {
  const backend = backends.get(cacheRoot)
  if (isMainThread && backend instanceof RunFilesBackend) backend.merge()
}

/**
 * The end of a successful build or of develop (after the commit): the single database gives back
 * the pages the run freed (e.g. those of the undo log's copies of values it overwrote), so the file
 * shrinks to its entries when the WAL is checkpointed (at the close, unless another process has it
 * open). Only a database created with auto_vacuum = INCREMENTAL (`openWritable`): an older one
 * keeps them for later writes until the cache is deleted. (Not after a failed build: the next
 * start's revert and writes reuse them. The partitioned layout's run files are written once.)
 */
export function vacuumCaches() {
  const backend = backends.get(cacheRoot)
  if (backend instanceof SqliteBackend) backend.vacuum()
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
    if (getEffectiveLayout() === "partitioned") {
      const dir = path.join(rootDir, PARTITIONED_PLUGIN_CACHE_DIR)
      fs.mkdirSync(dir, { recursive: true })
      db = openWritable(
        path.join(dir, "meta.sqlite"),
        "DELETE",
        ["cache_runs", "files"],
        MANIFEST_VERSION,
      )
      return new RunFilesBackend(dir, db)
    }
    db = openWritable(path.join(rootDir, "caches.sqlite"), "WAL")
    return new SqliteBackend(db, rootDir)
  } catch (e) {
    try {
      db?.close()
    } catch {}
    // (caches.sqlite / caches-lsm is left as it is)
    const error = String((e as Error)?.message ?? e)
    const damaged = isDamagedDatabaseError(e)
    if (damaged) recordCacheDamage(rootDir, e)
    else warnOpenFailure(error)
    return new MemoryBackend(error, damaged)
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

/**
 * Sets the layout in effect (`getCacheLayout()` in cache-layout.ts), also of the plugin cache:
 * backends opened with another layout are closed. Call `setCacheRoot` after it to drop the caches'
 * decoded values.
 */
export function setCacheLayout(layout: CacheLayout) {
  if (layout === getEffectiveLayout()) return
  closeCaches()
  setEffectiveCacheLayout(layout)
}

export { getEffectiveLayout as getCacheLayout }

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
 * threads use – not when it could not be opened (`error`), then they are kept in memory, nor when
 * this thread found it damaged (`damaged`: its reads are misses, the others' may not be).
 */
export function openPluginCache(): { shared: boolean; error?: string; damaged?: boolean } {
  const backend = getBackend(cacheRoot)
  if (backend.damaged) return { shared: false, damaged: true }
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
  const message = (e as Error)?.message ?? e
  if (getEffectiveLayout() === "partitioned")
    // (the files of runs that did not commit are never read)
    return reporter.warn(
      `The plugin cache could not start its run: ${message}. It is started at the first write.`,
    )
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
  // (logged again, also after a build in this process that failed while its writes were permanent)
  permanentWrites = false
  jobMark = new Int32Array(new SharedArrayBuffer(4))
  // (damage found here is recorded without a warning: bootstrap deletes the cache then)
  warnedDamage = true
  const backend = getBackend(cacheRoot)
  let reverted = 0
  try {
    reverted = backend.startRun()
  } catch (e) {
    // (e.g. another process held the lock for longer than the busy timeout: the single layout's
    // writes are permanent once written then, the partitioned layout starts the run at the first
    // write)
    backend.run = undefined
    if (!(backend instanceof BufferedBackend && backend.damage(e))) warnRunFailure(e)
  }
  warnedDamage = false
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
  const backend = backends.get(cacheRoot)
  // (query workers ask before the main thread may have written)
  return backend instanceof RunFilesBackend ? backend.ensureRun() : backend?.run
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
 * From `on` until `off` (or the next `startCacheRun`), what this thread writes to the plugin cache
 * is permanent once written (single layout; the partitioned layout writes it into the run's file):
 * `gatsby build` from its static queries until onPostBuild, and its query workers. Sourcing is over
 * then, and what resolvers write is a memo of node contents (gatsby-transformer-remark keys its
 * HTML by content digest), which must hold up in a later run with changed nodes anyway. Not once
 * the build created a job, in any thread (`noteJobCreated`): a memo may name the job's output, e.g.
 * remark's AST with gatsby-remark-images' srcset, which a failed build leaves unwritten, and
 * another thread may derive a memo from it (remark's HTML). Not for develop: a refresh can source
 * nodes while its queries run. A key the run wrote before still goes back to its state before the
 * run.
 */
export function setPermanentCacheWrites(on: boolean) {
  if (getEffectiveLayout() === "partitioned") return
  // (the buffered writes were made before the switch)
  persistCaches()
  permanentWrites = on
}

/**
 * createJobV2: from now on, every thread of the build logs its plugin cache writes (marked before
 * the plugin writes a memo that names the job's output, so before another thread can read it)
 */
export function noteJobCreated() {
  Atomics.store(jobMark, 0, 1)
}

/** the build's job mark (main thread), for its query workers' `setJobMark` */
export function getJobMark(): Int32Array {
  return jobMark
}

/** query workers: share the main thread's job mark (`getJobMark()` there) */
export function setJobMark(mark: Int32Array | undefined) {
  if (mark) jobMark = mark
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
 * The end of develop or of a query worker: the partitioned layout writes the buffered entries and
 * closes its files, so they are complete and no connection holds them when `.cache` is copied into
 * an image layer (reopened if something reads later). The single layout keeps its connection, as it
 * always did. (persistState closes both, at the end of a build too.)
 */
export function finishCaches() {
  if (getEffectiveLayout() === "partitioned") closeCaches()
}

export function closeCaches() {
  for (const backend of backends.values()) backend.close()
  backends.clear()
  // (a new connection can't tell what other connections committed in the meantime)
  lruGeneration++
}
