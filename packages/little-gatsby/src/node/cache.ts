import fs from "node:fs"
import path from "node:path"
import v8 from "node:v8"
import { createRequire } from "node:module"
import { isBun } from "./utils/runtime"

/**
 * Gatsby compatible plugin cache (`cache.get/set/del`, `cache.directory`).
 *
 * Storage backend: the runtime's built-in SQLite (`node:sqlite` / `bun:sqlite`) – similar to
 * Gatsby's LMDB cache it is shared by the main process and all query workers, reads are lazy
 * (per key) and writes are incremental (batched transactions). When SQLite is not available,
 * caches fall back to v8-serialized snapshot files.
 */

interface Statement {
  get(...args: unknown[]): any
  run(...args: unknown[]): unknown
}
interface SqliteDb {
  exec(sql: string): void
  prepare(sql: string): Statement
  close(): void
}

const require = createRequire(import.meta.url)

function openSqlite(file: string): SqliteDb | null {
  if (process.env.LITTLE_GATSBY_CACHE === "v8") return null
  try {
    if (isBun) {
      const { Database } = require("bun:sqlite")
      const db = new Database(file, { create: true })
      return {
        exec: (sql) => db.exec(sql),
        prepare: (sql) => db.prepare(sql),
        close: () => db.close(),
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
    const db = new DatabaseSync(file)
    return db as SqliteDb
  } catch {
    return null
  }
}

class SqliteBackend {
  private db: SqliteDb
  private getStmt: Statement
  private setStmt: Statement
  private delStmt: Statement
  private resetStmt: Statement
  /** buffered writes – flushed in short transactions so concurrent workers rarely wait for the lock */
  private pending = new Map<
    string,
    { name: string; key: string; value: unknown; deleted: boolean }
  >()
  private timer: NodeJS.Timeout | undefined

  constructor(db: SqliteDb) {
    this.db = db
    db.exec("PRAGMA busy_timeout = 60000")
    db.exec("PRAGMA journal_mode = WAL")
    db.exec("PRAGMA synchronous = OFF")
    db.exec(
      "CREATE TABLE IF NOT EXISTS cache (name TEXT NOT NULL, key TEXT NOT NULL, value BLOB, PRIMARY KEY (name, key)) WITHOUT ROWID",
    )
    this.getStmt = db.prepare("SELECT value FROM cache WHERE name = ? AND key = ?")
    this.setStmt = db.prepare("INSERT OR REPLACE INTO cache (name, key, value) VALUES (?, ?, ?)")
    this.delStmt = db.prepare("DELETE FROM cache WHERE name = ? AND key = ?")
    this.resetStmt = db.prepare("DELETE FROM cache WHERE name = ?")
  }

  get(name: string, key: string): unknown {
    const p = this.pending.get(`${name}\0${key}`)
    if (p) return p.deleted ? undefined : p.value
    const row = this.getStmt.get(name, key)
    if (!row || row.value == null) return undefined
    return v8.deserialize(Buffer.from(row.value))
  }

  private schedule() {
    if (this.pending.size >= 2000) this.flush()
    else if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), 2000)
      this.timer.unref?.()
    }
  }

  set(name: string, key: string, value: unknown) {
    this.pending.set(`${name}\0${key}`, { name, key, value, deleted: false })
    this.schedule()
  }

  del(name: string, key: string) {
    this.pending.set(`${name}\0${key}`, { name, key, value: undefined, deleted: true })
    this.schedule()
  }

  reset(name: string) {
    this.flush()
    this.resetStmt.run(name)
  }

  flush() {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.pending.size === 0) return
    // serialize outside of the transaction to keep the write lock short
    const rows: Array<{ name: string; key: string; buf: Buffer | null }> = []
    for (const p of this.pending.values()) {
      if (p.deleted) rows.push({ name: p.name, key: p.key, buf: null })
      else {
        try {
          rows.push({ name: p.name, key: p.key, buf: v8.serialize(p.value) })
        } catch {
          // not serializable (functions…) – memory only
        }
      }
    }
    this.pending.clear()
    this.db.exec("BEGIN IMMEDIATE")
    try {
      for (const r of rows) {
        if (r.buf) this.setStmt.run(r.name, r.key, r.buf)
        else this.delStmt.run(r.name, r.key)
      }
      this.db.exec("COMMIT")
    } catch (e) {
      try {
        this.db.exec("ROLLBACK")
      } catch {}
      if (process.env.LITTLE_GATSBY_VERBOSE) console.warn("could not write the cache", e)
    }
  }

  close() {
    this.flush()
    this.db.close()
  }
}

let backend: SqliteBackend | null | undefined
let backendRoot = ""

function getBackend(rootDir: string): SqliteBackend | null {
  if (backend !== undefined && backendRoot === rootDir) return backend
  backendRoot = rootDir
  fs.mkdirSync(rootDir, { recursive: true })
  const db = openSqlite(path.join(rootDir, "caches.sqlite"))
  backend = db ? new SqliteBackend(db) : null
  return backend
}

export class GatsbyCache {
  readonly name: string
  readonly directory: string
  /** values read or written by this process (avoids repeated deserialization) */
  private memory = new Map<string, unknown>()
  private snapshot: Map<string, unknown> | null = null
  private dirty = false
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

  private get sqlite() {
    return getBackend(this.rootDir)
  }

  private snapshotFile() {
    return path.join(this.directory, "__cache.v8")
  }

  private loadSnapshot(): Map<string, unknown> {
    if (!this.snapshot) {
      try {
        this.snapshot = v8.deserialize(fs.readFileSync(this.snapshotFile())) as Map<string, unknown>
      } catch {
        this.snapshot = new Map()
      }
    }
    return this.snapshot
  }

  async get<T = any>(key: string): Promise<T | undefined> {
    if (this.memory.has(key)) return this.memory.get(key) as T
    const db = this.sqlite
    const value = db ? db.get(this.name, key) : this.loadSnapshot().get(key)
    if (value !== undefined) this.memory.set(key, value)
    return value as T | undefined
  }

  async set<T>(key: string, value: T): Promise<T> {
    this.memory.set(key, value)
    const db = this.sqlite
    if (db) db.set(this.name, key, value)
    else {
      this.loadSnapshot().set(key, value)
      this.dirty = true
    }
    return value
  }

  async del(key: string): Promise<void> {
    this.memory.delete(key)
    const db = this.sqlite
    if (db) db.del(this.name, key)
    else if (this.loadSnapshot().delete(key)) this.dirty = true
  }

  async reset(): Promise<void> {
    this.memory.clear()
    const db = this.sqlite
    if (db) db.reset(this.name)
    else {
      this.snapshot = new Map()
      this.dirty = true
    }
  }

  persist() {
    const db = this.sqlite
    if (db) {
      db.flush()
      return
    }
    if (!this.dirty || !this.snapshot) return
    try {
      fs.mkdirSync(this.directory, { recursive: true })
      fs.writeFileSync(this.snapshotFile(), v8.serialize(this.snapshot))
      this.dirty = false
    } catch (e) {
      if (process.env.LITTLE_GATSBY_VERBOSE)
        console.warn(`Could not persist cache "${this.name}":`, e)
    }
  }

  /** persist and drop in-memory values */
  release() {
    this.persist()
    this.memory.clear()
    if (!this.sqlite) this.snapshot = null
  }
}

const caches = new Map<string, GatsbyCache>()
let cacheRoot = path.join(process.cwd(), ".cache")

/** @deprecated kept for API stability – SQLite caches are shared by all workers */
export function setCacheSuffix(_suffix: string) {}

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

export function persistCaches() {
  for (const cache of caches.values()) cache.persist()
  backend?.flush()
}

/** Releases the in-memory cache data (after persisting) – used by workers before rendering */
export function releaseCaches() {
  for (const cache of caches.values()) cache.release()
  backend?.flush()
}

/** With the SQLite backend there is nothing to merge (kept for the snapshot fallback). */
export function mergeWorkerCaches(_rootDir: string) {}

export function closeCaches() {
  persistCaches()
  backend?.close()
  backend = undefined
}
