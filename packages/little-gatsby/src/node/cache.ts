import fs from "node:fs"
import path from "node:path"
import v8 from "node:v8"
import { createRequire } from "node:module"
import { isMainThread } from "node:worker_threads"
import { reporter } from "./reporter"
import { isBun } from "./utils/runtime"

/**
 * Gatsby compatible plugin cache (`cache.get/set/del`, `cache.directory`).
 *
 * Storage backend: the runtime's built-in SQLite (`node:sqlite` / `bun:sqlite`) – similar to
 * Gatsby's LMDB cache it is shared by the main process and all query workers, reads are lazy
 * (per key) and writes are incremental (batched transactions). When the database cannot be opened,
 * the entries are kept in memory instead (with a warning): correct within the thread, but neither
 * persisted nor shared with the other threads – the page queries then run in the main thread, and
 * a query worker that cannot open it fails to start.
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

/** where a thread's plugin caches keep their entries (one per cache root) */
interface CacheBackend {
  get(name: string, key: string): unknown
  set(name: string, key: string, value: unknown): void
  del(name: string, key: string): void
  reset(name: string): void
  /** writes buffered entries */
  flush(): void
  close(): void
}

class SqliteBackend implements CacheBackend {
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
    // (e.g. a constraint or trigger rejects the row) must not discard the other writes of the batch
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
        `could not write ${failures} of ${rows.length} cache entries (first: key ${first.key} of cache "${first.name}")`,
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

/**
 * The backend when the database cannot be opened: keeps the entries in memory until `closeCaches`
 * (nothing is persisted, and the other threads don't see them)
 */
class MemoryBackend implements CacheBackend {
  private entries = new Map<string, unknown>()

  /** `error`: why the database could not be opened */
  constructor(readonly error: string) {}

  get(name: string, key: string): unknown {
    return this.entries.get(`${name}\0${key}`)
  }

  set(name: string, key: string, value: unknown) {
    this.entries.set(`${name}\0${key}`, value)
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
 * Recently used values kept deserialized in memory per cache. Everything is in the backend, so
 * evicted values are read back when needed again – with SQLite this keeps memory flat even when
 * plugins cache large values (e.g. remark ASTs) for every node.
 */
const MEMORY_ENTRIES = Number(process.env.LITTLE_GATSBY_CACHE_MEMORY_ENTRIES ?? 500)

export class GatsbyCache {
  readonly name: string
  readonly directory: string
  /** LRU of recently used values (avoids repeated deserialization) */
  private memory = new Map<string, unknown>()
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

  // (async: an invalid key rejects the returned promise)
  async get<T = any>(rawKey: string | number): Promise<T | undefined> {
    const key = this.toKey(rawKey)
    if (this.memory.has(key)) {
      const hit = this.memory.get(key)
      this.remember(key, hit)
      return hit as T
    }
    const value = this.backend.get(this.name, key)
    if (value !== undefined) this.remember(key, value)
    return value as T | undefined
  }

  async set<T>(rawKey: string | number, value: T): Promise<T> {
    const key = this.toKey(rawKey)
    this.remember(key, value)
    this.backend.set(this.name, key, value)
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
}
