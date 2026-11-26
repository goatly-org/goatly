import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { isMainThread } from "node:worker_threads"
import { createSelfContainedNodeCodec, encodeReused, PendingBytes } from "./datastore/codec"
import { reporter } from "./reporter"
import { syncDirectory, syncFile } from "./utils/fsync"
import { isBun } from "./utils/runtime"
import { isSerializable, sanitize } from "./utils/serializable"

/**
 * Gatsby compatible plugin cache (`cache.get/set/del`, `cache.directory`).
 *
 * Storage backend: the runtime's built-in SQLite (`node:sqlite` / `bun:sqlite`) – similar to
 * Gatsby's LMDB cache it is shared by the main process and all query workers, reads are lazy
 * (per key) and writes are incremental (batched transactions).
 *
 * A damaged database (SQLITE_CORRUPT, SQLITE_NOTADB: e.g. pages lost in a power loss, since it is
 * written with synchronous = OFF) is deleted and created again as soon as no other thread has it
 * open: right away when the main thread finds it damaged before it starts query workers (while
 * sourcing, in develop: the run's later writes go to the new one), else when the next run starts
 * (`startCacheRun`, before plugins and query workers use it). Until then, a thread that finds it
 * damaged records that next to it (caches.sqlite.damaged), a read that fails is a miss (the plugin
 * computes the value again), and the writes it can't take stay in that thread's memory (up to 32 MB,
 * misses beyond): SQLite rejects every statement of a batch after the first damaged page, and the
 * thread must not read back the older values the database still has (the other threads do; in
 * `gatsby build` they are resolver memos, see `withPermanentCacheWrites`, and the main thread runs
 * the page queries itself when it holds such writes before the workers start).
 * When the database cannot be opened for another reason (permissions, a directory in its place …),
 * the entries are kept in memory instead, with a warning, on every run until that is fixed: correct
 * within the thread, but neither persisted nor shared with the other threads – the page queries
 * then run in the main thread, and a query worker that cannot open it fails to start.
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
 * Durability: the database is written with synchronous = OFF, without fsync. (NORMAL would keep
 * the database itself intact after a power loss, but not keep it from getting ahead of the nodes,
 * which are written without fsync too: the marker below is needed anyway, and with it NORMAL only
 * adds fsyncs to every checkpoint of the run.) A process that ends, also by a crash or a kill,
 * loses nothing: the OS writes the files out later. An OS crash or a power loss can leave any mix
 * of older and newer pages on disk: a damaged database (see above), one whose index sends a lookup
 * to another entry's row without an error (a lookup compares the row's key: damaged too), or a
 * run's commit without its nodes. So the main thread marks a run's writes as unsynced
 * (caches.sqlite.unsynced, with the boot of the system, on disk before the run's first write:
 * `startCacheRun`) until the run ends (`finishCacheRun`: the database closed and synced, the node
 * store's files synced, then the marker removed). A start that finds a marker of another boot
 * deletes the database, and bootstrap the rest of the cache (the nodes, cache.directory, the state
 * of the rendered pages), before this run's marker replaces that one; one of this boot (the
 * process was killed) keeps it. Suspend and hibernation keep the boot (its id, and the time it
 * started). Not covered: public/ and the files plugins write to cache.directory (e.g.
 * gatsby-core-utils' downloads) are not synced at the end of a run (after an unclean shutdown
 * during one, all pages are rendered again, the rest of public/ is kept); a process that still
 * writes when another one on the same .cache finishes; a drive whose write cache is lost (Bun's
 * fsync on macOS doesn't flush it, Node's uses F_FULLFSYNC: a few full flushes of the drive at the
 * end of each run, not measured); a VM resumed from a snapshot of a running system; boot times
 * that moved by less than 2 minutes (where there is no boot id, i.e. not on Linux).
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

/** SQLite's primary result codes for a damaged database file */
const SQLITE_CORRUPT = 11
const SQLITE_NOTADB = 26

/**
 * Whether `e` is SQLite's error for a damaged database file: SQLITE_CORRUPT ("database disk image
 * is malformed") or SQLITE_NOTADB ("file is not a database"), also as an extended result code.
 * (node:sqlite reports the code as `errcode`, with `code` "ERR_SQLITE_ERROR"; bun:sqlite as `errno`,
 * with `code` "SQLITE_CORRUPT" and the like. Both report the extended code, e.g. 1555 for a
 * duplicate primary key.)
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
  return primary === SQLITE_CORRUPT || primary === SQLITE_NOTADB
}

export const errorMessage = (e: unknown) => String((e as Error)?.message ?? e)

/** a lookup of `key` found the row of another entry: the database is damaged */
const wrongRowError = (name: string, key: string) =>
  new Error(
    `database disk image is malformed (the lookup of key "${key}" of cache "${name}" found another entry's row)`,
  )

/**
 * The files of an SQLite database (by the database's name), deleted together: a WAL or rollback
 * journal left next to a new database would be applied to it
 */
export const SQLITE_FILE_SUFFIXES = ["", "-wal", "-shm", "-journal"]

const DATABASE = "caches.sqlite"
/**
 * Written next to the database by a thread that found it damaged (it holds the error): the next
 * start deletes the database
 */
const DAMAGE_MARKER = `${DATABASE}.damaged`
/**
 * The database's files in a cache root, deleted together (the damage marker last: it stays when the
 * database can't be deleted)
 */
export const DATABASE_FILES = [
  ...SQLITE_FILE_SUFFIXES.map((suffix) => DATABASE + suffix),
  DAMAGE_MARKER,
]

/**
 * Deletes the database files of `rootDir` (its connections closed first: SQLite deletes the WAL of
 * the last connection that closes, by its name). Returns the error when one could not be deleted.
 */
function deleteDatabaseFiles(rootDir: string): unknown {
  try {
    for (const file of DATABASE_FILES) fs.rmSync(path.join(rootDir, file), { force: true })
  } catch (e) {
    return e ?? new Error("could not delete the database")
  }
  return undefined
}

/**
 * The main thread started query workers in this run, which open the database as well (`gatsby
 * build`): from then on a damaged database is replaced by the next start, not right away
 */
let sharedWithWorkers = false

/**
 * The bytes of the writes a thread keeps when the damaged database rejects them (`unsaved`), as many
 * as the write buffer holds: beyond that they are kept as misses (the copies are not on the V8 heap,
 * which the query workers' heap guard measures)
 */
const UNSAVED_BYTES = 32 * 1024 * 1024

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
  /** drops what is only kept for reuse (under memory pressure) */
  release(): void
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

/** a buffered write (`value`: a view of the pending bytes, null: deleted) */
interface PendingWrite {
  name: string
  key: string
  value: Buffer | null
}

class SqliteBackend implements CacheBackend {
  private db!: SqliteDb
  private getStmt!: Statement
  private setStmt!: Statement
  private delStmt!: Statement
  private resetStmt!: Statement
  private dataVersionStmt!: Statement
  private logStmt!: Statement
  private logAllStmt!: Statement
  private commitStmt!: Statement
  private newRunStmt!: Statement
  private oldRunsStmt!: Statement
  run: number | undefined
  /**
   * `PRAGMA data_version` when it was last read. It changes when another connection commits, not
   * with this connection's own commits.
   */
  private dataVersion!: number
  /**
   * buffered writes – flushed in short transactions so concurrent workers rarely wait for the lock.
   * Other threads and processes see them once they are committed.
   */
  private pending = new Map<string, PendingWrite>()
  /** the encoded values of the buffered writes (created on the first write) */
  private bytes: PendingBytes | undefined
  private timer: NodeJS.Timeout | undefined
  /** the cache root (where the damage marker goes) */
  private readonly rootDir: string
  /** a statement found the database damaged (recorded for the next start) */
  private damaged = false
  /** the damaged database was replaced by a new one in this run (not done twice) */
  private replaced = false
  /**
   * Writes the damaged database could not take (null: a miss – deleted, beyond UNSAVED_BYTES, or
   * dropped under memory pressure): this thread reads them instead of the older values the database
   * may still have, until a later write of the key is committed. (Kept for the run: the next start
   * replaces the database.)
   */
  private unsaved = new Map<string, Buffer | null>()
  /** the bytes of the values in `unsaved` */
  private unsavedBytes = 0

  constructor(db: SqliteDb, rootDir: string) {
    this.rootDir = rootDir
    this.connect(db)
  }

  /** whether this thread holds writes the damaged database could not take */
  get holdsUnsaved(): boolean {
    return this.unsaved.size > 0
  }

  /** sets up the connection `db` (throws e.g. for a file that is not a database) */
  private connect(db: SqliteDb) {
    this.db = db
    db.exec("PRAGMA busy_timeout = 60000")
    db.exec("PRAGMA journal_mode = WAL")
    db.exec("PRAGMA synchronous = OFF")
    if (userVersion(db) !== SCHEMA_VERSION) migrate(db)
    // `same`: whether the row the index sends the lookup to is the entry's own – no error from
    // SQLite otherwise, e.g. an index page older than the table's after a power loss. Its name and
    // key are read from the table, by the rowid the index has (a plain `WHERE name = ? AND key = ?`
    // takes them from the index), and compared in SQL: a key read back into JavaScript can differ
    // from the one bound (a lone surrogate is stored as U+FFFD, node:sqlite cuts text at a NUL).
    // (An index entry whose row is missing is a miss then, not SQLITE_CORRUPT: the next write of
    // the key reports it.)
    this.getStmt = db.prepare(
      "SELECT value, name = ?1 AND key = ?2 AS same FROM cache WHERE rowid = (SELECT rowid FROM cache WHERE name = ?1 AND key = ?2)",
    )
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

  /**
   * Handles a statement's error `e` if it says that the database is damaged (else undefined): the
   * database is replaced by a new one right away when no other thread has it open ("replaced"),
   * else that is recorded for the next start, which replaces it ("recorded": not now, other threads
   * and processes have it open, and most of its entries can still be read). `damaged`: whether it
   * does (e.g. a lookup that found another entry's row).
   */
  private damage(
    e: unknown,
    damaged = isDamagedDatabaseError(e),
  ): "replaced" | "recorded" | undefined {
    if (!damaged) return undefined
    if (this.replace(e)) return "replaced"
    if (!this.damaged) {
      this.damaged = true
      recordDamage(this.rootDir, e)
    }
    return "recorded"
  }

  /**
   * Replaces the damaged database by a new one (empty: the plugins compute what they had cached
   * again) – in the main thread before it starts query workers, the only connection of this
   * process: e.g. while sourcing, or in develop. The run's later writes go to the new database,
   * logged under the same run, so nothing reads the older values of the damaged one any more.
   * (A process running next to this one keeps the deleted file, as when bootstrap deletes the
   * caches.) Returns false when that is not possible: another thread may have it open, it was
   * replaced in this run already (the new one is damaged as well, e.g. a failing disk), or it could
   * not be deleted (then the damaged one is open again, or no database when that fails: reads are
   * misses, writes are dropped).
   */
  private replace(e: unknown): boolean {
    if (!isMainThread || sharedWithWorkers || this.replaced) return false
    this.replaced = true
    try {
      this.db.close()
    } catch {}
    // (the values read from it are gone)
    lruGeneration++
    const notDeleted = deleteDatabaseFiles(this.rootDir)
    let db: SqliteDb | undefined
    try {
      db = openSqlite(path.join(this.rootDir, DATABASE))
      this.connect(db)
    } catch {
      try {
        db?.close()
      } catch {}
      return false
    }
    if (notDeleted !== undefined) return false
    // (later runs get larger ids, see allocateRun)
    if (this.run !== undefined)
      try {
        this.db.prepare("INSERT INTO cache_runs (id) VALUES (?)").run(this.run)
      } catch {}
    reporter.warn(replacedMessage(errorMessage(e)))
    return true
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
    // (a new run: a database damaged in this one is replaced right away again)
    this.replaced = false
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
    for (;;) {
      try {
        transaction(this.db, () => {
          next = this.allocateRun()
        })
        break
      } catch (e) {
        // (replaced right away: allocated in the new database. Else later writes are logged under
        // `run` as well: the next commit or start takes care of them)
        const damage = this.damage(e)
        if (damage === "replaced") continue
        if (!damage) warnRotationFailure(e)
        return undefined
      }
    }
    this.run = next
    return run
  }

  commitRun(run: number) {
    try {
      this.commitStmt.run(run)
    } catch (e) {
      // (the next start reverts the run's writes, as after a run that did not persist its nodes – a
      // new database has none of them)
      if (!this.damage(e)) warnWriteFailure(e)
    }
  }

  private readDataVersion(): number {
    return Number(this.dataVersionStmt.get().data_version)
  }

  othersCommitted(): boolean {
    let version: number
    try {
      version = this.readDataVersion()
    } catch (e) {
      // (e.g. an I/O error: as if something changed, the reads that follow report it)
      this.damage(e)
      return true
    }
    if (version === this.dataVersion) return false
    this.dataVersion = version
    return true
  }

  get(name: string, key: string): Buffer | undefined {
    const id = `${name}\0${key}`
    const p = this.pending.get(id)
    if (p) return p.value ?? undefined
    if (this.unsaved.size) {
      const value = this.unsaved.get(id)
      if (value !== undefined) return value ?? undefined
    }
    let row: any
    try {
      row = this.getStmt.get(name, key)
    } catch (e) {
      // a miss, not an error for the plugin (it computes the value again): e.g. a damaged page
      if (!this.damage(e)) warnReadFailure(e)
      return undefined
    }
    if (!row || row.value == null) return undefined
    if (!row.same) {
      // (a miss: it is another entry's value)
      this.damage(wrongRowError(name, key), true)
      return undefined
    }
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
    for (;;) {
      const run = this.loggedRun()
      try {
        if (run === undefined) this.resetStmt.run(name)
        else
          transaction(this.db, () => {
            this.logAllStmt.run(run, name)
            this.resetStmt.run(name)
          })
        break
      } catch (e) {
        // (replaced right away: done in the new database. Else the plugin gets the error: the
        // entries it wants gone could still be read, here and in the other threads)
        if (this.damage(e) !== "replaced") throw e
      }
    }
    for (const id of this.unsaved.keys()) if (id.startsWith(`${name}\0`)) this.keepUnsaved(id)
  }

  /**
   * Keeps a copy of `value` as the unsaved write of `id` (null: a miss), or forgets it (undefined:
   * the database has a newer value). Beyond UNSAVED_BYTES a value is kept as a miss.
   */
  private keepUnsaved(id: string, value?: Uint8Array | null) {
    const old = this.unsaved.get(id)
    if (old) this.unsavedBytes -= old.byteLength
    if (value === undefined) {
      this.unsaved.delete(id)
      return
    }
    const kept =
      value && this.unsavedBytes + value.byteLength <= UNSAVED_BYTES ? Buffer.from(value) : null
    if (kept) this.unsavedBytes += kept.byteLength
    this.unsaved.set(id, kept)
  }

  flush() {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.pending.size === 0) return
    const rows = [...this.pending.values()]
    this.pending.clear()
    // nothing may throw from here (flush() also runs in a timer)
    let result: ReturnType<SqliteBackend["write"]>
    // (once more into the new database when the damaged one was replaced right away)
    do result = this.write(rows)
    while (result.damage !== undefined && this.damage(result.damage) === "replaced")
    if (result.damage !== undefined) {
      // (recorded: this thread reads them from memory, the database may still have older values)
      for (const r of rows) this.keepUnsaved(`${r.name}\0${r.key}`, r.value)
    } else {
      // (written: the database has the newer values. Or dropped, e.g. after a lock timeout: this
      // thread reads the older ones, as the others do – a miss where it holds an unsaved write, which
      // is newer than what the database has)
      if (this.unsaved.size)
        for (const r of rows) {
          const id = `${r.name}\0${r.key}`
          if (result.error === undefined) this.keepUnsaved(id)
          else if (this.unsaved.has(id)) this.keepUnsaved(id, null)
        }
      if (result.error !== undefined) warnWriteFailure(result.error)
    }
    // (the rows' views of the pending bytes are not used any more: SQLite or `unsaved` copied them)
    this.bytes?.clear()
  }

  /**
   * Writes `rows` in one transaction (nothing throws). An entry SQLite cannot store (e.g. a
   * constraint or trigger rejects the row) does not discard the other writes of the batch. Returns
   * why the batch was not written: `damage`, the database is damaged (SQLite rejects every
   * statement after the first damaged page, and COMMIT: rolled back), or `error` (e.g. a lock
   * timeout or a full disk: the batch is dropped).
   */
  private write(rows: PendingWrite[]): { damage?: unknown; error?: unknown } {
    try {
      this.db.exec("BEGIN IMMEDIATE")
    } catch (e) {
      return isDamagedDatabaseError(e) ? { damage: e } : { error: e }
    }
    let failures = 0
    let first: { name: string; key: string; error: unknown } | undefined
    /** why the transaction is rolled back */
    let failure: unknown
    const run = this.loggedRun()
    for (const r of rows) {
      try {
        // (logged first: a write whose previous state could not be logged is not made)
        if (run !== undefined) this.logStmt.run(run, r.name, r.key)
        if (r.value) this.setStmt.run(r.name, r.key, r.value)
        else this.delStmt.run(r.name, r.key)
      } catch (error) {
        if (isDamagedDatabaseError(error)) {
          failure = error
          break
        }
        failures++
        first ??= { name: r.name, key: r.key, error }
      }
    }
    if (failure === undefined) {
      try {
        this.db.exec("COMMIT")
        if (first && process.env.LITTLE_GATSBY_VERBOSE)
          console.warn(
            `could not write ${failures} of ${rows.length} cache entries (first: key ${first.key} of cache "${first.name}")`,
            first.error,
          )
        return {}
      } catch (e) {
        failure = e
      }
    }
    try {
      this.db.exec("ROLLBACK")
    } catch {}
    if (isDamagedDatabaseError(failure)) return { damage: failure }
    // (e.g. a full disk: SQLite rolled back the transaction when a statement failed)
    return { error: first?.error ?? failure }
  }

  release() {
    // (read as misses then, not as the older values the database may still have)
    for (const id of this.unsaved.keys()) this.unsaved.set(id, null)
    this.unsavedBytes = 0
  }

  close() {
    this.flush()
    try {
      this.db.close()
    } catch {
      // (closed already: a replacement could not set up the new database – node:sqlite throws)
    }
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
    `The plugin cache could not be written, cache entries are dropped: ${errorMessage(e)}`,
  )
}

let warnedRotationFailure = false

/** a node persist could not start a new run (lock timeout …): warns once per thread */
function warnRotationFailure(e: unknown) {
  if (warnedRotationFailure) return
  warnedRotationFailure = true
  reporter.warn(
    `The plugin cache could not start a new run: ${errorMessage(e)}. This run's cache writes become permanent with a later save of its nodes, or are reverted by the next start.`,
  )
}

let warnedReadFailure = false

/** an entry could not be read (I/O error, lock timeout …): warns once per thread */
function warnReadFailure(e: unknown) {
  if (warnedReadFailure) return
  warnedReadFailure = true
  reporter.warn(
    `The plugin cache could not be read, cache entries are treated as missing: ${errorMessage(e)}`,
  )
}

let warnedDamage = false

/**
 * The database of `rootDir` is damaged: records it next to the database for the next start, which
 * deletes it (`startCacheRun`), and warns. Once per run: by the thread that records it first (or
 * can't), not by every query worker that finds the damage as well.
 */
function recordDamage(rootDir: string, e: unknown) {
  const error = errorMessage(e)
  try {
    fs.writeFileSync(path.join(rootDir, DAMAGE_MARKER), error, { flag: "wx" })
  } catch (writeError) {
    // (another thread recorded it, and warned)
    if ((writeError as NodeJS.ErrnoException)?.code === "EEXIST") return
  }
  if (warnedDamage) return
  warnedDamage = true
  reporter.warn(
    `The plugin cache is damaged and is deleted at the next start. Until then the entries it can't read are cache misses, and the writes it can't take stay in the memory of the thread that made them (other threads may read older values): ${error}`,
  )
}

/** the warning about a damaged database that was deleted (and replaced by a new one) */
export function replacedMessage(error: string): string {
  return `The plugin cache was damaged and has been deleted, plugins compute what they had cached again: ${error}`
}

/** the error a thread recorded when it found the database of `rootDir` damaged (undefined: none) */
function recordedDamage(rootDir: string): string | undefined {
  let error: string
  try {
    error = fs.readFileSync(path.join(rootDir, DAMAGE_MARKER), "utf8")
  } catch {
    return undefined
  }
  return error.trim() || "found by an earlier run"
}

/**
 * Written next to the database by `startCacheRun` before the run's first write, and removed by
 * `finishCacheRun` once what the run wrote (to the database and the node store) is on disk. It holds
 * the boot of the system and the process: a marker of another boot means that the system restarted
 * before the run's writes were synced (an OS crash or power loss while it ran, or a reboot after it
 * was killed), so the database may be damaged in ways SQLite doesn't notice, and ahead of the nodes.
 */
const UNSYNCED_MARKER = `${DATABASE}.unsynced`

/** the cache root whose unsynced marker this process wrote (its run is not finished) */
let unsyncedRoot: string | undefined

/** the run `finishCacheRun` ended: its cache root, and the id its last writes were logged under */
let finishedRun: { rootDir: string; run: number | undefined } | undefined

/**
 * The boot of the system: Linux's boot id, elsewhere the time it booted (ms, from the clock and the
 * uptime: it moves with adjustments of the clock, see sameBoot)
 */
function currentBoot(): string | number {
  try {
    const id = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
    if (id) return id
  } catch {}
  return Math.round(Date.now() - os.uptime() * 1000)
}

/** boot times at most this far apart are the same boot (a wrong "another boot" costs one empty cache) */
const BOOT_TIME_TOLERANCE = 2 * 60 * 1000

function sameBoot(boot: unknown, current: string | number): boolean {
  if (typeof boot === "number" && typeof current === "number")
    return Math.abs(boot - current) <= BOOT_TIME_TOLERANCE
  return boot === current
}

/** the unsynced marker of `rootDir` (null: none; {}: one that can't be read, e.g. a torn one) */
function readUnsynced(rootDir: string): { boot?: unknown; pid?: unknown } | null {
  let marker: unknown
  try {
    marker = JSON.parse(fs.readFileSync(path.join(rootDir, UNSYNCED_MARKER), "utf8"))
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "ENOENT" ? null : {}
  }
  return marker && typeof marker === "object" ? marker : {}
}

/**
 * The run whose unsynced marker `rootDir` holds, when it was written in another boot of the system
 * (e.g. "process 1234"): the system restarted before that run's writes were synced. Undefined: no
 * marker, or one of this boot (that process was killed or crashed: the OS still has its writes, and
 * the undo log reverts what the run did not commit). A marker that can't be read counts as one of
 * another boot.
 */
function unsyncedRun(rootDir: string): string | undefined {
  const marker = readUnsynced(rootDir)
  if (!marker || sameBoot(marker.boot, currentBoot())) return undefined
  return typeof marker.pid === "number" ? `process ${marker.pid}` : "an earlier run"
}

/**
 * Writes the unsynced marker of `rootDir` for this process, through to the disk: before any write of
 * the run can get there. (When it can't be written, e.g. to a read-only directory, the run goes on
 * without one.)
 */
function markUnsynced(rootDir: string) {
  const file = path.join(rootDir, UNSYNCED_MARKER)
  try {
    fs.mkdirSync(rootDir, { recursive: true })
    // (renamed into place: a marker left half written by a full disk, or read so by a start next
    // to this one, would count as one of another boot)
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ boot: currentBoot(), pid: process.pid }))
    fs.renameSync(`${file}.tmp`, file)
    unsyncedRoot = rootDir
    syncFile(file)
    syncDirectory(rootDir)
  } catch {}
}

/**
 * The backend when the database cannot be opened: keeps the encoded entries in memory until
 * `closeCaches` (nothing is persisted, and the other threads don't see them)
 */
class MemoryBackend implements CacheBackend {
  private entries = new Map<string, Buffer>()

  /**
   * `error`: why the database could not be opened, `damaged`: because it is damaged (the next
   * start deletes it)
   */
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

  // (its entries are the only copy)
  release() {}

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

/**
 * the database could not be opened (permissions, a directory in its place …, or it is damaged and
 * could not be deleted): warns once (a query worker fails to start instead)
 */
function warnOpenFailure(error: string) {
  if (warnedOpenFailure || !isMainThread) return
  warnedOpenFailure = true
  reporter.warn(
    `The plugin cache could not be opened, cache entries are kept in memory and not saved (on every run until the cause is fixed): ${error}`,
  )
}

/** the backend of each cache root (also a memory backend: opening is not retried on every call) */
const backends = new Map<string, CacheBackend>()

/**
 * The backend of `rootDir`, opened on first use. When the database can't be opened, the memory
 * backend's failure is reported (`report`), or left to the caller.
 */
function getBackend(rootDir: string, report = true): CacheBackend {
  let backend = backends.get(rootDir)
  if (!backend) {
    backend = openBackend(rootDir)
    backends.set(rootDir, backend)
    if (finishedRun?.rootDir === rootDir) {
      // used again after its run ended (e.g. by a watcher after develop's close()): the writes are
      // logged under the run's last id (the next start reverts them) and unsynced again, until the
      // process exits
      backend.run = finishedRun.run
      finishedRun = undefined
      markUnsynced(rootDir)
    }
    if (report && backend instanceof MemoryBackend) {
      // (a damaged database is left as it is: other threads and processes may have it open)
      if (backend.damaged) recordDamage(rootDir, backend.error)
      else warnOpenFailure(backend.error)
    }
  }
  return backend
}

function openBackend(rootDir: string): CacheBackend {
  let db: SqliteDb | undefined
  try {
    fs.mkdirSync(rootDir, { recursive: true })
    db = openSqlite(path.join(rootDir, DATABASE))
    // (its statements fail e.g. for a file that is not a database: opening it succeeds)
    return new SqliteBackend(db, rootDir)
  } catch (e) {
    try {
      db?.close()
    } catch {}
    return new MemoryBackend(errorMessage(e), isDamagedDatabaseError(e))
  }
}

/**
 * Closes the backend of `rootDir` and deletes its database, the WAL and the damage marker (at the
 * start of a run, before plugins and query workers use it). Returns false when the files could not
 * be deleted (warned).
 */
function deleteDatabase(rootDir: string, damage: string): boolean {
  try {
    backends.get(rootDir)?.close()
  } catch {}
  backends.delete(rootDir)
  // (a new connection can't tell what the old database held)
  lruGeneration++
  const notDeleted = deleteDatabaseFiles(rootDir)
  if (notDeleted === undefined) return true
  reporter.warn(
    `The plugin cache is damaged (${damage}) and could not be deleted, the cache entries it can't read are treated as missing: ${errorMessage(notDeleted)}`,
  )
  return false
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
        `cache "${this.name}": could not encode the value of key "${key}": ${errorMessage(e)}`,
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
 * threads use – not when it could not be opened (`error`), then they are kept in memory, nor when
 * this thread holds writes the damaged database could not take (only this thread reads them).
 */
export function openPluginCache(): { shared: boolean; error?: string } {
  const backend = getBackend(cacheRoot)
  if (backend instanceof MemoryBackend) return { shared: false, error: backend.error }
  if (backend instanceof SqliteBackend && backend.holdsUnsaved)
    return { shared: false, error: "it is damaged, and this thread holds writes it could not take" }
  return { shared: true }
}

/**
 * The main thread starts query workers (`gatsby build`), which open the database as well: from now
 * on a damaged database is left to the next start, not replaced right away
 */
export function shareCachesWithWorkers() {
  sharedWithWorkers = true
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
    `The plugin cache could not revert the entries written after the last run that saved its nodes: ${errorMessage(e)}. Source plugins may miss content for this run (until \`gatsby clean\`).`,
  )
}

export interface CacheRunStart {
  /** the number of entries reverted */
  reverted: number
  /** the database was damaged and has been replaced by a new one: the error */
  replaced?: string
  /**
   * the database has been replaced by a new one because the system restarted after a run wrote to
   * it without syncing: that run (e.g. "process 1234", see `unsyncedRun`; instead of `replaced`
   * when it was damaged as well)
   */
  unsynced?: string
}

/**
 * Starts the run of the plugin caches in the current cache root (main thread, before plugins and
 * query workers use them): reverts what was written and never committed, then logs this run's
 * writes until `commitCacheRun`. A damaged database (recorded by a thread that found it damaged,
 * or it can't be opened or reverted because it is) is deleted first and created again: the run's
 * other threads don't use it yet. So is a database whose unsynced marker is of another boot of the
 * system, and `deleteUnsynced` then deletes what else that run wrote (bootstrap: the nodes …)
 * before this run's marker replaces that one. (A process running next to this one keeps the
 * deleted file, as when bootstrap deletes the caches.) The unsynced marker of this run is on disk
 * before its first write is (see `finishCacheRun`). Returns what the caller reports (once
 * gatsby-config's reporter is set up).
 */
export function startCacheRun(deleteUnsynced?: () => void): CacheRunStart {
  // (the query workers of an earlier build in this process are gone)
  sharedWithWorkers = false
  finishedRun = undefined
  let damage = recordedDamage(cacheRoot)
  // (also when a damage marker has the database deleted anyway: what else that run wrote goes too)
  const unsynced = unsyncedRun(cacheRoot)
  if (damage === undefined && unsynced === undefined) {
    markUnsynced(cacheRoot)
    try {
      return { reverted: beginRun(getBackend(cacheRoot, false)) }
    } catch (e) {
      damage = errorMessage(e)
    }
  }
  const deleted = deleteDatabase(
    cacheRoot,
    damage ?? `${unsynced} wrote to it without syncing, and the system has restarted since`,
  )
  // (a marker of another boot stays until what that run wrote is deleted: when the database could
  // not be deleted, or the process ends before `deleteUnsynced` did, the next start tries again)
  if (deleted && unsynced !== undefined) deleteUnsynced?.()
  if (deleted || unsynced === undefined) markUnsynced(cacheRoot)
  const backend = getBackend(cacheRoot, false)
  let reverted = 0
  try {
    reverted = beginRun(backend)
  } catch (e) {
    // (still damaged: it could not be deleted)
    if (backend instanceof MemoryBackend) warnOpenFailure(backend.error)
    else {
      backend.run = undefined
      warnRunFailure(e)
    }
  }
  if (!deleted) return { reverted }
  return unsynced !== undefined ? { reverted, unsynced } : { reverted, replaced: damage }
}

/**
 * Starts the run of `backend` (see `startCacheRun`) and returns the number of entries reverted.
 * Throws when the database is damaged, other failures are warned about.
 */
function beginRun(backend: CacheBackend): number {
  if (backend instanceof MemoryBackend) {
    if (backend.damaged) throw new Error(backend.error)
    warnOpenFailure(backend.error)
    return 0
  }
  let reverted: number
  try {
    reverted = backend.startRun()
  } catch (e) {
    if (isDamagedDatabaseError(e)) throw e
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
 * under memory pressure (a memory backend keeps its entries; the writes a damaged database could
 * not take are read as misses then)
 */
export function releaseCaches() {
  persistCaches()
  for (const backend of backends.values()) backend.release()
  for (const cache of caches.values()) cache.release()
}

export function closeCaches() {
  for (const backend of backends.values()) backend.close()
  backends.clear()
  // (a new connection can't tell what other connections committed in the meantime)
  lruGeneration++
}

/**
 * Ends the run that `startCacheRun` started in this process (main thread, once the query workers
 * are gone: at the end of `gatsby build` and of develop, and when the process exits): closes the
 * database (the last connection writes the WAL into the database file and deletes it), writes it
 * through to the disk, then what `syncNodes` writes through (the node store's files), and removes
 * the unsynced marker (only this process's: a process that started a run later removes its own).
 * Returns whether the run's writes are on disk. The marker stays when another connection still has
 * the database open (a query worker that is still running, another process: the WAL is still there,
 * and it may go on writing) or a file could not be synced: then the next start deletes the database
 * if the system went down meanwhile. (Not synced while connections are open: closing a descriptor of
 * the database file drops the locks SQLite holds on it in this process. Nor with a checkpoint under
 * synchronous = NORMAL: it syncs nothing when earlier checkpoints copied everything already.)
 * When the process goes on to use the caches (the programmatic API), the marker is written again,
 * and later writes are logged as before: `getBackend`.
 */
export function finishCacheRun(syncNodes?: () => void): boolean {
  const rootDir = unsyncedRoot
  if (rootDir === undefined) return false
  unsyncedRoot = undefined
  finishedRun = { rootDir, run: backends.get(rootDir)?.run }
  closeCaches()
  const file = path.join(rootDir, DATABASE)
  try {
    if (fs.existsSync(`${file}-wal`)) return false
    // (not a directory in its place: entries kept in memory)
    if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) syncFile(file)
    syncNodes?.()
    syncDirectory(rootDir)
    if (readUnsynced(rootDir)?.pid === process.pid)
      fs.rmSync(path.join(rootDir, UNSYNCED_MARKER), { force: true })
  } catch {
    return false
  }
  return true
}
