/**
 * why a saved store could not be opened (the CLI exits with 2 for every code):
 * - NOT_FOUND: the input does not exist
 * - NOT_A_STORE: no logfile store there (or a corrupt index, the plugin cache, a never persisted store)
 * - SQLITE: a SQLite node store (the offline tools read logfile stores only)
 * - FORMAT: an index of another format version than the installed little-gatsby reads
 * - NO_DATA: the data file the index names is missing
 * - SHORT_DATA: the data file is shorter than the persisted length
 * - ARCHIVE: an archive that could not be read or is over the size cap
 * - NO_CORE: little-gatsby could not be loaded
 */
export type OpenErrorCode =
  | "NOT_FOUND"
  | "NOT_A_STORE"
  | "SQLITE"
  | "FORMAT"
  | "NO_DATA"
  | "SHORT_DATA"
  | "ARCHIVE"
  | "NO_CORE"

export class OpenError extends Error {
  override name = "OpenError"
  readonly code: OpenErrorCode
  constructor(code: OpenErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.code = code
  }
}

export const SQLITE_MESSAGE =
  "this is a SQLite node store (little-gatsby-datastore-sqlite): the offline tools read logfile stores only; open it with any SQLite tool (e.g. sqlite3 nodes.sqlite)"
