import { createRequire } from "node:module"

/** The subset of `node:sqlite` (DatabaseSync) / `bun:sqlite` (Database) used by the store. */
export interface Statement {
  get(...params: unknown[]): any
  all(...params: unknown[]): any[]
  run(...params: unknown[]): unknown
  iterate(...params: unknown[]): IterableIterator<any>
}

export interface Database {
  exec(sql: string): void
  prepare(sql: string): Statement
  close(): void
}

const require = createRequire(import.meta.url)
export const isBun =
  typeof (process.versions as Record<string, string | undefined>).bun === "string"

/** Opens a database with the runtime's built-in SQLite (no native dependencies). */
export function openDatabase(file: string, options: { readonly?: boolean } = {}): Database {
  if (isBun) {
    const { Database: BunDatabase } = require("bun:sqlite")
    const db = new BunDatabase(file, options.readonly ? { readonly: true } : { create: true })
    return {
      exec: (sql) => db.exec(sql),
      prepare: (sql) => {
        const stmt = db.prepare(sql)
        return {
          get: (...p: unknown[]) => stmt.get(...p) ?? undefined,
          all: (...p: unknown[]) => stmt.all(...p),
          run: (...p: unknown[]) => stmt.run(...p),
          iterate: (...p: unknown[]) => stmt.iterate(...p),
        }
      },
      close: () => db.close(),
    }
  }
  // node:sqlite prints an ExperimentalWarning on Node 22 – not interesting for users
  const emitWarning = process.emitWarning
  process.emitWarning = ((warning: unknown, ...args: unknown[]) => {
    if (String((warning as Error)?.message ?? warning).includes("SQLite")) return
    return (emitWarning as (...a: unknown[]) => void).call(process, warning, ...args)
  }) as typeof process.emitWarning
  let DatabaseSync: any
  try {
    ;({ DatabaseSync } = require("node:sqlite"))
  } finally {
    process.emitWarning = emitWarning
  }
  return new DatabaseSync(file, options.readonly ? { readOnly: true } : {}) as Database
}
