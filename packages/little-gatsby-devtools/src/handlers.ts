import fs from "node:fs"
import path from "node:path"
import { types } from "node:util"
import type { DataStore, LogFileInspection, Node } from "little-gatsby/node"
import {
  MAX_CHILDREN,
  MAX_JSON,
  MAX_PAGE,
  MAX_STRING,
  MAX_STRUCTURES,
  type ChildRef,
  type FileRow,
  type NodeDetail,
  type NodeJson,
  type NodeRef,
  type NodeRow,
  type NodesPage,
  type NodesQuery,
  type NodeStatus,
  type PathSegment,
  type RecordInfo,
  type Shown,
  type Stamp,
  type Summary,
  type ValueQuery,
} from "./protocol"
import { bytesOf, dataProperty, isError, isoDate, regexpString, show } from "./show"

/**
 * The RPC handlers: synchronous functions of the live datastore (each response is a consistent
 * snapshot, stamped with the store's version).
 *
 * Read-only: nodes are read with `getNodesByIds([id], { cache: false })` (it neither flushes nor
 * fills the node cache), records and bytes come from the logfile store's `inspect()`, and the store
 * directory is only listed (never opened).
 */

/** a datastore, maybe the logfile store with `inspect()` */
export type InspectableStore = DataStore & { inspect?(): LogFileInspection }

export interface DatastoreHandlers {
  summary(): Summary
  nodes(query?: NodesQuery): NodesPage
  node(query: { id: string }): NodeDetail | null
  value(query: ValueQuery): { stamp: Stamp; value: Shown } | null
  nodeJson(query: { id: string }): NodeJson | null
}

export interface HandlersOptions {
  /** the files of the store directory (default: readdir + stat) */
  listFiles?: (dir: string, dataId: string | null) => FileRow[]
}

export function createHandlers(
  getStore: () => DataStore,
  options: HandlersOptions = {},
): DatastoreHandlers {
  const listFiles = options.listFiles ?? listStoreFiles
  // filtered id lists of `nodes`, by (version, type, search, status): paging through one filter
  // filters once
  let cacheStore: DataStore | undefined
  let cache = new Map<string, string[]>()

  function matchingIds(
    store: InspectableStore,
    inspection: LogFileInspection | undefined,
    q: Query,
  ) {
    const key = inspection && JSON.stringify([inspection.version, q.type, q.search, q.status])
    if (cacheStore !== store) {
      cache = new Map()
      cacheStore = store
    }
    if (key) {
      const hit = cache.get(key)
      if (hit) {
        // (most recently used last)
        cache.delete(key)
        cache.set(key, hit)
        return hit
      }
    }
    const ids = filterIds(store, inspection, q)
    if (key) {
      cache.set(key, ids)
      if (cache.size > 8) cache.delete(cache.keys().next().value!)
    }
    return ids
  }

  return {
    summary() {
      return summary(getStore(), listFiles)
    },
    nodes(query = {}) {
      const store: InspectableStore = getStore()
      const q = nodesQuery(query)
      if (typeof store.getNodeIdsByType !== "function")
        throw new Error(`UNSUPPORTED: the datastore "${storeName(store)}" can't list node ids`)
      const inspection = store.inspect?.()
      const ids = matchingIds(store, inspection, q)
      const rows = ids
        .slice(q.offset, q.offset + q.limit)
        .map((id) => nodeRow(store, inspection, id))
      return {
        stamp: stampOf(store, inspection),
        total: ids.length,
        offset: q.offset,
        limit: q.limit,
        rows,
      }
    },
    node(query) {
      const store: InspectableStore = getStore()
      const id = idOf(query)
      const value = readNode(store, id)
      const inspection = store.inspect?.()
      if (value === undefined) return null
      return nodeDetail(store, inspection, id, value)
    },
    value(query) {
      const store: InspectableStore = getStore()
      const id = idOf(query)
      const input = query as unknown as Record<string, unknown>
      const segments = pathOf(input)
      const offset = optionalCount(input, "offset") ?? 0
      const value = readNode(store, id)
      if (value === undefined) return null
      const seen = new Map<object, PathSegment[]>()
      const target = walk(value, segments, seen)
      return {
        stamp: stampOf(store, store.inspect?.()),
        // (a string asked for by its path: the rest of it)
        value:
          typeof target === "string"
            ? { t: "str", v: target.slice(0, MAX_STRING), len: target.length }
            : show(target, { path: segments, offset, seen }),
      }
    },
    nodeJson(query) {
      const store = getStore()
      const value = readNode(store, idOf(query))
      if (value === undefined) return null
      return nodeJson(value)
    },
  }
}

// ---- stamp, summary -----------------------------------------------------------------------------

export function stampOf(store: DataStore, inspection: LogFileInspection | undefined): Stamp {
  return {
    version: inspection?.version ?? null,
    nodes: store.countNodes(),
    dataId: inspection?.dataId ?? null,
  }
}

function storeName(store: DataStore) {
  return typeof store.name === "string" && store.name ? store.name : "custom"
}

function summary(store: InspectableStore, listFiles: NonNullable<HandlersOptions["listFiles"]>) {
  const inspection = store.inspect?.()
  const typeIndexes = new Map(inspection?.types.map((type, i) => [type, i]))
  const result: Summary = {
    stamp: stampOf(store, inspection),
    store: storeName(store),
    inspectable: inspection !== undefined,
    nodes: store.countNodes(),
    maxCounter: store.getMaxNodeCounter?.() ?? null,
    types: store
      .getTypes()
      .sort()
      .map((type) => ({
        type,
        count: store.countNodes(type),
        typeIndex: typeIndexes.get(type) ?? null,
      })),
    logfile: null,
    canListNodes: typeof store.getNodeIdsByType === "function",
  }
  if (inspection)
    result.logfile = {
      dir: inspection.dir,
      dataId: inspection.dataId,
      snapshotId: inspection.snapshotId,
      fileEnd: inspection.fileEnd,
      garbage: inspection.garbage,
      liveBytes: inspection.fileEnd - inspection.garbage,
      garbageShare: inspection.fileEnd ? inspection.garbage / inspection.fileEnd : 0,
      pendingWrites: inspection.pendingWrites,
      changed: inspection.changed,
      dirty: inspection.dirty,
      logEntries: inspection.logEntries,
      structures: inspection.structures,
      maxStructures: MAX_STRUCTURES,
      cache: { size: inspection.cache.size, max: inspection.cache.max },
      files: listFiles(inspection.dir, inspection.dataId),
    }
  return result
}

/** the files of the store directory by name (names and sizes: no file is opened) */
export function listStoreFiles(dir: string, dataId: string | null): FileRow[] {
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return []
  }
  const rows: FileRow[] = []
  for (const name of names.sort()) {
    let stat: fs.Stats
    try {
      stat = fs.statSync(path.join(dir, name))
    } catch {
      continue
    }
    if (!stat.isFile()) continue
    rows.push({ name, size: stat.size, role: fileRole(name, dataId) })
  }
  return rows
}

function fileRole(name: string, dataId: string | null): FileRow["role"] {
  if (dataId !== null && name === `data-${dataId}`) return "data"
  if (name.startsWith("data-")) return "stale-data"
  if (name === "index") return "index"
  if (name === "index-log") return "index-log"
  if (name.startsWith("index.") && name.endsWith(".tmp")) return "temp"
  return "other"
}

// ---- nodes --------------------------------------------------------------------------------------

interface Query {
  type: string
  search: string
  status: NodeStatus
  offset: number
  limit: number
}

function badInput(message: string): never {
  throw new Error(`BAD_INPUT: ${message}`)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function optionalString(query: Record<string, unknown>, key: string) {
  const value = query[key]
  if (value === undefined || value === null) return ""
  if (typeof value !== "string") badInput(`${key} must be a string`)
  return value
}

function optionalCount(query: Record<string, unknown>, key: string) {
  const value = query[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    badInput(`${key} must be a number >= 0`)
  return Math.floor(value)
}

function nodesQuery(query: unknown): Query {
  if (!isObject(query)) badInput("the query must be an object")
  const status = query.status ?? "all"
  if (status !== "all" && status !== "pending" && status !== "written")
    badInput(`status must be "all", "pending" or "written"`)
  const limit = optionalCount(query, "limit") ?? 100
  return {
    type: optionalString(query, "type"),
    search: optionalString(query, "search"),
    status,
    offset: optionalCount(query, "offset") ?? 0,
    limit: Math.min(MAX_PAGE, Math.max(1, limit)),
  }
}

function filterIds(store: InspectableStore, inspection: LogFileInspection | undefined, q: Query) {
  let ids: string[]
  if (q.type) ids = store.getNodeIdsByType!(q.type)
  else if (inspection) ids = [...inspection.ids()]
  else ids = store.getTypes().flatMap((type) => store.getNodeIdsByType!(type))
  if (q.search) {
    const needle = q.search.toLowerCase()
    const exact = ids.indexOf(q.search)
    ids = ids.filter((id, i) => i !== exact && id.toLowerCase().includes(needle))
    if (exact !== -1) ids.unshift(q.search)
  }
  // (status: the logfile store only; without pending writes no node is pending)
  if (inspection && q.status !== "all") {
    const pending = q.status === "pending"
    if (!inspection.pendingWrites) return pending ? [] : ids
    ids = ids.filter((id) => (inspection.record(id)?.pending ?? false) === pending)
  }
  return ids
}

function nodeRow(store: DataStore, inspection: LogFileInspection | undefined, id: string): NodeRow {
  const record = inspection?.record(id)
  return {
    id,
    type: store.getNodeType?.(id) ?? null,
    parent: store.getNodeParent?.(id) ?? null,
    digest: store.getNodeDigest?.(id) ?? null,
    offset: record?.offset ?? null,
    size: record?.size ?? null,
    pending: record?.pending ?? false,
  }
}

// ---- node ---------------------------------------------------------------------------------------

function idOf(query: unknown): string {
  if (!isObject(query)) badInput("the query must be an object")
  if (typeof query.id !== "string" || !query.id) badInput("id must be a non-empty string")
  return query.id
}

function pathOf(query: Record<string, unknown>): PathSegment[] {
  const segments = query.path ?? []
  if (!Array.isArray(segments)) badInput("path must be an array")
  for (const segment of segments)
    if (
      typeof segment !== "string" &&
      !(typeof segment === "number" && Number.isInteger(segment) && segment >= 0)
    )
      badInput("a path segment must be a string or an integer >= 0")
  return segments as PathSegment[]
}

/** a node as the store returns it to a read, without filling the node cache */
export function readNode(store: DataStore, id: string): Node | undefined {
  if (typeof store.getNodesByIds === "function")
    return store.getNodesByIds([id], { cache: false })[0]
  return store.getNode(id)
}

function ownString(object: unknown, key: string): string | null {
  if (typeof object !== "object" || object === null) return null
  const descriptor = Object.getOwnPropertyDescriptor(object, key)
  return descriptor && "value" in descriptor && typeof descriptor.value === "string"
    ? descriptor.value
    : null
}

function own(object: unknown, key: string): unknown {
  if (typeof object !== "object" || object === null) return undefined
  const descriptor = Object.getOwnPropertyDescriptor(object, key)
  return descriptor && "value" in descriptor ? descriptor.value : undefined
}

function nodeRef(store: DataStore, id: string): NodeRef {
  if (typeof store.getNodeType === "function") {
    const type = store.getNodeType(id)
    return { id, exists: type !== undefined, type: type ?? null }
  }
  const node = readNode(store, id)
  return { id, exists: node !== undefined, type: ownString(own(node, "internal"), "type") }
}

function nodeDetail(
  store: DataStore,
  inspection: LogFileInspection | undefined,
  id: string,
  value: Node,
): NodeDetail {
  const internal = own(value, "internal")
  const parentId =
    typeof store.getNodeParent === "function"
      ? (store.getNodeParent(id) ?? null)
      : ownString(value, "parent")
  const childIds = own(value, "children")
  const children: ChildRef[] = []
  let childrenTotal = 0
  if (Array.isArray(childIds)) {
    childrenTotal = childIds.length
    for (const child of childIds.slice(0, MAX_CHILDREN)) {
      if (typeof child !== "string") continue
      const ref = nodeRef(store, child)
      const parent = !ref.exists
        ? undefined
        : typeof store.getNodeParent === "function"
          ? store.getNodeParent(child)
          : ownString(readNode(store, child), "parent")
      children.push({ ...ref, parentMatches: parent === id })
    }
  }
  const record = inspection?.record(id)
  return {
    stamp: stampOf(store, inspection),
    id,
    type: store.getNodeType?.(id) ?? ownString(internal, "type"),
    owner: ownString(internal, "owner"),
    digest: store.getNodeDigest?.(id) ?? null,
    contentDigest: ownString(internal, "contentDigest"),
    parent: parentId === null ? null : nodeRef(store, parentId),
    children,
    childrenTotal,
    record: record ? recordInfo(record) : null,
    value: show(value),
  }
}

function recordInfo(record: NonNullable<ReturnType<LogFileInspection["record"]>>): RecordInfo {
  return {
    offset: record.offset,
    size: record.size,
    typeIndex: record.typeIndex,
    header: record.header && {
      dataLength: record.header.dataLength,
      typeIndex: record.header.typeIndex,
      idLength: record.header.idLength,
      parentLength: record.header.parentLength,
      digestLength: record.header.digestLength,
    },
    pending: record.pending,
  }
}

// ---- value --------------------------------------------------------------------------------------

function notFound(segments: PathSegment[], at: number): never {
  throw new Error(`NOT_FOUND: no value at ${JSON.stringify(segments.slice(0, at + 1))}`)
}

/**
 * The value at `segments` (see `PathSegment`), read like `show` reads (own data properties only);
 * `seen` gets the containers on the way (for the `ref`s of the value shown).
 */
function walk(value: unknown, segments: PathSegment[], seen: Map<object, PathSegment[]>) {
  let current = value
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!
    if (typeof current !== "object" || current === null || types.isProxy(current))
      notFound(segments, i)
    if (!seen.has(current)) seen.set(current, segments.slice(0, i))
    if (types.isMap(current)) {
      const part = segments[i + 1]
      if (typeof segment !== "number" || (part !== 0 && part !== 1)) notFound(segments, i + 1)
      const entry = nth(
        Map.prototype.entries.call(current) as Iterator<[unknown, unknown]>,
        segment,
      )
      if (!entry) notFound(segments, i)
      const [key, item] = entry[0]
      if (part === 1 && typeof key === "object" && key !== null && !seen.has(key))
        seen.set(key, [...segments.slice(0, i + 1), 0])
      current = part === 0 ? key : item
      i++
    } else if (types.isSet(current)) {
      if (typeof segment !== "number") notFound(segments, i)
      const item = nth(Set.prototype.values.call(current) as Iterator<unknown>, segment)
      if (!item) notFound(segments, i)
      current = item[0]
    } else if (types.isDate(current) || types.isRegExp(current) || bytesOf(current)) {
      notFound(segments, i)
    } else if (Array.isArray(current)) {
      if (typeof segment !== "number") notFound(segments, i)
      const descriptor = Object.getOwnPropertyDescriptor(current, segment)
      if (!descriptor || !("value" in descriptor)) notFound(segments, i)
      current = descriptor.value
    } else {
      if (typeof segment !== "string" || isError(current)) notFound(segments, i)
      const descriptor = Object.getOwnPropertyDescriptor(current, segment)
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) notFound(segments, i)
      current = descriptor.value
    }
  }
  return current
}

/** the nth item of an iterator, boxed (undefined: there are fewer) */
function nth<T>(iterator: Iterator<T>, n: number): [T] | undefined {
  for (let i = 0; ; i++) {
    const step = iterator.next()
    if (step.done) return undefined
    if (i === n) return [step.value]
  }
}

// ---- nodeJson -----------------------------------------------------------------------------------

/**
 * The node value as JSON: BigInt as a string, Map as an object, Set as an array, bytes as base64,
 * cycles as "[Circular]" (read like `show` reads: own enumerable data properties, no getters).
 */
export function nodeJson(value: unknown): NodeJson {
  let json = JSON.stringify(toJson(value, []), null, 2) ?? "null"
  let truncated = false
  if (json.length > MAX_JSON / 4 && Buffer.byteLength(json) > MAX_JSON) {
    const buffer = Buffer.from(json)
    // (cut at a character boundary)
    let end = MAX_JSON
    while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end--
    json = buffer.toString("utf8", 0, end)
    truncated = true
  }
  return { json, truncated }
}

function toJson(value: unknown, stack: object[]): unknown {
  switch (typeof value) {
    case "bigint":
      return value.toString()
    case "number":
      return Number.isFinite(value) ? value : null
    case "function":
    case "symbol":
      return undefined
    case "object":
      break
    default:
      return value
  }
  if (value === null) return null
  if (stack.includes(value)) return "[Circular]"
  if (types.isProxy(value)) return "[Proxy]"
  if (types.isDate(value)) return isoDate(value)
  if (types.isRegExp(value)) return regexpString(value)
  const bytes = bytesOf(value)
  if (bytes) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64")
  stack.push(value)
  try {
    if (types.isMap(value)) {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Map.prototype.entries.call(value) as IterableIterator<
        [unknown, unknown]
      >) {
        const key = typeof k === "string" ? k : (JSON.stringify(toJson(k, stack)) ?? String(k))
        Object.defineProperty(out, key, {
          value: toJson(v, stack),
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
      return out
    }
    if (types.isSet(value))
      return Array.from(Set.prototype.values.call(value) as IterableIterator<unknown>, (v) =>
        toJsonItem(v, stack),
      )
    if (isError(value))
      return { name: dataProperty(value, "name"), message: dataProperty(value, "message") }
    if (Array.isArray(value)) {
      const out: unknown[] = []
      const len = dataProperty(value, "length") as number
      for (let i = 0; i < len; i++) out.push(toJsonItem(own(value, String(i)), stack))
      return out
    }
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor || !("value" in descriptor)) continue
      const v = toJson(descriptor.value, stack)
      // (`__proto__` as an own key)
      if (v !== undefined)
        Object.defineProperty(out, key, {
          value: v,
          enumerable: true,
          writable: true,
          configurable: true,
        })
    }
    return out
  } finally {
    stack.pop()
  }
}

/** an array item: undefined (and functions, symbols) as null, like JSON.stringify */
function toJsonItem(value: unknown, stack: object[]) {
  return toJson(value, stack) ?? null
}
