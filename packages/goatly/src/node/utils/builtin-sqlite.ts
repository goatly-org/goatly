import { createRequire } from "node:module"
import { isBun } from "./runtime"

/**
 * The runtime's built-in SQLite (`node:sqlite` / `bun:sqlite`), for goatly's plugin cache and its
 * store for gatsby-core-utils (compat/core-utils-lmdb). Imports nothing else of goatly: the store
 * is also loaded by @goatly/no-lmdb in threads without goatly's hooks, and bundled into the SSR
 * output.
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

// (not `require`: this module is also bundled into the SSR output, see vite/core-utils.ts)
const requireBuiltin = createRequire(import.meta.url)

/** `readOnly`: fails when the file does not exist, and never opens it for writing */
export function openSqlite(file: string, readOnly = false): SqliteDb {
  if (isBun) {
    const { Database } = requireBuiltin("bun:sqlite")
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
    ;({ DatabaseSync } = requireBuiltin("node:sqlite"))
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
