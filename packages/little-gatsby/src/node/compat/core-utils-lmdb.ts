import fs from "node:fs"
import path from "node:path"
import {
  errorMessage,
  isDamagedDatabaseError,
  openBuiltinSqlite,
  SQLITE_FILE_SUFFIXES,
  type SqliteDb,
  type Statement,
} from "../cache"

/**
 * Replaces `gatsby-core-utils`' `utils/get-lmdb` (see module-hooks.ts `mapInternalSpecifier`).
 *
 * gatsby-core-utils keeps what `fetchRemoteFile` downloaded (used by gatsby-source-filesystem's
 * `createRemoteFileNode` and gatsby-plugin-utils' remote file resolvers) and its mutexes in an LMDB
 * database, with the `lmdb` 2.5.3 it pins. That version does not load on Bun (its bun:ffi binding
 * throws `Symbol "getByBinary" is missing a "ptr" field`), and a Node.js process that loads it before
 * lmdb 3 crashes. Like little-gatsby's plugin cache, this stores the
 * same data in the runtime's built-in SQLite (shared by all threads and processes of a build), with
 * the part of lmdb's API that gatsby-core-utils uses: `open().openDB()`, `get`, `put`, `remove`,
 * `ifNoExists`, `clearAsync` and `close`. Values are stored as JSON (gatsby-core-utils stores plain
 * objects and numbers).
 */

interface KeyValueDb {
  get(key: unknown): any
  put(key: unknown, value: unknown): Promise<boolean>
  remove(key: unknown): Promise<boolean>
  ifNoExists(key: unknown, callback: () => void): Promise<boolean>
  clearAsync(): Promise<void>
}

interface RootDb {
  openDB(options: { name: string } | string): KeyValueDb
  close(): Promise<void>
}

class SqliteStore {
  private getStmt: Statement
  private putStmt: Statement
  private removeStmt: Statement
  private clearStmt: Statement
  private inTransaction = false

  constructor(private db: SqliteDb) {
    db.exec("PRAGMA busy_timeout = 60000")
    // (the default FULL fsyncs the WAL on every commit, about 3 per remote file, each blocking the
    // event loop while downloads are in flight; with WAL, NORMAL stays consistent after a crash and
    // a power loss only drops the last commits: a re-download, or a mutex that
    // releaseCoreUtilsMutexes clears at the next build start)
    db.exec("PRAGMA synchronous = NORMAL")
    db.exec("PRAGMA journal_mode = WAL")
    db.exec(
      "CREATE TABLE IF NOT EXISTS kv (db TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (db, key)) WITHOUT ROWID",
    )
    this.getStmt = db.prepare("SELECT value FROM kv WHERE db = ? AND key = ?")
    this.putStmt = db.prepare("INSERT OR REPLACE INTO kv (db, key, value) VALUES (?, ?, ?)")
    this.removeStmt = db.prepare("DELETE FROM kv WHERE db = ? AND key = ?")
    this.clearStmt = db.prepare("DELETE FROM kv WHERE db = ?")
  }

  get(name: string, key: string): unknown {
    const row = this.getStmt.get(name, key)
    if (row == null) return undefined
    try {
      return JSON.parse(row.value)
    } catch {
      return undefined
    }
  }

  put(name: string, key: string, value: unknown) {
    this.putStmt.run(name, key, JSON.stringify(value))
  }

  remove(name: string, key: string): boolean {
    const existed = this.getStmt.get(name, key) != null
    this.removeStmt.run(name, key)
    return existed
  }

  /** runs `callback` in a write transaction if the key does not exist (lmdb's conditional write) */
  ifNoExists(name: string, key: string, callback: () => void): boolean {
    if (this.inTransaction) {
      if (this.getStmt.get(name, key) != null) return false
      callback()
      return true
    }
    this.db.exec("BEGIN IMMEDIATE")
    this.inTransaction = true
    try {
      const missing = this.getStmt.get(name, key) == null
      if (missing) callback()
      this.db.exec("COMMIT")
      return missing
    } catch (e) {
      try {
        this.db.exec("ROLLBACK")
      } catch {}
      throw e
    } finally {
      this.inTransaction = false
    }
  }

  clear(name: string) {
    this.clearStmt.run(name)
  }

  close() {
    this.db.close()
  }
}

/** without SQLite: the same API on Maps, for this process only */
class MemoryStore {
  private dbs = new Map<string, Map<string, string>>()
  private table(name: string) {
    let t = this.dbs.get(name)
    if (!t) this.dbs.set(name, (t = new Map()))
    return t
  }
  get(name: string, key: string): unknown {
    const value = this.table(name).get(key)
    return value === undefined ? undefined : JSON.parse(value)
  }
  put(name: string, key: string, value: unknown) {
    this.table(name).set(key, JSON.stringify(value))
  }
  remove(name: string, key: string): boolean {
    return this.table(name).delete(key)
  }
  ifNoExists(name: string, key: string, callback: () => void): boolean {
    if (this.table(name).has(key)) return false
    callback()
    return true
  }
  clear(name: string) {
    this.table(name).clear()
  }
  close() {}
}

function open(options: { path?: string } | string): RootDb {
  const dbPath = typeof options === "string" ? options : options?.path
  let store: SqliteStore | MemoryStore = new MemoryStore()
  if (dbPath) {
    // next to the directory lmdb would use (`.cache/data/gatsby-core-utils`), so a database
    // left there by Gatsby or an earlier little-gatsby version is not in the way
    const file = `${dbPath}.sqlite`
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const db = openBuiltinSqlite(file)
    if (db) {
      try {
        store = new SqliteStore(db)
      } catch (e) {
        try {
          db.close()
        } catch {}
        // (a damaged database, e.g. a file that is not a database: kept in memory, as without
        // SQLite, and deleted by the next start, see releaseCoreUtilsMutexes – other threads may
        // use it now. Any other error is the caller's, e.g. "database is locked" when threads
        // create the database at the same time: a store of its own would hide the mutexes.)
        if (!isDamagedDatabaseError(e)) throw e
      }
    }
  }
  return {
    openDB(dbOptions) {
      const name = typeof dbOptions === "string" ? dbOptions : dbOptions.name
      return {
        get: (key) => store.get(name, String(key)),
        put: async (key, value) => (store.put(name, String(key), value), true),
        remove: async (key) => store.remove(name, String(key)),
        ifNoExists: async (key, callback) => store.ifNoExists(name, String(key), callback),
        clearAsync: async () => store.clear(name),
      }
    },
    async close() {
      store.close()
    },
  }
}

export function getLmdb() {
  return { open }
}

/**
 * Deletes the mutexes gatsby-core-utils left in its database. A process killed while it fetched a
 * remote file (Ctrl+C during sourcing, a crash) never releases its mutex, and the next build would
 * wait for it forever. Gatsby releases them all when a build starts (releaseAllMutexes in its
 * initialize service); called the same way, in the main process before any plugin runs. The
 * downloaded files' records ("remote-file") are kept. A database that turns out to be damaged
 * (SQLITE_CORRUPT, SQLITE_NOTADB) is deleted, like the plugin cache's at this point: the files are
 * downloaded again. Returns the error then. (Only what these statements read is checked: a damaged
 * record found later fails its fetchRemoteFile. Unlike the plugin cache, the database keeps
 * SQLite's default synchronous = FULL, so an OS crash or power loss is unlikely to damage it.)
 */
export function releaseCoreUtilsMutexes(cacheDir: string): string | undefined {
  const file = path.join(cacheDir, "data", "gatsby-core-utils.sqlite")
  if (!fs.existsSync(file)) return
  const db = openBuiltinSqlite(file)
  if (!db) return
  let damage: unknown
  try {
    db.exec("PRAGMA busy_timeout = 60000")
    db.exec("DELETE FROM kv WHERE db = 'mutex'")
  } catch (e) {
    // (no table yet, or damaged)
    if (isDamagedDatabaseError(e)) damage = e
  } finally {
    db.close()
  }
  if (damage === undefined) return
  try {
    // (with the WAL and a rollback journal: SQLite would apply them to a new database)
    for (const suffix of SQLITE_FILE_SUFFIXES) fs.rmSync(file + suffix, { force: true })
  } catch {
    // (the stores of this run keep their entries in memory)
    return
  }
  return errorMessage(damage)
}
