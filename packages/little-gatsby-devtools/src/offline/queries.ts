import type { LogFileDataStore } from "little-gatsby/node"
import { nodeJsonLine, pathOf, readNode, valueAt, type DatastoreHandlers } from "../handlers"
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
} from "../protocol"
import type { OfflineSource } from "./open"

// The queries of the CLI and the MCP server over a store opened offline: plain JSON results, built
// on the panel's handlers (src/handlers.ts). Bad arguments throw `BAD_INPUT: …` errors, a missing
// path `NOT_FOUND: …`, as the handlers do.

/** what the queries need of an opened store (an `OfflineStore`) */
export interface QueryTarget {
  store: LogFileDataStore
  source: OfflineSource
  handlers: DatastoreHandlers
}

/** the panel's summary (source, counts, types, the logfile store's bytes and files) */
export function stats(target: QueryTarget): Summary {
  return target.handlers.summary()
}

/** a page of node rows (limit 1 to MAX_PAGE) */
export function nodes(target: QueryTarget, query: NodesQuery = {}): NodesPage {
  return target.handlers.nodes({ ...query, status: "all" })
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
 * throws NOT_FOUND when the path does not exist, BAD_INPUT for invalid arguments.
 */
export function getNode(
  target: QueryTarget,
  id: string,
  options: GetOptions = {},
): GetResult | null {
  const path = pathOf(options.path)
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new Error("BAD_INPUT: maxBytes must be an integer >= 0")
  const detail = target.handlers.node({ id })
  if (!detail) return null
  let json: string | null = null
  let truncated = false
  if (options.value !== false)
    ({ json, truncated } = nodeJsonLine(valueAt(readNode(target.store, id), path), maxBytes))
  const { stamp: _stamp, revision: _revision, value: _value, ...meta } = detail
  return { ...meta, path, json, truncated }
}

/**
 * A path in a node value: a JSON array (`["a", 0]`) or JS-like (`a.b[0]`, `a["key with ."]`):
 * `.name` and `["name"]` are object keys, `[0]` an array, set or map index. Throws BAD_INPUT.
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
    if (Array.isArray(parsed)) return pathOf(parsed)
  }
  const segments: PathSegment[] = []
  const bad = (at: number): never => {
    throw new Error(`BAD_INPUT: invalid path ${JSON.stringify(text)} at character ${at + 1}`)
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
