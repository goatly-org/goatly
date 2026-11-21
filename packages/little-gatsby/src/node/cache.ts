import fs from "node:fs"
import path from "node:path"
import v8 from "node:v8"
import { createRequire } from "node:module"
import { reporter } from "./reporter"
import { isBun } from "./utils/runtime"

/**
 * Gatsby compatible plugin cache (`cache.get/set/del`, `cache.directory`).
 *
 * Storage backend: the runtime's built-in SQLite (`node:sqlite` / `bun:sqlite`) – similar to
 * Gatsby's LMDB cache it is shared by the main process and all query workers, reads are lazy
 * (per key) and writes are incremental (batched transactions). When SQLite is not available,
 * caches fall back to v8-serialized snapshot files.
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

function openSqlite(file: string): SqliteDb | null {
  if (process.env.LITTLE_GATSBY_CACHE === "v8") return null
  return openBuiltinSqlite(file)
}

/** a database of the runtime's built-in SQLite (`bun:sqlite` / `node:sqlite`), or null */
export function openBuiltinSqlite(file: string): SqliteDb | null {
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
  /** values that cannot be serialized (functions, native handles …) stay in memory for the process lifetime */
  private memoryOnly = new Map<string, unknown>()

  constructor(db: SqliteDb) {
    this.db = db
    db.exec("PRAGMA busy_timeout = 60000")
    db.exec("PRAGMA journal_mode = WAL")
    db.exec("PRAGMA synchronous = OFF")
    // a rowid table (not WITHOUT ROWID): values are often several KB (e.g. remark ASTs). In a WITHOUT
    // ROWID table they would sit in the primary key's b-tree, so the key comparisons of a lookup read
    // whole records including their overflow pages (misses take 3-4 times as long), and depending on
    // the value size the file needs up to 2.3 times the space (1.4 times for remark ASTs)
    db.exec(
      "CREATE TABLE IF NOT EXISTS cache (name TEXT NOT NULL, key TEXT NOT NULL, value BLOB, PRIMARY KEY (name, key))",
    )
    this.getStmt = db.prepare("SELECT value FROM cache WHERE name = ? AND key = ?")
    this.setStmt = db.prepare("INSERT OR REPLACE INTO cache (name, key, value) VALUES (?, ?, ?)")
    this.delStmt = db.prepare("DELETE FROM cache WHERE name = ? AND key = ?")
    this.resetStmt = db.prepare("DELETE FROM cache WHERE name = ?")
  }

  get(name: string, key: string): unknown {
    const id = `${name}\0${key}`
    const p = this.pending.get(id)
    if (p) return p.deleted ? undefined : p.value
    if (this.memoryOnly.has(id)) return this.memoryOnly.get(id)
    const row = this.getStmt.get(name, key)
    if (!row || row.value == null) return undefined
    try {
      return v8.deserialize(Buffer.from(row.value))
    } catch {
      // written by another runtime (Node vs Bun) or version: a cache miss
      return undefined
    }
  }

  private schedule() {
    if (this.pending.size >= 500) this.flush()
    else if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), 2000)
      this.timer.unref?.()
    }
  }

  set(name: string, key: string, value: unknown) {
    this.memoryOnly.delete(`${name}\0${key}`)
    this.pending.set(`${name}\0${key}`, { name, key, value, deleted: false })
    this.schedule()
  }

  del(name: string, key: string) {
    this.memoryOnly.delete(`${name}\0${key}`)
    this.pending.set(`${name}\0${key}`, { name, key, value: undefined, deleted: true })
    this.schedule()
  }

  reset(name: string) {
    for (const id of this.memoryOnly.keys()) {
      if (id.startsWith(`${name}\0`)) this.memoryOnly.delete(id)
    }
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
          // not serializable (functions…) – keep it in memory for the lifetime of the process
          this.memoryOnly.set(`${p.name}\0${p.key}`, p.value)
        }
      }
    }
    this.pending.clear()
    // nothing may throw from here (flush() also runs in a timer), and an entry SQLite cannot store
    // (e.g. a key it cannot bind) must not discard the other writes of the batch
    try {
      this.db.exec("BEGIN IMMEDIATE")
    } catch (e) {
      warnWriteFailure(e)
      return
    }
    let failures = 0
    let first: { name: string; key: string; error: unknown } | undefined
    for (const r of rows) {
      try {
        if (r.buf) this.setStmt.run(r.name, r.key, r.buf)
        else this.delStmt.run(r.name, r.key)
      } catch (error) {
        failures++
        first ??= { name: r.name, key: r.key, error }
      }
    }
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
        `could not write ${failures} of ${rows.length} cache entries (first: key ${String(first.key)} of cache "${first.name}")`,
        first.error,
      )
  }

  close() {
    this.flush()
    this.db.close()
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

/**
 * Recently used values kept deserialized in memory per cache (SQLite backend). Everything is
 * persisted, so evicted values are read back when needed again – this keeps memory flat even
 * when plugins cache large values (e.g. remark ASTs) for every node.
 */
const MEMORY_ENTRIES = Number(process.env.LITTLE_GATSBY_CACHE_MEMORY_ENTRIES ?? 500)

export class GatsbyCache {
  readonly name: string
  readonly directory: string
  /** LRU of recently used values (avoids repeated deserialization) */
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

  private remember(key: string, value: unknown) {
    this.memory.delete(key)
    this.memory.set(key, value)
    if (this.memory.size > MEMORY_ENTRIES) this.memory.delete(this.memory.keys().next().value!)
  }

  async get<T = any>(key: string): Promise<T | undefined> {
    const db = this.sqlite
    // snapshot fallback: the snapshot itself is the in-memory store
    if (!db) return this.loadSnapshot().get(key) as T | undefined
    if (this.memory.has(key)) {
      const hit = this.memory.get(key)
      this.remember(key, hit)
      return hit as T
    }
    const value = db.get(this.name, key)
    if (value !== undefined) this.remember(key, value)
    return value as T | undefined
  }

  async set<T>(key: string, value: T): Promise<T> {
    const db = this.sqlite
    if (db) {
      this.remember(key, value)
      db.set(this.name, key, value)
    } else {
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

  /**
   * persist and drop in-memory values (SQLite backend: with the snapshot fallback the snapshot is the
   * store – dropping it would mean reading it again, and workers would overwrite each other's file)
   */
  release() {
    if (!this.sqlite) return
    this.persist()
    this.memory.clear()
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

/**
 * Flushes the caches and drops their in-memory values (SQLite backend) – the query workers' heap
 * guard calls it under memory pressure
 */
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
