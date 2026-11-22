import type { LogFileDataStore } from "little-gatsby/node"
import {
  createHandlers,
  nodeJsonLine,
  readNode,
  walkValue,
  type DatastoreHandlers,
} from "../handlers"
import {
  MAX_PAGE,
  type ChildRef,
  type NodeRef,
  type NodeRow,
  type NodesPage,
  type NodesQuery,
  type PathSegment,
  type RecordInfo,
  type Summary,
  type TypeRow,
} from "../protocol"
import type { OfflineSource } from "./open"

// The queries of the CLI and the MCP server over a store opened offline: plain JSON results, built
// on the panel's handlers (src/handlers.ts) where they answer the same question.

/** what the queries need of an opened store (an `OfflineStore`) */
export interface QueryTarget {
  store: LogFileDataStore
  source: OfflineSource
}

/** BAD_INPUT: an argument is invalid; NOT_FOUND: a path does not exist in the node value */
export class QueryError extends Error {
  override name = "QueryError"
  readonly code: "BAD_INPUT" | "NOT_FOUND"
  constructor(code: "BAD_INPUT" | "NOT_FOUND", message: string) {
    super(message)
    this.code = code
  }
}

const handlersByTarget = new WeakMap<QueryTarget, DatastoreHandlers>()

/** the panel's handlers over the target's store, with its source (one per target) */
export function handlersOf(target: QueryTarget): DatastoreHandlers {
  let handlers = handlersByTarget.get(target)
  if (!handlers) {
    handlers = createHandlers(() => target.store, { source: () => target.source })
    handlersByTarget.set(target, handlers)
  }
  return handlers
}

/** the panel's error codes ("BAD_INPUT: …") as QueryErrors */
function rethrow(error: unknown): never {
  const m = error instanceof Error ? /^(BAD_INPUT|NOT_FOUND): (.*)$/s.exec(error.message) : null
  if (m) throw new QueryError(m[1] as "BAD_INPUT" | "NOT_FOUND", m[2]!)
  throw error
}

// ---- stats, types, nodes ------------------------------------------------------------------------

/** the panel's summary (source, counts, types, the logfile store's bytes and files) */
export function stats(target: QueryTarget): Summary {
  return handlersOf(target).summary()
}

export function types(target: QueryTarget, sort: "name" | "count" = "name"): TypeRow[] {
  const rows = stats(target).types
  if (sort === "count") rows.sort((a, b) => b.count - a.count || (a.type < b.type ? -1 : 1))
  return rows
}

/** a page of node rows (limit 1 to MAX_PAGE); throws QueryError BAD_INPUT */
export function nodes(target: QueryTarget, query: NodesQuery = {}): NodesPage {
  try {
    return handlersOf(target).nodes({ ...query, status: "all" })
  } catch (error) {
    rethrow(error)
  }
}

/** every matching node row, page by page */
export function* allNodes(
  target: QueryTarget,
  query: Omit<NodesQuery, "offset" | "limit" | "status"> = {},
): Generator<NodeRow> {
  for (let offset = 0; ; offset += MAX_PAGE) {
    const page = nodes(target, { ...query, offset, limit: MAX_PAGE })
    yield* page.rows
    if (offset + MAX_PAGE >= page.total) return
  }
}

// ---- get ----------------------------------------------------------------------------------------

export interface GetResult {
  id: string
  type: string | null
  owner: string | null
  /** from the store's index */
  digest: string | null
  /** `internal.contentDigest` of the value */
  contentDigest: string | null
  parent: NodeRef | null
  children: ChildRef[]
  childrenTotal: number
  record: RecordInfo | null
  path: PathSegment[]
  /** compact JSON of the node, or of the value at `path`, cut at maxBytes (null: not asked for) */
  json: string | null
  /** `json` was cut (it is not valid JSON then) */
  truncated: boolean
}

export interface GetOptions {
  /** where in the value (default: the node) */
  path?: PathSegment[]
  /** the most bytes of `json` (default 5 MB) */
  maxBytes?: number
  /** false: no `json` (the node's metadata only) */
  value?: boolean
}

export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024

/**
 * A node's metadata and its value (or the part at `path`) as JSON. null: no node with this id;
 * throws QueryError NOT_FOUND when the path does not exist, BAD_INPUT for invalid arguments.
 */
export function getNode(
  target: QueryTarget,
  id: string,
  options: GetOptions = {},
): GetResult | null {
  const path = options.path ?? []
  checkPath(path)
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new QueryError("BAD_INPUT", "maxBytes must be an integer >= 0")
  let detail
  try {
    detail = handlersOf(target).node({ id })
  } catch (error) {
    rethrow(error)
  }
  if (!detail) return null
  let json: string | null = null
  let truncated = false
  if (options.value !== false) {
    const found = walkValue(readNode(target.store, id), path)
    if (!found.found)
      throw new QueryError("NOT_FOUND", `no value at ${JSON.stringify(path)} in the node ${id}`)
    ;({ json, truncated } = nodeJsonLine(found.value, maxBytes))
  }
  const { stamp: _stamp, revision: _revision, value: _value, ...meta } = detail
  return { ...meta, path, json, truncated }
}

function checkPath(path: unknown): asserts path is PathSegment[] {
  if (!Array.isArray(path)) throw new QueryError("BAD_INPUT", "path must be an array")
  for (const segment of path)
    if (
      typeof segment !== "string" &&
      !(typeof segment === "number" && Number.isSafeInteger(segment) && segment >= 0)
    )
      throw new QueryError("BAD_INPUT", "a path segment must be a string or an integer >= 0")
}

/**
 * A path in a node value: a JSON array (`["a", 0]`) or JS-like (`a.b[0]`, `a["key with ."]`):
 * `.name` and `["name"]` are object keys, `[0]` an array, set or map index. Throws QueryError
 * BAD_INPUT.
 */
export function parsePath(text: string): PathSegment[] {
  const trimmed = text.trim()
  if (trimmed === "" || trimmed === "$") return []
  if (trimmed.startsWith("[") && !/^\[\d+\]/.test(trimmed)) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      parsed = undefined
    }
    if (Array.isArray(parsed)) {
      checkPath(parsed)
      return parsed
    }
  }
  const segments: PathSegment[] = []
  const bad = (at: number): never => {
    throw new QueryError("BAD_INPUT", `invalid path ${JSON.stringify(text)} at character ${at + 1}`)
  }
  let i = trimmed.startsWith("$") ? 1 : 0
  // (a key first needs no dot)
  let first = i === 0
  while (i < trimmed.length) {
    const c = trimmed[i]
    if (c === "[") {
      const index = /^\[(\d+)\]/.exec(trimmed.slice(i))
      if (index) {
        segments.push(Number(index[1]))
        i += index[0].length
      } else {
        const key = /^\[("(?:[^"\\]|\\.)*")\]/.exec(trimmed.slice(i))
        if (!key) bad(i)
        segments.push(JSON.parse(key![1]!) as string)
        i += key![0].length
      }
    } else {
      if (c === ".") i++
      else if (!first) bad(i)
      const name = /^[^.[\]]+/.exec(trimmed.slice(i))
      if (!name) bad(i)
      segments.push(name![0])
      i += name![0].length
    }
    first = false
  }
  return segments
}

// ---- find ---------------------------------------------------------------------------------------

export interface FindCondition {
  path: PathSegment[]
  /** the value at the path equals this (as JSON: BigInt as string, dates as ISO strings, …) */
  equals?: unknown
  /** case-insensitive substring of the string at the path (other values: of their JSON) */
  contains?: string
}

export interface FindQuery {
  type?: string
  /** all must hold */
  where?: FindCondition[]
}

export interface FindBudget {
  /** the most matches (default 20) */
  limit?: number
  /** the most nodes read (default: all) */
  maxScan?: number
  /** the most milliseconds (default: no limit) */
  maxMs?: number
}

export interface FindResult {
  matches: { id: string; type: string | null }[]
  /** nodes read */
  scanned: number
  /** nodes of the type (or of the store) */
  total: number
  /** every node was read (false: stopped at the limit, maxScan or maxMs) */
  complete: boolean
}

/** the most bytes of JSON a value is compared by */
const MAX_COMPARE = 1024 * 1024

/** nodes whose values match, read one by one in the store's order */
export function find(target: QueryTarget, query: FindQuery, budget: FindBudget = {}): FindResult {
  const { store } = target
  const limit = budget.limit ?? 20
  const maxScan = budget.maxScan ?? Infinity
  const deadline = budget.maxMs === undefined ? Infinity : Date.now() + budget.maxMs
  const where = query.where ?? []
  for (const condition of where) {
    checkPath(condition?.path)
    if (!("equals" in condition) && condition.contains === undefined)
      throw new QueryError("BAD_INPUT", "a condition needs equals or contains")
    if (condition.contains !== undefined && typeof condition.contains !== "string")
      throw new QueryError("BAD_INPUT", "contains must be a string")
  }
  if (query.type !== undefined && typeof query.type !== "string")
    throw new QueryError("BAD_INPUT", "type must be a string")
  const ids: Iterable<string> = query.type
    ? store.getNodeIdsByType(query.type)
    : store.inspect().ids()
  const total = store.countNodes(query.type || undefined)
  const matches: FindResult["matches"] = []
  let scanned = 0
  let complete = true
  for (const id of ids) {
    if (
      matches.length >= limit ||
      scanned >= maxScan ||
      (scanned % 64 === 0 && Date.now() > deadline)
    ) {
      complete = false
      break
    }
    scanned++
    const value = readNode(store, id)
    if (value === undefined) continue
    if (where.every((condition) => matches1(value, condition)))
      matches.push({ id, type: store.getNodeType(id) ?? null })
  }
  if (complete && scanned < total) complete = false
  return { matches, scanned, total, complete }
}

function matches1(value: unknown, condition: FindCondition): boolean {
  const found = walkValue(value, condition.path)
  if (!found.found) return false
  if ("equals" in condition && !jsonEquals(found.value, condition.equals)) return false
  if (condition.contains !== undefined) {
    const text =
      typeof found.value === "string" ? found.value : nodeJsonLine(found.value, MAX_COMPARE).json
    if (!text.toLowerCase().includes(condition.contains.toLowerCase())) return false
  }
  return true
}

/** a value equals a JSON value: compared as the value's JSON (object keys in any order) */
export function jsonEquals(actual: unknown, expected: unknown): boolean {
  if (actual === undefined) return false
  if (actual === null || typeof actual !== "object") {
    if (typeof actual === "bigint") return String(actual) === expected
    if (typeof actual === "number" && !Number.isFinite(actual)) return expected === null
    if (typeof actual === "function" || typeof actual === "symbol") return false
    return actual === expected
  }
  const { json, truncated } = nodeJsonLine(actual, MAX_COMPARE)
  return !truncated && deepEqual(JSON.parse(json), expected)
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) {
    const other = b as unknown[]
    return a.length === other.length && a.every((item, i) => deepEqual(item, other[i]))
  }
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  return (
    ka.length === kb.length &&
    ka.every(
      (k) =>
        Object.hasOwn(b, k) &&
        deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    )
  )
}

// ---- export -------------------------------------------------------------------------------------

export interface ExportLine {
  id: string
  /** compact JSON of the node (one line, no newline); a node over maxBytes: a stub (see truncated) */
  line: string
  /**
   * the node's JSON is over maxBytes: `line` is `{"id", "internal": {"type"}, "$truncated"}`
   * instead (valid JSON, so every line of the export parses)
   */
  truncated: boolean
}

/** the nodes (of a type) as JSON lines, in the store's order (insertion order) */
export function* exportLines(
  target: QueryTarget,
  options: { type?: string; maxBytes?: number } = {},
): Generator<ExportLine> {
  const { store } = target
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  const ids: Iterable<string> = options.type
    ? store.getNodeIdsByType(options.type)
    : store.inspect().ids()
  for (const id of ids) {
    const value = readNode(store, id)
    if (value === undefined) continue
    const { json, truncated } = nodeJsonLine(value, maxBytes)
    if (!truncated) yield { id, line: json, truncated }
    else
      yield {
        id,
        line: JSON.stringify({
          id,
          internal: { type: store.getNodeType(id) ?? null },
          $truncated: `the node's JSON is over ${maxBytes} bytes`,
        }),
        truncated,
      }
  }
}
