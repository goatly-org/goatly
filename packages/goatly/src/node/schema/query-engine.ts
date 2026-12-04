import picomatch from "picomatch"
import {
  getArgumentValues,
  getNamedType,
  isAbstractType,
  isInterfaceType,
  isLeafType,
  isObjectType,
  isUnionType,
  type FieldNode,
  type GraphQLField,
  type GraphQLNamedType,
  type GraphQLObjectType,
  type GraphQLResolveInfo,
  type GraphQLSchema,
  type SelectionSetNode,
} from "../gql"
import { getDataStore, getDataStoreGeneration, readingNodesOfTypes } from "../datastore"
import { QueryDependencies } from "../query/dependencies"
import { handOutNode, readsOwnFieldOnly, syncVariantOf, trackInlineObjects } from "./inline-objects"
import { detachString, detachValue } from "../utils/strings"
import { isBun } from "../utils/runtime"
import { getTypesTick, onAction } from "../redux"
import type { Node } from "../types"

/**
 * In-memory query engine used by `nodeModel.findAll/findOne` and the `allX`/`x`
 * root fields. Supports all Gatsby filter operators, Gatsby 5 sort syntax,
 * lazily built `eq`/`in` indexes, materialization of fields with custom resolvers
 * and a result cache for repeated list queries (e.g. paginated listings).
 */

const OPERATORS = new Set(["eq", "ne", "in", "nin", "regex", "glob", "gt", "gte", "lt", "lte"])

export interface SortSpec {
  path: string[]
  order: "ASC" | "DESC"
}

export interface RunQueryArgs {
  type: string | GraphQLNamedType
  query?: {
    filter?: Record<string, any>
    sort?: any
    skip?: number
    limit?: number
  }
  firstOnly?: boolean
}

/**
 * Cache versions. Values computed by resolvers may read any node (also without nodeModel, e.g. a
 * captured getNode), so they are cached for `dataVersion`: any node change. The lazy path's caches
 * of raw values of nodes of the queried types only (id lists, value indexes, projections, results
 * of queries without resolvers) use `typesStamp`: changes of nodes of other types keep them (the
 * SitePage node of a createPage between two queries of createPages). The eager path, for stores
 * without `lazy`, caches for `dataVersion`.
 */
let dataVersion = 0
/** the schema changed or caches were invalidated: every cache */
let globalVersion = 0
const bump = () => {
  dataVersion++
}
const bumpAll = () => {
  dataVersion++
  globalVersion++
}
const NODE_ACTIONS = [
  "CREATE_NODE",
  "DELETE_NODE",
  "ADD_FIELD_TO_NODE",
  "ADD_CHILD_NODE_TO_PARENT_NODE",
] as const
// (onAction: they stay attached when the store is reset)
for (const t of NODE_ACTIONS) onAction(t, bump)
onAction("SET_SCHEMA", bumpAll)
export function invalidateQueryCaches() {
  bumpAll()
}
export function getDataVersion() {
  return dataVersion
}

/** stamp of caches computed by resolvers (any node change, schema or store) */
function dataStamp(): string {
  return `d${dataVersion}:${globalVersion}:${getDataStoreGeneration()}`
}
/**
 * Stamp of caches of raw values of nodes of exactly these types: the per-type change ticks are
 * bumped by the reducer, before any listener runs (also for the old type of a retyped node).
 */
function typesStamp(typeNames: readonly string[]): string {
  return `${globalVersion}:${getDataStoreGeneration()}:${getTypesTick(typeNames)}`
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

export function getValueAt(obj: any, path: string[] | string): any {
  const segments = typeof path === "string" ? path.split(".") : path
  let current = obj
  for (let i = 0; i < segments.length; i++) {
    if (current == null) return undefined
    if (Array.isArray(current)) {
      const rest = segments.slice(i)
      const values = current.map((c) => getValueAt(c, rest)).filter((v) => v !== undefined)
      return values.flat()
    }
    current = current[segments[i]!]
  }
  return current
}

function compareAscending(a: any, b: any): number {
  if (a === b) return 0
  const aNil = a === null || a === undefined || (typeof a === "number" && Number.isNaN(a))
  const bNil = b === null || b === undefined || (typeof b === "number" && Number.isNaN(b))
  if (aNil && bNil) return 0
  if (aNil) return 1
  if (bNil) return -1
  if (a instanceof Date) a = a.getTime()
  if (b instanceof Date) b = b.getTime()
  if (Array.isArray(a)) a = a[0]
  if (Array.isArray(b)) b = b[0]
  if (typeof a === "boolean") a = a ? 1 : 0
  if (typeof b === "boolean") b = b ? 1 : 0
  if (a > b) return 1
  if (a < b) return -1
  return 0
}

/** Converts Gatsby 5 (`{frontmatter: {date: DESC}}`) and Gatsby 4 (`{fields, order}`) sort args. */
export function normalizeSort(sort: any): SortSpec[] {
  if (!sort) return []
  if (!Array.isArray(sort) && Array.isArray(sort.fields)) {
    const orders = ([] as string[]).concat(sort.order ?? [])
    return sort.fields.map((f: string, i: number) => ({
      path: f.split(/___|\./),
      order: String(orders[i] ?? orders[0] ?? "ASC").toUpperCase() === "DESC" ? "DESC" : "ASC",
    }))
  }
  const out: SortSpec[] = []
  const walk = (obj: any, prefix: string[]) => {
    for (const [key, value] of Object.entries(obj)) {
      if (value == null) continue
      if (typeof value === "string") {
        out.push({ path: [...prefix, key], order: value.toUpperCase() === "DESC" ? "DESC" : "ASC" })
      } else if (typeof value === "object") walk(value, [...prefix, key])
    }
  }
  for (const s of [].concat(sort)) if (s && typeof s === "object") walk(s, [])
  return out
}

/** Converts a Gatsby 5 field selector (`{frontmatter: {tags: SELECT}}`) to a dot path. */
export function fieldSelectorToPath(selector: any): string {
  if (typeof selector === "string") return selector.replace(/___/g, ".")
  const parts: string[] = []
  let current = selector
  while (current && typeof current === "object") {
    const key = Object.keys(current)[0]
    if (!key) break
    parts.push(key)
    current = current[key]
  }
  return parts.join(".")
}

function toRegExp(value: unknown): RegExp {
  if (value instanceof RegExp) return value
  const str = String(value)
  const m = /^\/(.*)\/([gimsuyd]*)$/s.exec(str)
  return m ? new RegExp(m[1]!, m[2]!.replace("g", "")) : new RegExp(str)
}

const looseEq = (a: unknown, b: unknown) => (b === null ? a == null : a === b)

function compileLeaf(ops: Record<string, any>): (v: any) => boolean {
  const tests: Array<(v: any) => boolean> = []
  const some = (test: (x: any) => boolean) => (v: any) =>
    Array.isArray(v) ? v.some(test) : test(v)
  for (const [op, fv] of Object.entries(ops)) {
    if (fv === undefined) continue
    switch (op) {
      case "eq":
        tests.push((v) =>
          Array.isArray(v)
            ? fv === null
              ? v.length === 0
              : v.some((x) => looseEq(x, fv))
            : looseEq(v, fv),
        )
        break
      case "ne":
        tests.push((v) =>
          Array.isArray(v)
            ? fv === null
              ? v.length > 0
              : !v.some((x) => looseEq(x, fv))
            : !looseEq(v, fv),
        )
        break
      case "in": {
        const list = ([] as unknown[]).concat(fv)
        const set = new Set(list)
        const hasNull = list.includes(null)
        tests.push((v) => {
          if (v == null) return hasNull
          if (Array.isArray(v)) return v.some((x) => set.has(x) || (hasNull && x == null))
          return set.has(v)
        })
        break
      }
      case "nin": {
        const list = ([] as unknown[]).concat(fv)
        const set = new Set(list)
        const hasNull = list.includes(null)
        tests.push((v) => {
          if (v == null) return !hasNull
          if (Array.isArray(v)) return v.every((x) => !set.has(x) && !(hasNull && x == null))
          return !set.has(v)
        })
        break
      }
      case "regex": {
        const re = toRegExp(fv)
        tests.push(some((x) => typeof x === "string" && re.test(x)))
        break
      }
      case "glob": {
        const isMatch = picomatch(String(fv))
        tests.push(some((x) => typeof x === "string" && isMatch(x)))
        break
      }
      case "gt":
        tests.push(some((x) => x != null && x > fv))
        break
      case "gte":
        tests.push(some((x) => x != null && x >= fv))
        break
      case "lt":
        tests.push(some((x) => x != null && x < fv))
        break
      case "lte":
        tests.push(some((x) => x != null && x <= fv))
        break
    }
  }
  if (tests.length === 1) return tests[0]!
  return (v) => {
    for (const t of tests) if (!t(v)) return false
    return true
  }
}

const EMPTY = Object.freeze({})

function isOperatorObject(value: any): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const keys = Object.keys(value)
  return keys.length > 0 && keys.every((k) => OPERATORS.has(k))
}

function fieldsOf(
  type: GraphQLNamedType | undefined,
): Record<string, GraphQLField<any, any>> | undefined {
  if (type && (isObjectType(type) || isInterfaceType(type))) return type.getFields()
  return undefined
}

/** Compiles a (schema-aware) Gatsby filter object into a predicate. */
export function compileFilter(
  filter: Record<string, any> | undefined,
  type?: GraphQLNamedType,
): (obj: any) => boolean {
  if (!filter || Object.keys(filter).length === 0) return () => true
  const fields = fieldsOf(type)
  const preds: Array<(obj: any) => boolean> = []
  for (const [field, value] of Object.entries(filter)) {
    if (value === undefined || value === null) continue
    const def = fields?.[field]
    const named = def ? getNamedType(def.type) : undefined
    const isLeaf = named ? isLeafType(named) : isOperatorObject(value)
    if (isLeaf) {
      const leaf = compileLeaf(value)
      preds.push((obj) => leaf(obj?.[field]))
    } else if (value && typeof value === "object" && "elemMatch" in value) {
      const sub = compileFilter(value.elemMatch, named)
      preds.push((obj) => {
        const v = obj?.[field]
        if (v == null) return false
        return Array.isArray(v) ? v.some((e) => e != null && sub(e)) : sub(v)
      })
    } else if (value && typeof value === "object") {
      const sub = compileFilter(value, named)
      preds.push((obj) => {
        const v = obj?.[field]
        if (Array.isArray(v)) return v.length ? v.some((e) => sub(e ?? EMPTY)) : sub(EMPTY)
        return sub(v ?? EMPTY)
      })
    }
  }
  if (preds.length === 1) return preds[0]!
  return (obj) => {
    for (const p of preds) if (!p(obj)) return false
    return true
  }
}

// ---------------------------------------------------------------------------
// field trees & materialization
// ---------------------------------------------------------------------------

type FieldTree = Map<string, FieldTree | null>

function addPath(tree: FieldTree, path: string[]) {
  let current = tree
  for (let i = 0; i < path.length; i++) {
    const key = path[i]!
    const isLast = i === path.length - 1
    let next = current.get(key)
    if (isLast) {
      if (next === undefined) current.set(key, null)
      return
    }
    if (!next) {
      next = new Map()
      current.set(key, next)
    }
    current = next
  }
}

function filterToTree(filter: any, tree: FieldTree, prefix: string[] = []) {
  if (!filter || typeof filter !== "object") return
  for (const [key, value] of Object.entries(filter)) {
    if (value == null) continue
    if (isOperatorObject(value)) addPath(tree, [...prefix, key])
    else if (typeof value === "object" && "elemMatch" in value) {
      addPath(tree, [...prefix, key])
      filterToTree((value as any).elemMatch, tree, [...prefix, key])
    } else if (typeof value === "object") filterToTree(value, tree, [...prefix, key])
  }
}

function treeKey(tree: FieldTree): string {
  const parts: string[] = []
  for (const [k, v] of tree) parts.push(v ? `${k}{${treeKey(v)}}` : k)
  return parts.join(",")
}

export function hasCustomResolver(def: GraphQLField<any, any> | undefined): boolean {
  const resolve: any = def?.resolve
  if (!resolve) return false
  if (resolve.__goatlyPassthrough) return false
  return true
}

function treeNeedsResolve(
  tree: FieldTree,
  type: GraphQLNamedType | undefined,
  schema: GraphQLSchema,
  seen = new Set<string>(),
): boolean {
  // an interface query filters/sorts each node like its own type: the implementing types'
  // resolvers count (like Gatsby)
  if (type && isInterfaceType(type)) {
    for (const t of schema.getPossibleTypes(type) as readonly GraphQLNamedType[])
      if (treeNeedsResolve(tree, t, schema, seen)) return true
  }
  const fields = fieldsOf(type)
  if (!fields) return isAbstractType(type as any)
  for (const [field, sub] of tree) {
    const def = fields[field]
    if (!def) continue
    if (hasCustomResolver(def)) return true
    if (sub) {
      const named = getNamedType(def.type)
      const key = `${named.name}:${treeKey(sub)}`
      if (seen.has(key)) continue
      seen.add(key)
      if (isAbstractType(named)) {
        for (const t of schema.getPossibleTypes(named) as readonly GraphQLNamedType[])
          if (treeNeedsResolve(sub, t, schema, seen)) return true
      } else if (treeNeedsResolve(sub, named, schema, seen)) return true
    }
  }
  return false
}

export interface ResolveContext {
  schema: GraphQLSchema
  context: Record<string, any>
}

/** `node` is handed to resolvers that get `rc`'s context (its fields are resolved for a view) */
function handOut(node: Node, rc: ResolveContext) {
  if (!handOutNode(rc.context?.nodeModel, node)) trackInlineObjects(node)
}

const isNode = (value: any): value is Node => typeof value.id === "string" && !!value.internal

function fakeInfo(
  def: GraphQLField<any, any>,
  parentType: GraphQLNamedType,
  schema: GraphQLSchema,
): any {
  return {
    fieldName: def.name,
    fieldNodes: [],
    returnType: def.type,
    parentType,
    path: { prev: undefined, key: def.name, typename: parentType.name },
    schema,
    fragments: {},
    rootValue: undefined,
    operation: {
      kind: "OperationDefinition",
      operation: "query",
      selectionSet: { kind: "SelectionSet", selections: [] },
    },
    variableValues: {},
  }
}

function defaultArgs(def: GraphQLField<any, any>): Record<string, unknown> {
  const args: Record<string, unknown> = {}
  for (const arg of def.args) if (arg.defaultValue !== undefined) args[arg.name] = arg.defaultValue
  return args
}

function concreteType(
  value: any,
  type: GraphQLNamedType,
  schema: GraphQLSchema,
): GraphQLNamedType | undefined {
  if (!isAbstractType(type)) return type
  const t = value?.internal?.type ? schema.getType(value.internal.type) : undefined
  return t ?? undefined
}

async function materialize(
  obj: any,
  type: GraphQLNamedType | undefined,
  tree: FieldTree,
  rc: ResolveContext,
): Promise<any> {
  if (obj == null || typeof obj !== "object") return obj
  const fields = fieldsOf(type)
  if (!fields) return obj
  // The resolvers below get the node or its objects, and may look up their root (e.g.
  // @fileByRelativePath). Also a node that a resolver returned here, for a field of the path:
  // goatly's own resolvers leave handing out the nodes they return to the query executor, which
  // completes them (see HandedOut.completion) – here that is this function.
  if (isNode(obj)) handOut(obj, rc)
  const out: any = Array.isArray(obj) ? obj : { ...obj }
  for (const [field, sub] of tree) {
    const def = fields[field]
    if (!def) continue
    let value = hasCustomResolver(def)
      ? // (the synchronous variant of a built-in resolver: no promise per node when it needs none)
        await syncVariantOf(def.resolve)!(
          obj,
          defaultArgs(def),
          rc.context,
          fakeInfo(def, type!, rc.schema),
        )
      : obj[field]
    if (sub && value != null) {
      const named = getNamedType(def.type)
      if (Array.isArray(value)) {
        value = await Promise.all(
          value.map((v) => materialize(v, concreteType(v, named, rc.schema), sub, rc)),
        )
      } else value = await materialize(value, concreteType(value, named, rc.schema), sub, rc)
    }
    out[field] = value
  }
  return out
}

// ---------------------------------------------------------------------------
// engine
// ---------------------------------------------------------------------------

interface CacheEntry {
  version: number
  value: Node[]
  /** nodes/types read by resolvers while materializing the filtered/sorted fields */
  deps?: QueryDependencies
}

const MAX_RESULT_CACHE = 1000
/**
 * list items (nodes or ids) of all results of a result cache: results whose filter has a value of
 * one page (e.g. `id: { ne: $id }`) are lists of almost every node, one per page
 */
const MAX_RESULT_ITEMS = 4_000_000

/**
 * Results cached by key, at most MAX_RESULT_CACHE of them and MAX_RESULT_ITEMS list items in all
 * (each is a list of up to all nodes of its types): the least recently used ones are evicted.
 */
class ResultCache<V> {
  private readonly entries = new Map<string, { value: V; items: number }>()
  private items = 0

  get size() {
    return this.entries.size
  }

  get(key: string): V | undefined {
    return this.entries.get(key)?.value
  }

  /** the entry is now the most recently used */
  touch(key: string) {
    const entry = this.entries.get(key)
    if (!entry) return
    this.entries.delete(key)
    this.entries.set(key, entry)
  }

  /** `items`: the length of the result's list */
  set(key: string, value: V, items: number) {
    this.delete(key)
    if (items > MAX_RESULT_ITEMS) return
    this.entries.set(key, { value, items })
    this.items += items
    while (this.entries.size > MAX_RESULT_CACHE || this.items > MAX_RESULT_ITEMS)
      this.delete(this.entries.keys().next().value!)
  }

  delete(key: string) {
    const entry = this.entries.get(key)
    if (!entry) return
    this.entries.delete(key)
    this.items -= entry.items
  }

  clear() {
    this.entries.clear()
    this.items = 0
  }
}

const indexCache = new Map<string, { version: number; index: Map<unknown, Node[]> }>()
const resultCache = new ResultCache<CacheEntry>()
const viewCache = new WeakMap<object, Map<string, any>>()

/**
 * Concurrent queries with the same key share one computation: page queries run concurrently, and
 * between a cache miss and the cache write a query may wait (views with resolvers, lazy stores), so
 * every list page starting meanwhile would sort all nodes again (65 times with 20k posts).
 */
const inflight = new Map<string, Promise<any>>()
function shared<T>(key: string, compute: () => Promise<T>): Promise<T> {
  let pending = inflight.get(key) as Promise<T> | undefined
  if (!pending) {
    pending = compute().finally(() => inflight.delete(key))
    inflight.set(key, pending)
  }
  return pending
}
/** dependencies collected while materializing a (cached) view */
const viewDeps = new WeakMap<object, QueryDependencies>()

/**
 * `keepSlimNodes`: the slim nodes of unchanged types stay (e.g. from createPages for the page
 * queries of the same build): they are copies of the stored data, not derived from the schema.
 */
export function clearQueryEngineCaches(options: { keepSlimNodes?: boolean } = {}) {
  const kept = options.keepSlimNodes
    ? [...slimSets].filter(
        ([type, set]) => set.tooLarge === undefined && set.stamp === typesStamp([type]),
      )
    : []
  indexCache.clear()
  resultCache.clear()
  nodesCache.clear()
  clearLazyQueryCaches()
  // (also the materialized views cached with the nodes)
  bumpAll()
  for (const [type, set] of kept) {
    set.stamp = typesStamp([type])
    slimSets.set(type, set)
    slimBytes += set.bytes
  }
}

/** drops the slim nodes (e.g. before query workers start, which keep their own) */
export function clearSlimNodes() {
  slimSets.clear()
  slimBytes = 0
}

export function getNodeTypeNames(type: GraphQLNamedType, schema: GraphQLSchema): string[] {
  if (isObjectType(type)) return [type.name]
  if (isInterfaceType(type) || isUnionType(type))
    return schema.getPossibleTypes(type).map((t) => t.name)
  return []
}

/** node lists per type set (one copy per data version instead of one per query) */
const nodesCache = new Map<string, { version: number; nodes: Node[] }>()

function getNodesForTypes(typeNames: string[]): Node[] {
  const key = typeNames.join("|")
  const cached = nodesCache.get(key)
  if (cached && cached.version === dataVersion) return cached.nodes
  const ds = getDataStore()
  let all: Node[]
  if (typeNames.length === 1) {
    const nodes = ds.iterateNodesByType(typeNames[0]!)
    all = Array.isArray(nodes) ? nodes : [...nodes]
  } else {
    all = []
    for (const t of typeNames) for (const n of ds.iterateNodesByType(t)) all.push(n)
    all.sort((a, b) => (a.internal.counter ?? 0) - (b.internal.counter ?? 0))
  }
  if (nodesCache.size >= 256) nodesCache.delete(nodesCache.keys().next().value!)
  nodesCache.set(key, { version: dataVersion, nodes: all })
  return all
}

interface Indexable {
  op: "eq" | "in"
  path: string[]
  /** nodes with one of these values match (array fields: one of the elements) */
  values: readonly unknown[]
}

/** `in` lists longer than this are filtered by a scan */
const MAX_INDEXED_IN = 1000
/**
 * Lazy stores: an indexed `eq` with more matches than this takes them from the projections of all
 * nodes (one streaming scan per view set, of slim nodes when the type has them), like an `in`:
 * loading them would decode most of the type's whole nodes for every page that starts meanwhile.
 */
const MAX_EQ_CANDIDATES = 256

const isPrimitive = (v: unknown) =>
  typeof v === "string" || typeof v === "number" || typeof v === "boolean"

/**
 * Finds a top level indexable `eq` – or else an `in` of primitive values (raw values, no custom
 * resolvers along the path). An `in` with null is not indexable: null also matches nodes without
 * a value. Index and filter compare alike (SameValueZero: Map keys, Set.has / ===).
 * An `in` is indexed only for queries without resolvers: with resolvers, a scan records what they
 * read for every node of the types and an indexed query for its candidates only (`in` queries keep
 * the dependencies of a scan).
 */
function findIndexable(
  filter: any,
  type: GraphQLNamedType,
  schema: GraphQLSchema,
  needsResolve: boolean,
): Indexable | undefined {
  return (
    findIndexableOp(filter, type, [], schema, "eq") ??
    (needsResolve ? undefined : findIndexableOp(filter, type, [], schema, "in"))
  )
}

/** every indexable `eq` of the filter (see findIndexableOp) */
function findIndexableEqs(
  filter: any,
  type: GraphQLNamedType,
  prefix: string[],
  schema: GraphQLSchema,
  out: Indexable[] = [],
): Indexable[] {
  const fields = fieldsOf(type)
  if (!fields || !filter) return out
  const possible = isInterfaceType(type)
    ? (schema.getPossibleTypes(type) as readonly GraphQLNamedType[])
    : []
  for (const [key, value] of Object.entries(filter)) {
    if (value == null || typeof value !== "object") continue
    const def = fields[key]
    if (!def || hasCustomResolver(def)) continue
    if (possible.some((t) => fieldsOf(t)?.[key] && hasCustomResolver(fieldsOf(t)![key]!))) continue
    const named = getNamedType(def.type)
    if (isLeafType(named)) {
      const operand = (value as any).eq
      if (operand !== undefined && operand !== null && typeof operand !== "object")
        out.push({ op: "eq", path: [...prefix, key], values: [operand] })
    } else if (!("elemMatch" in value) && isObjectType(named))
      findIndexableEqs(value, named, [...prefix, key], schema, out)
  }
  return out
}

function findIndexableOp(
  filter: any,
  type: GraphQLNamedType,
  prefix: string[],
  schema: GraphQLSchema,
  op: "eq" | "in",
): Indexable | undefined {
  const fields = fieldsOf(type)
  if (!fields || !filter) return undefined
  const possible = isInterfaceType(type)
    ? (schema.getPossibleTypes(type) as readonly GraphQLNamedType[])
    : []
  for (const [key, value] of Object.entries(filter)) {
    if (value == null || typeof value !== "object") continue
    const def = fields[key]
    if (!def || hasCustomResolver(def)) continue
    if (possible.some((t) => fieldsOf(t)?.[key] && hasCustomResolver(fieldsOf(t)![key]!))) continue
    const named = getNamedType(def.type)
    if (isLeafType(named)) {
      const operand = (value as any)[op]
      if (op === "eq") {
        if (operand !== undefined && operand !== null && typeof operand !== "object")
          return { op, path: [...prefix, key], values: [operand] }
      } else if (operand !== undefined) {
        // (like the filter: a single value is a list of one)
        const list = ([] as unknown[]).concat(operand)
        if (list.length <= MAX_INDEXED_IN && list.every(isPrimitive))
          return { op, path: [...prefix, key], values: list }
      }
    } else if (!("elemMatch" in value) && isObjectType(named)) {
      const found = findIndexableOp(value, named, [...prefix, key], schema, op)
      if (found) return found
    }
  }
  return undefined
}

/**
 * Positions (in a node list) of the nodes in some buckets, ascending and each once: candidates in
 * the order of the list, i.e. the order of an unindexed query (never bucket or value order).
 */
function unionOfPositions(buckets: Array<ArrayLike<number> | undefined>): Uint32Array {
  let total = 0
  for (const bucket of buckets) if (bucket) total += bucket.length
  const all = new Uint32Array(total)
  let k = 0
  for (const bucket of buckets)
    if (bucket) for (let j = 0; j < bucket.length; j++) all[k++] = bucket[j]!
  all.sort()
  let n = 0
  for (let j = 0; j < total; j++) if (j === 0 || all[j] !== all[j - 1]) all[n++] = all[j]!
  return all.subarray(0, n)
}

function getIndex(typeNames: string[], path: string[]): Map<unknown, Node[]> {
  const key = `${typeNames.join("|")}::${path.join(".")}`
  const cached = indexCache.get(key)
  if (cached && cached.version === dataVersion) return cached.index
  const index = new Map<unknown, Node[]>()
  for (const node of getNodesForTypes(typeNames)) {
    const v = getValueAt(node, path)
    const values = Array.isArray(v) ? new Set(v) : [v]
    for (const value of values) {
      if (value === undefined || value === null) continue
      let bucket = index.get(value)
      if (!bucket) {
        bucket = []
        index.set(value, bucket)
      }
      bucket.push(node)
    }
  }
  indexCache.set(key, { version: dataVersion, index })
  return index
}

/**
 * Runs a filter + sort query and returns the complete (unpaginated) result list.
 *
 * Records the data dependencies of the query in `rc.context.nodeModel.dependencies` (when the
 * query runs with dependency tracking) with Gatsby's semantics: queries for a single node depend
 * on the node found (or on its types when nothing was found), list queries on their node types –
 * plus the nodes read by resolvers to filter/sort.
 */
export async function runQuery(args: RunQueryArgs, rc: ResolveContext): Promise<Node[]> {
  const byId = runIdQuery(args, rc)
  if (byId) return byId
  const { schema } = rc
  const type = typeof args.type === "string" ? schema.getType(args.type) : args.type
  if (!type) throw new Error(`Unknown type "${String(args.type)}"`)
  const typeNames = getNodeTypeNames(type, schema)
  if (typeNames.length === 0) return []
  readingNodesOfTypes(typeNames)
  const tracked: QueryDependencies | undefined = rc.context?.nodeModel?.dependencies
  const { nodes, deps } = await runQueryInternal(args, rc, type, typeNames)
  if (tracked) {
    tracked.merge(deps)
    // a single node query depends on the node found – unless it is sorted (which node comes first
    // depends on all nodes of the type) or nothing was found
    if (args.firstOnly && nodes[0] && !normalizeSort(args.query?.sort).length)
      tracked.addNode(nodes[0].id)
    else for (const t of typeNames) tracked.addConnection(t)
  }
  return nodes
}

/**
 * `runQuery` of the most common page query, `x(id: { eq })`, answered synchronously (a node
 * lookup) with the same result and dependencies. Undefined: another query (or an unknown type,
 * which `runQuery` reports).
 */
export function runIdQuery(args: RunQueryArgs, rc: ResolveContext): Node[] | undefined {
  const id = idEq(args.query?.filter)
  if (id === undefined) return undefined
  const { schema } = rc
  const type = typeof args.type === "string" ? schema.getType(args.type) : args.type
  if (!type) return undefined
  const typeNames = getNodeTypeNames(type, schema)
  if (typeNames.length === 0) return []
  readingNodesOfTypes(typeNames)
  // (runQuery normalizes the sort first: a malformed one throws)
  const sorts = normalizeSort(args.query?.sort)
  followDataStore()
  const node = getDataStore().getNode(id)
  const nodes = node && typeNames.includes(node.internal.type) ? [node] : []
  const tracked: QueryDependencies | undefined = rc.context?.nodeModel?.dependencies
  if (tracked) {
    if (args.firstOnly && nodes[0] && !sorts.length) tracked.addNode(nodes[0].id)
    else for (const t of typeNames) tracked.addConnection(t)
  }
  return nodes
}

/**
 * Values JSON writes faithfully. nodeModel callers may pass others (RegExp, Date, NaN, undefined in
 * lists, ...) that JSON writes like different values: such filters are not cached.
 */
function isJsonValue(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true
  if (typeof value === "number") return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(isJsonValue)
  if (typeof value !== "object") return false
  const proto = Object.getPrototypeOf(value)
  // (an undefined operand is ignored by the filter as by JSON)
  return (
    (proto === Object.prototype || proto === null) &&
    Object.values(value).every((v) => v === undefined || isJsonValue(v))
  )
}

/** the key of a cached result (none for a filter of other values) */
function resultKey(
  type: GraphQLNamedType,
  typeNames: string[],
  filter: unknown,
  sorts: SortSpec[],
): string | undefined {
  if (filter != null && !isJsonValue(filter)) return undefined
  return `${type.name}::${typeNames.join("|")}::${JSON.stringify(filter ?? null)}::${JSON.stringify(sorts)}`
}

let dataStoreGeneration = getDataStoreGeneration()

/**
 * The eager path's caches (node lists, indexes, results, views) are checked against `dataVersion`
 * only: after setDataStore they would still hold the previous store's nodes. (The lazy path's
 * stamps include the store generation.)
 */
function followDataStore() {
  const generation = getDataStoreGeneration()
  if (generation === dataStoreGeneration) return
  dataStoreGeneration = generation
  // (the lazy path's stamps include the generation: its caches, e.g. slim nodes, stay valid)
  bump()
}

async function runQueryInternal(
  args: RunQueryArgs,
  rc: ResolveContext,
  type: GraphQLNamedType,
  typeNames: string[],
): Promise<{ nodes: Node[]; deps?: QueryDependencies }> {
  const { schema } = rc
  const filter = args.query?.filter
  const sorts = normalizeSort(args.query?.sort)
  const hasFilter = !!filter && Object.keys(filter).length > 0
  followDataStore()
  // (results are cached for the data the query started with)
  const version = dataVersion

  // `x(id: { eq })` – the most common page query: a direct lookup
  const id = idEq(filter)
  if (id !== undefined) {
    const node = getDataStore().getNode(id)
    return { nodes: node && typeNames.includes(node.internal.type) ? [node] : [] }
  }
  if (isLazyStore()) {
    const { ids, deps } = await runLazyQueryIds(args, rc, type, typeNames)
    return { nodes: nodesByIds(args.firstOnly ? ids.slice(0, 1) : ids), deps }
  }

  if (!hasFilter && !sorts.length) return { nodes: getNodesForTypes(typeNames) }
  const indexable = hasFilter ? findIndexableOp(filter, type, [], schema, "eq") : undefined
  if (indexable) {
    const index = getIndex(typeNames, indexable.path)
    return sortAndFilter(args, rc, type, index.get(indexable.values[0]) ?? [], undefined, version)
  }
  const cacheKey = resultKey(type, typeNames, filter, sorts)
  if (cacheKey === undefined)
    return sortAndFilter(args, rc, type, getNodesForTypes(typeNames), undefined, version)
  // a cached result first: building the candidate list is O(nodes)
  const cached = resultCache.get(cacheKey)
  if (cached && cached.version === dataVersion) {
    resultCache.touch(cacheKey)
    return { nodes: cached.value, deps: cached.deps }
  }
  // (a single-node query without a sort stops at the first match: its result is not the list's)
  const first = args.firstOnly && !sorts.length ? "first:" : ""
  return shared(`eager:${version}:${first}${cacheKey}`, () =>
    sortAndFilter(args, rc, type, getNodesForTypes(typeNames), cacheKey, version),
  )
}

/** filters and sorts candidate nodes (and caches the result under `cacheKey`) */
async function sortAndFilter(
  args: RunQueryArgs,
  rc: ResolveContext,
  type: GraphQLNamedType,
  nodes: Node[],
  cacheKey: string | undefined,
  version: number,
): Promise<{ nodes: Node[]; deps?: QueryDependencies }> {
  const { schema } = rc
  const filter = args.query?.filter
  const sorts = normalizeSort(args.query?.sort)
  const hasFilter = !!filter && Object.keys(filter).length > 0

  // field tree for materialization (filter + sort)
  const tree: FieldTree = new Map()
  if (hasFilter) filterToTree(filter, tree)
  for (const s of sorts) addPath(tree, s.path)
  const needsResolve = tree.size > 0 && treeNeedsResolve(tree, type, schema)

  let pairs: Array<{ node: Node; view: any }>
  let deps: QueryDependencies | undefined
  if (needsResolve) {
    const tk = treeKey(tree)
    const nodeModel = rc.context?.nodeModel
    pairs = await Promise.all(
      nodes.map(async (node) => {
        let views = viewCache.get(node)
        if (!views) {
          views = new Map()
          viewCache.set(node, views)
        }
        const vk = `${dataVersion}:${tk}`
        let view = views.get(vk)
        if (view === undefined) {
          const concrete = isAbstractType(type)
            ? (schema.getType(node.internal.type) as GraphQLObjectType)
            : type
          // resolvers may read other nodes (e.g. links): remember them with the cached view
          const collected = new QueryDependencies()
          const viewRc: ResolveContext =
            typeof nodeModel?.withDependencies === "function"
              ? {
                  ...rc,
                  context: { ...rc.context, nodeModel: nodeModel.withDependencies(collected) },
                }
              : rc
          // only the filter/sort values are kept (materialize copies whole nodes)
          view = project(await materialize(node, concrete, tree, viewRc), tree)
          if (collected.size && view !== null && typeof view === "object")
            viewDeps.set(view, collected)
          if (views.size > 8) views.clear()
          views.set(vk, view)
        }
        return { node, view }
      }),
    )
    // the result depends on the materialized values of all candidates
    for (const p of pairs) {
      const d = p.view !== null && typeof p.view === "object" ? viewDeps.get(p.view) : undefined
      if (d) (deps ??= new QueryDependencies()).merge(d)
    }
  } else {
    pairs = nodes.map((node) => ({ node, view: node }))
  }

  if (hasFilter) {
    const predicate = compileFilter(filter, type)
    if (args.firstOnly && !sorts.length) {
      const found = pairs.find((p) => predicate(p.view))
      return { nodes: found ? [found.node] : [], deps }
    }
    pairs = pairs.filter((p) => predicate(p.view))
  }

  if (sorts.length) {
    const getters = sorts.map((s) => ({ path: s.path, dir: s.order === "DESC" ? -1 : 1 }))
    const keyed = pairs.map((p, i) => ({
      p,
      i,
      keys: getters.map((g) => getValueAt(p.view, g.path)),
    }))
    keyed.sort((a, b) => {
      for (let k = 0; k < getters.length; k++) {
        const c = compareAscending(a.keys[k], b.keys[k])
        if (c !== 0) return c * getters[k]!.dir
      }
      return a.i - b.i
    })
    pairs = keyed.map((k) => k.p)
  }

  const result = pairs.map((p) => p.node)
  if (cacheKey) resultCache.set(cacheKey, { version, value: result, deps }, result.length)
  return { nodes: result, deps }
}

// ---------------------------------------------------------------------------
// lazy datastores: node ids instead of node objects
// ---------------------------------------------------------------------------

/** `{ id: { eq: "…" } }` (and nothing else) */
function idEq(filter: any): string | undefined {
  if (!filter || typeof filter !== "object") return undefined
  const keys = Object.keys(filter)
  if (keys.length !== 1 || keys[0] !== "id") return undefined
  const op = filter.id
  if (!op || typeof op !== "object") return undefined
  const ops = Object.keys(op)
  return ops.length === 1 && ops[0] === "eq" && typeof op.eq === "string" ? op.eq : undefined
}

export function isLazyStore(): boolean {
  return getDataStore().lazy === true
}

/**
 * The top-level fields of a connection's nodes that the query reads: the fields selected on its
 * nodes (`nodes`, `edges { node next previous }`, also inside `group`) and the fields of its
 * aggregations (`distinct`, `group`, `max`, `min`, `sum`). Undefined when the nodes must be whole:
 * a selected field has a resolver that may read other fields of the node (anything but the
 * default resolver and `@link`/`@dateformat` of their own field), or the selection has something
 * else (e.g. a field a plugin added to the connection).
 */
export function connectionReadFields(
  info: GraphQLResolveInfo,
  typeName: string,
): Set<string> | undefined {
  const type = info.schema.getType(typeName)
  const connection = getNamedType(info.returnType)
  if (!isObjectType(type) || !isObjectType(connection)) return undefined
  const fields = type.getFields()
  const heads = new Set<string>()
  // the field nodes of a selection set, with fragments (@skip/@include: as if included)
  const fieldsOfSelection = (selectionSet: SelectionSetNode | undefined): FieldNode[] => {
    const out: FieldNode[] = []
    const visit = (set: SelectionSetNode | undefined, depth: number) => {
      if (!set || depth > 16) return
      for (const selection of set.selections) {
        if (selection.kind === "Field") out.push(selection)
        else if (selection.kind === "InlineFragment") visit(selection.selectionSet, depth + 1)
        else visit(info.fragments[selection.name.value]?.selectionSet, depth + 1)
      }
    }
    visit(selectionSet, 0)
    return out
  }
  const nodeFields = (selectionSet: SelectionSetNode | undefined): boolean => {
    for (const field of fieldsOfSelection(selectionSet)) {
      const name = field.name.value
      if (name === "__typename") continue
      const def = fields[name]
      if (!def || !readsOwnFieldOnly(def.resolve)) return false
      heads.add(name)
    }
    return true
  }
  const aggregated = (field: FieldNode, connectionType: GraphQLObjectType): boolean => {
    const def = connectionType.getFields()[field.name.value]
    if (!def) return false
    try {
      const path = fieldSelectorToPath(getArgumentValues(def, field, info.variableValues).field)
      const head = path.split(".")[0]!
      // (the aggregation resolves the field on the node, e.g. a custom resolver of the type)
      if (!path || !fields[head] || !readsOwnFieldOnly(fields[head]!.resolve)) return false
      heads.add(head)
      return true
    } catch {
      return false
    }
  }
  const connectionFields = (
    selectionSet: SelectionSetNode | undefined,
    connectionType: GraphQLObjectType,
    depth: number,
  ): boolean => {
    for (const field of fieldsOfSelection(selectionSet)) {
      switch (field.name.value) {
        case "__typename":
        case "totalCount":
        case "pageInfo":
        case "field":
        case "fieldValue":
          break
        case "nodes":
          if (!nodeFields(field.selectionSet)) return false
          break
        case "edges":
          for (const edge of fieldsOfSelection(field.selectionSet)) {
            const name = edge.name.value
            if (name === "__typename") continue
            if (name !== "node" && name !== "next" && name !== "previous") return false
            if (!nodeFields(edge.selectionSet)) return false
          }
          break
        case "distinct":
        case "max":
        case "min":
        case "sum":
          if (!aggregated(field, connectionType)) return false
          break
        case "group": {
          if (depth > 2 || !aggregated(field, connectionType)) return false
          const group = getNamedType(connectionType.getFields().group!.type)
          if (!isObjectType(group) || !connectionFields(field.selectionSet, group, depth + 1))
            return false
          break
        }
        default:
          return false
      }
    }
    return true
  }
  for (const fieldNode of info.fieldNodes)
    if (!connectionFields(fieldNode.selectionSet, connection, 0)) return undefined
  return heads
}

/**
 * A node a query returns, as a copy of its slim node when the slim nodes of its type are current
 * and none of the fields `reads` was left out of it (a query that selects e.g. `id` and `slug` of
 * every post decodes no whole node). Undefined: the store's node is needed.
 */
function slimResultNode(
  id: string,
  reads: ReadonlySet<string>,
  setOf: (type: string | undefined) => SlimSet | undefined = currentSlimSet,
): Node | undefined {
  const ds = getDataStore()
  const set = setOf(typeof ds.getNodeType === "function" ? ds.getNodeType(id) : undefined)
  if (!set) return undefined
  set.positions ??= new Map(set.ids.map((nodeId, i) => [nodeId, i]))
  const at = set.positions.get(id)
  if (at === undefined) return undefined
  const left = set.omitted.get(at)
  if (left && left.some((key) => reads.has(key))) return undefined
  return { ...set.nodes[at] }
}

/** the slim set of a type, when it has all of the type's current nodes */
function currentSlimSet(type: string | undefined): SlimSet | undefined {
  const set = type === undefined ? undefined : slimSets.get(type)
  if (!set || set.tooLarge !== undefined || set.stamp !== typesStamp([type!])) return undefined
  return set
}

/**
 * Nodes for ids that a query returns (connections). `reads`: the top-level fields the query reads
 * of them (connectionReadFields); then copies of current slim nodes where they have them all.
 * Missing ones are skipped.
 */
export function queryResultNodes(ids: readonly string[], reads?: ReadonlySet<string>): Node[] {
  if (!ids.length) return []
  if (!reads) return nodesByIds(ids)
  // (the slim set of the last type looked up: the nodes of a connection are mostly of one)
  let looked = false
  let lastType: string | undefined
  let lastSet: SlimSet | undefined
  const setOf = (type: string | undefined) => {
    if (!looked || type !== lastType) {
      looked = true
      lastType = type
      lastSet = currentSlimSet(type)
    }
    return lastSet
  }
  const nodes: Array<Node | undefined> = ids.map((id) => slimResultNode(id, reads, setOf))
  const missing: string[] = []
  for (let i = 0; i < ids.length; i++) if (!nodes[i]) missing.push(ids[i]!)
  if (missing.length === ids.length) return nodesByIds(ids)
  if (missing.length) {
    const found = new Map(nodesByIds(missing).map((n) => [n.id, n]))
    for (let i = 0; i < ids.length; i++) nodes[i] ??= found.get(ids[i]!)
  }
  return nodes.filter((n): n is Node => !!n)
}

/** a node a query returns (see queryResultNodes) */
export function queryResultNode(id: string, reads?: ReadonlySet<string>): Node | undefined {
  return (reads && slimResultNode(id, reads)) || getDataStore().getNode(id)
}

/** nodes for ids (missing ones are skipped) */
export function nodesByIds(ids: readonly string[]): Node[] {
  if (!ids.length) return []
  const ds = getDataStore()
  const nodes =
    typeof ds.getNodesByIds === "function" ? ds.getNodesByIds(ids) : ids.map((id) => ds.getNode(id))
  return nodes.filter((n): n is Node => !!n)
}

/** nodes for ids, in the order of `ids` (undefined: missing) */
function nodesAt(ids: readonly string[]): Array<Node | undefined> {
  if (!ids.length) return []
  const ds = getDataStore()
  return typeof ds.getNodesByIds === "function"
    ? ds.getNodesByIds(ids)
    : ids.map((id) => ds.getNode(id))
}

const lazyIndexCache = new Map<string, { stamp: string; index: Map<unknown, string[]> }>()
type LazyViews = {
  /** like result cache entries: `dataStamp()` with resolvers, `typesStamp()` for projections */
  stamp: string
  complete: boolean
  /** the full scan in progress (concurrent queries wait for it) */
  scanning?: Promise<void>
  views: Map<string, { view: any; counter: number }>
  /** what the views' resolvers read, one object per distinct set (see internDeps) */
  deps?: Map<string, QueryDependencies>
  /**
   * The views of a complete set in insertion order (the type's ids, or by counter for several
   * types): the candidates of unindexed queries without a lookup and an object per node.
   */
  list?: ViewList
}
type ViewList = {
  ids: string[]
  views: unknown[]
  /** value indexes of the views (`listCandidates`, `viewCandidates`; built when needed) */
  indexes?: Map<string, PositionIndex>
  /**
   * sort (JSON) → the positions of all views in that order, and the rank of each position: queries
   * of one page each (e.g. `id: { ne: $id }` sorted by date) filter in this order instead of
   * sorting what matched (built when needed)
   */
  orders?: Map<string, SortOrder | null>
  /**
   * What the resolvers read to materialize all views (`viewsDeps`), computed once: a complete
   * set's views never change (null: none). Shared by the results: read-only.
   */
  deps?: QueryDependencies | null
}
/** positions of a view list in a sort order: `order[i]` is the i-th, `rank[k]` the place of k */
type SortOrder = { order: Uint32Array; rank: Uint32Array }
const lazyViewCache = new Map<string, LazyViews>()
const lazyResultCache = new ResultCache<{
  stamp: string
  ids: string[]
  deps?: QueryDependencies
}>()
const MAX_LAZY_VIEW_SETS = 32

export function clearLazyQueryCaches() {
  slimSets.clear()
  slimBytes = 0
  lazyIdsCache.clear()
  lazyIndexCache.clear()
  lazyViewCache.clear()
  lazyResultCache.clear()
}

type LazyIds = {
  stamp: string
  ids: string[]
  /** id → position in `ids` (built when needed) */
  positions?: Map<string, number>
}
const lazyIdsCache = new Map<string, LazyIds>()

/**
 * All node ids of the types in insertion order. Cached (the store copies its id list for every
 * call): callers only read or slice it.
 */
function lazyIds(typeNames: string[]): string[] {
  return lazyIdsEntry(typeNames).ids
}

function lazyIdsEntry(typeNames: string[]): LazyIds {
  const key = typeNames.join("|")
  const stamp = typesStamp(typeNames)
  const cached = lazyIdsCache.get(key)
  if (cached && cached.stamp === stamp) return cached
  const ds = getDataStore()
  let ids: string[]
  if (typeNames.length === 1 && typeof ds.getNodeIdsByType === "function")
    ids = ds.getNodeIdsByType(typeNames[0]!)
  else {
    const all: Array<{ id: string; counter: number }> = []
    for (const t of typeNames) {
      for (const node of ds.iterateNodesByType(t))
        all.push({ id: detachString(node.id), counter: node.internal.counter ?? 0 })
    }
    ids = all.sort((a, b) => a.counter - b.counter).map((e) => e.id)
  }
  if (lazyIdsCache.size >= 256) lazyIdsCache.delete(lazyIdsCache.keys().next().value!)
  const entry: LazyIds = { stamp, ids }
  lazyIdsCache.set(key, entry)
  return entry
}

function lazyPositions(typeNames: string[]): Required<LazyIds> {
  const entry = lazyIdsEntry(typeNames)
  entry.positions ??= new Map(entry.ids.map((id, i) => [id, i]))
  return entry as Required<LazyIds>
}

// ---------------------------------------------------------------------------
// slim nodes: one scan of a type for all its view sets and indexes
// ---------------------------------------------------------------------------

/**
 * Top-level fields of about this size or more are left out of slim nodes: strings of 1,024
 * characters or more (e.g. a post's HTML) and objects or lists that large (e.g. rich text as JSON,
 * a list of images).
 */
const SLIM_OMIT_BYTES = 16 + 2 * 1024
/** slim sets of a thread take at most about this much memory (estimated), else types are scanned */
let SLIM_BUDGET = slimBudgetMb(process.env.GOATLY_SLIM_NODES_MB) * 1024 * 1024
function slimBudgetMb(value: string | undefined): number {
  const mb = Number(value ?? 128)
  return Number.isFinite(mb) && mb >= 0 ? mb : 128
}
/** fields the engine reads from every node it gets: never left out */
const SLIM_KEEP = new Set(["id", "parent", "children", "internal"])

/**
 * Query workers: slim nodes take a tenth of the worker's heap (`heapMb`, its budget or limit),
 * 128–512 MB, unless GOATLY_SLIM_NODES_MB is set. A type over the budget costs more than its
 * slim nodes would: each of its view sets and indexes decodes every whole node of the type.
 */
export function setSlimNodesHeap(heapMb: number) {
  if (process.env.GOATLY_SLIM_NODES_MB !== undefined || !(heapMb > 0)) return
  SLIM_BUDGET = Math.min(512, Math.max(128, Math.round(heapMb / 10))) * 1024 * 1024
}

/** (tests) the memory for slim nodes in bytes */
export function setSlimNodesBudget(bytes: number) {
  SLIM_BUDGET = bytes
  clearSlimNodes()
}

/**
 * The nodes of a type without their large top-level strings, in insertion order. Every view set
 * and index of the type is built from it: one scan of the store per type and data version,
 * instead of one (that decodes every whole node) per filter/sort shape. Slim nodes never leave
 * the query engine: a view of a field that was left out reads the whole node.
 */
type SlimSet = {
  stamp: string
  /**
   * Over the budget, with `slimBytes` at this value: the type is scanned for each view set until
   * its data changes or the other sets take less memory
   */
  tooLarge?: number
  ids: string[]
  nodes: any[]
  /** position → the fields left out of that node */
  omitted: Map<number, string[]>
  /** id → position (built when needed) */
  positions?: Map<string, number>
  bytes: number
}
const slimSets = new Map<string, SlimSet>()
let slimBytes = 0
/** nodes after which the size of a type's slim set is estimated (to give up early) */
const SLIM_SAMPLE = 255

/**
 * Bytes that approxSize and sizeUpTo counted beyond V8's size of one-byte strings since it was
 * reset (they count every character as 2 bytes). V8 keeps strings of Latin-1 characters at one
 * byte per character, in about 32 + length bytes: a flat string's 16-byte header, and 16 more for
 * the slice of a decoded node's string or the string table entry of an interned copy (see
 * detachString). A slim set's estimate subtracts the difference, for strings of 16 or more
 * characters (shorter ones are counted as before). JavaScriptCore's strings take more memory
 * besides: there the estimate stays as it is.
 */
let oneByteSaving = 0
const countOneByte = !isBun
/** any character beyond Latin-1 (V8 then keeps the string at two bytes per character) */
const TWO_BYTE = /[\u0100-\uffff]/
/**
 * strings this long are counted at 2 bytes per character (unread: a field with one is left out
 * of slim nodes, unless it is one of SLIM_KEEP's)
 */
const ONE_BYTE_CHECKED = (SLIM_OMIT_BYTES - 16) / 2

function stringSize(value: string): number {
  const { length } = value
  if (countOneByte && length > 16 && length < ONE_BYTE_CHECKED && !TWO_BYTE.test(value))
    oneByteSaving += length - 16
  return 16 + length * 2
}

/** a rough size of a value in memory (strings 2 bytes per character) */
function approxSize(value: unknown, depth = 0): number {
  if (typeof value === "string") return stringSize(value)
  if (value === null || typeof value !== "object") return 8
  if (depth > 4) return 64
  let size = 32
  if (Array.isArray(value)) for (const v of value) size += 8 + approxSize(v, depth + 1)
  else for (const k in value) size += 24 + approxSize((value as any)[k], depth + 1)
  return size
}

/**
 * approxSize without its depth limit, up to `limit`: whether a field is large (e.g. rich text as
 * nested JSON, whose content approxSize counts as 64 bytes per object from depth 5 on)
 */
function sizeUpTo(value: unknown, limit: number): number {
  if (typeof value === "string") return stringSize(value)
  if (value === null || typeof value !== "object") return 8
  let size = 0
  const stack: unknown[] = [value]
  while (stack.length && size < limit) {
    const v = stack.pop()
    if (typeof v === "string") size += stringSize(v)
    else if (v === null || typeof v !== "object") size += 8
    else if (Array.isArray(v)) {
      size += 32
      for (const item of v) {
        if ((size += 8) >= limit) break
        stack.push(item)
      }
    } else {
      size += 32
      for (const k in v) {
        if ((size += 24) >= limit) break
        stack.push((v as any)[k])
      }
    }
  }
  return size
}

/**
 * A type's slim set given up during its scan: the slim nodes so far and the rest of the store's
 * scan, for the view the scan was for (no node of it is decoded twice)
 */
type SlimSetGivenUp = { givenUp: SlimSet; rest: Iterator<Node> }

function slimSetOf(type: string): SlimSet | SlimSetGivenUp | undefined {
  const stamp = typesStamp([type])
  const cached = slimSets.get(type)
  if (cached && cached.stamp === stamp) {
    if (cached.tooLarge === undefined) return cached
    if (slimBytes >= cached.tooLarge) return undefined
  }
  // (sets of changed types are released first: their memory is free for this one)
  for (const [t, set] of slimSets)
    if (t === type || set.stamp !== typesStamp([t])) {
      slimBytes -= set.bytes
      slimSets.delete(t)
    }
  const set: SlimSet = {
    stamp,
    ids: [],
    nodes: [],
    omitted: new Map(),
    bytes: 0,
  }
  const scan = getDataStore().iterateNodesByType(type)[Symbol.iterator]()
  // (like for…of: an error closes the store's scan)
  try {
    for (let next = scan.next(); !next.done; next = scan.next()) {
      const node = next.value
      let slim: any = node
      let omitted: string[] | undefined
      // (the node's entries in ids, positions and nodes)
      let size = 96
      oneByteSaving = 0
      for (const key in node) {
        const value = (node as any)[key]
        if (SLIM_KEEP.has(key)) {
          size += 24 + approxSize(value)
          continue
        }
        const saving = oneByteSaving
        const bytes = sizeUpTo(value, SLIM_OMIT_BYTES)
        if (bytes >= SLIM_OMIT_BYTES) {
          ;(omitted ??= []).push(key)
          // (a field left out takes no memory)
          oneByteSaving = saving
        } else size += 24 + bytes
      }
      // (the fields kept, at their size in memory: what is left out is decided at 2 bytes per
      // character, as before)
      size -= oneByteSaving
      if (omitted) {
        // (copies: the decoded node's strings would keep its string blocks alive – with the strings
        // of the fields left out, see detachString)
        slim = {}
        for (const key in node)
          if (!omitted.includes(key)) slim[key] = detachValue((node as any)[key])
        set.omitted.set(set.nodes.length, omitted)
      }
      set.bytes += size
      set.ids.push(slim.id)
      set.nodes.push(slim)
      // (after a sample: the estimate for all of the type's nodes)
      const expected =
        set.nodes.length === SLIM_SAMPLE + 1
          ? (set.bytes / set.nodes.length) * getDataStore().countNodes(type)
          : set.bytes
      if (slimBytes + expected > SLIM_BUDGET) {
        // (views of the type are built with scans of their own; this one goes on for its view)
        slimSets.set(type, {
          stamp,
          tooLarge: slimBytes,
          ids: [],
          nodes: [],
          omitted: new Map(),
          bytes: 0,
        })
        return { givenUp: set, rest: scan }
      }
    }
  } catch (error) {
    scan.return?.()
    throw error
  }
  slimBytes += set.bytes
  slimSets.set(type, set)
  return set
}

/**
 * The nodes of a type for a scan that reads the top-level fields `heads`: slim nodes (whole ones
 * where one of these fields was left out), or the store's nodes when the type has no slim set.
 */
function* scanNodes(type: string, heads: ReadonlySet<string> | undefined): Iterable<Node> {
  const slim = heads ? slimSetOf(type) : undefined
  if (!slim) {
    yield* getDataStore().iterateNodesByType(type)
    return
  }
  const givenUp = "givenUp" in slim
  const set = givenUp ? slim.givenUp : slim
  const { ids, nodes, omitted } = set
  for (let i = 0; i < nodes.length; i++) {
    const left = omitted.get(i)
    const node =
      left && left.some((key) => heads!.has(key)) ? getDataStore().getNode(ids[i]!) : nodes[i]
    // (a set given up: its nodes are released once read)
    if (givenUp) nodes[i] = undefined
    if (node) yield node
  }
  if (!givenUp) return
  // (like yield*: a scan stopped early stops the store's scan)
  let done = false
  try {
    for (let next = slim.rest.next(); !(done = !!next.done); next = slim.rest.next())
      yield next.value
  } finally {
    if (!done) slim.rest.return?.()
  }
}

/**
 * The top-level fields a view of the tree reads, when slim nodes give the same views: every
 * top-level field is read as is or by a resolver that reads only its own field (undefined: a
 * resolver may read other fields of the node).
 */
function slimHeads(
  tree: FieldTree,
  typeNames: string[],
  schema: GraphQLSchema,
  needsResolve: boolean,
): Set<string> | undefined {
  if (needsResolve)
    for (const t of typeNames) {
      const fields = fieldsOf(schema.getType(t))
      if (!fields) return undefined
      for (const field of tree.keys()) {
        const def = fields[field]
        if (def && hasCustomResolver(def) && !readsOwnFieldOnly(def.resolve)) return undefined
      }
    }
  return new Set(tree.keys())
}

/** value of a field path → node ids (built with one streaming scan per path) */
function lazyIndex(typeNames: string[], path: string[]): Map<unknown, string[]> {
  const key = `${typeNames.join("|")}::${path.join(".")}`
  const stamp = typesStamp(typeNames)
  const cached = lazyIndexCache.get(key)
  if (cached && cached.stamp === stamp) return cached.index
  const index = new Map<unknown, string[]>()
  const heads = new Set([path[0]!])
  for (const t of typeNames) {
    for (const node of scanNodes(t, heads)) {
      const v = getValueAt(node, path)
      // (copies: the index outlives the nodes, see detachString)
      let id: string | undefined
      for (const value of Array.isArray(v) ? new Set(v) : [v]) {
        if (value === undefined || value === null) continue
        let bucket = index.get(value)
        if (!bucket) {
          bucket = []
          index.set(typeof value === "string" ? detachString(value) : value, bucket)
        }
        bucket.push((id ??= detachString(node.id)))
      }
    }
  }
  if (typeNames.length > 1) {
    // keep insertion order across types
    const { positions } = lazyPositions(typeNames)
    for (const bucket of index.values())
      bucket.sort((a, b) => positions.get(a)! - positions.get(b)!)
  }
  lazyIndexCache.set(key, { stamp, index })
  return index
}

/**
 * a copy of the parts of `value` the field tree needs (small, unlike the node). Its strings are
 * copies (detachString): views outlive the nodes they were made of, and a decoded node's strings
 * would keep the node's string blocks alive.
 */
function project(value: any, tree: FieldTree | null): any {
  if (typeof value === "string") return detachString(value)
  if (value === null || typeof value !== "object" || value instanceof Date) return value
  if (Array.isArray(value)) return value.map((v) => project(v, tree))
  // (a leaf with an object value, e.g. a JSON field)
  if (!tree) return detachValue(value)
  const out: Record<string, unknown> = {}
  for (const [key, sub] of tree) if (key in value) out[key] = project(value[key], sub)
  return out
}

/**
 * Filter/sort values ("views") of nodes: projections, or materialized resolver fields. Built for
 * all nodes of the types with one streaming scan (or for some ids only) and cached by id.
 */
async function lazyViews(
  typeNames: string[],
  type: GraphQLNamedType,
  tree: FieldTree,
  needsResolve: boolean,
  rc: ResolveContext,
  ids?: string[],
): Promise<LazyViews> {
  const key = `${type.name}::${typeNames.join("|")}::${treeKey(tree)}`
  const stampNow = () => (needsResolve ? dataStamp() : typesStamp(typeNames))
  const stamp = stampNow()
  let entry = lazyViewCache.get(key)
  if (!entry || entry.stamp !== stamp) {
    entry = { stamp, complete: false, views: new Map() }
    if (lazyViewCache.size >= MAX_LAZY_VIEW_SETS)
      lazyViewCache.delete(lazyViewCache.keys().next().value!)
    lazyViewCache.set(key, entry)
  }
  if (entry.complete) return entry
  const { schema } = rc
  const nodeModel = rc.context?.nodeModel
  const viewOf = async (node: Node) => {
    if (!needsResolve) return project(node, tree)
    const concrete = isAbstractType(type)
      ? (schema.getType(node.internal.type) as GraphQLObjectType)
      : type
    const collected = new QueryDependencies()
    const viewRc: ResolveContext =
      typeof nodeModel?.withDependencies === "function"
        ? { ...rc, context: { ...rc.context, nodeModel: nodeModel.withDependencies(collected) } }
        : rc
    // only the filter/sort values are kept (materialize copies whole nodes)
    const view = project(await materialize(node, concrete, tree, viewRc), tree)
    if (collected.size && view !== null && typeof view === "object")
      viewDeps.set(view, internDeps((entry!.deps ??= new Map()), collected))
    return view
  }
  const views = entry.views
  if (ids) {
    // (keyed by the ids asked for – e.g. an index's copies –, not by strings of the decoded nodes)
    const missing = ids.filter((id) => !views.has(id))
    // (a chunk of whole nodes at a time)
    for (let start = 0; start < missing.length; start += 64) {
      const chunk = missing.slice(start, start + 64)
      const found = nodesAt(chunk)
      for (let i = 0; i < chunk.length; i++) {
        const node = found[i]
        if (node)
          views.set(chunk[i]!, { view: await viewOf(node), counter: node.internal.counter ?? 0 })
      }
    }
    // (shared within the views built now: they are kept, the pool isn't)
    entry.deps = undefined
    return entry
  }
  if (entry.scanning) {
    await entry.scanning
    return entry
  }
  const target = entry
  const heads = slimHeads(tree, typeNames, schema, needsResolve)
  target.scanning = (async () => {
    for (const t of typeNames) {
      const batch: Promise<void>[] = []
      for (const node of scanNodes(t, heads)) {
        if (views.has(node.id)) continue
        // (copies of the node's strings: the views outlive it, see detachString)
        const id = detachString(node.id)
        const counter = node.internal.counter ?? 0
        // projections at once: a pending view would keep its whole node until the batch is done
        if (!needsResolve) {
          views.set(id, { view: project(node, tree), counter })
          continue
        }
        batch.push(
          viewOf(node).then((view) => {
            views.set(id, { view, counter })
          }),
        )
        // resolvers may be async: bounded concurrency keeps memory flat
        if (batch.length >= 256) await Promise.all(batch.splice(0))
      }
      await Promise.all(batch)
    }
    // (nodes changed during the scan: the views are not complete for the new data)
    if (target.stamp === stampNow()) target.complete = true
  })()
  try {
    await target.scanning
  } finally {
    target.scanning = undefined
    // (the views of a scan share their dependencies: no view is built again from it)
    target.deps = undefined
  }
  return target
}

async function runLazyQueryIds(
  args: RunQueryArgs,
  rc: ResolveContext,
  type: GraphQLNamedType,
  typeNames: string[],
): Promise<{ ids: string[]; deps?: QueryDependencies }> {
  const filter = args.query?.filter
  const sorts = normalizeSort(args.query?.sort)
  const hasFilter = !!filter && Object.keys(filter).length > 0
  const id = idEq(filter)
  if (id !== undefined) {
    const node = getDataStore().getNode(id)
    return { ids: node && typeNames.includes(node.internal.type) ? [id] : [] }
  }
  if (!hasFilter && !sorts.length) return { ids: lazyIds(typeNames) }

  const tree: FieldTree = new Map()
  if (hasFilter) filterToTree(filter, tree)
  for (const s of sorts) addPath(tree, s.path)
  const needsResolve = treeNeedsResolve(tree, type, rc.schema)
  // (results are cached for the data the query started with)
  const stamp = needsResolve ? dataStamp() : typesStamp(typeNames)
  const cacheKey = resultKey(type, typeNames, filter, sorts)
  const cached = cacheKey !== undefined ? lazyResultCache.get(cacheKey) : undefined
  if (cached && cached.stamp === stamp) {
    lazyResultCache.touch(cacheKey!)
    return { ids: cached.ids, deps: cached.deps }
  }
  const compute = () =>
    computeLazyQueryIds(args, rc, type, typeNames, tree, needsResolve, stamp, cacheKey)
  return cacheKey === undefined ? compute() : shared(`lazy:${stamp}:${cacheKey}`, compute)
}

async function computeLazyQueryIds(
  args: RunQueryArgs,
  rc: ResolveContext,
  type: GraphQLNamedType,
  typeNames: string[],
  tree: FieldTree,
  needsResolve: boolean,
  stamp: string,
  cacheKey: string | undefined,
): Promise<{ ids: string[]; deps?: QueryDependencies }> {
  const filter = args.query?.filter
  const sorts = normalizeSort(args.query?.sort)
  const hasFilter = !!filter && Object.keys(filter).length > 0
  let indexable = hasFilter ? findIndexable(filter, type, rc.schema, needsResolve) : undefined
  // An `in` takes its candidates from the projections of all nodes (one scan, like an unindexed
  // query): many candidates (e.g. a tag's posts) would otherwise be loaded node by node after the
  // index scan, for every value. An `eq` (e.g. one slug per page) loads its few candidates – the
  // most selective `eq` of the filter (e.g. the slug, not a locale that comes first); one with many
  // (e.g. `published: { eq: true }`) is like an `in`.
  let candidates: string[] | undefined
  if (indexable?.op === "eq") {
    candidates = lazyIndex(typeNames, indexable.path).get(indexable.values[0]) ?? []
    if (candidates.length > MAX_EQ_CANDIDATES)
      for (const eq of findIndexableEqs(filter, type, [], rc.schema)) {
        if (eq.path.join(".") === indexable.path.join(".")) continue
        const ids = lazyIndex(typeNames, eq.path).get(eq.values[0]) ?? []
        if (ids.length < candidates.length) {
          candidates = ids
          indexable = eq
        }
      }
    if (candidates.length > MAX_EQ_CANDIDATES) candidates = undefined
  }
  const entry = await lazyViews(typeNames, type, tree, needsResolve, rc, candidates)
  let list: ViewList
  let positions: ArrayLike<number> | undefined
  if (candidates)
    list = { ids: candidates, views: candidates.map((id) => entry.views.get(id)?.view) }
  else if (entry.complete) {
    list = entry.list ??= viewList(entry, typeNames)
    if (indexable) positions = listCandidates(list, indexable)
    else if (hasFilter) {
      // (e.g. posts by a linked author's id: the views hold the ids the resolvers found)
      const found = findViewIndexable(filter, type)
      if (found) positions = viewCandidates(list, found)
    }
  } else {
    // (nodes changed during the scan: the views found, not kept as the set's list)
    list = viewList(entry, typeNames)
  }
  // (the union of a complete set's views once, not per query: e.g. every author page of a site
  // filters all posts by a linked field)
  const deps = needsResolve
    ? list === entry.list
      ? listDeps(list)
      : viewsDeps(list.views)
    : undefined
  const order = list === entry.list && sorts.length ? sortOrder(list, sorts) : undefined
  const ids = filterAndSort(list.views, type, filter, sorts, positions, order).map(
    (k) => list.ids[k]!,
  )
  if (cacheKey !== undefined) lazyResultCache.set(cacheKey, { stamp, ids, deps }, ids.length)
  return { ids, deps }
}

/**
 * One QueryDependencies per distinct set of what views' resolvers read: the views of a set mostly
 * read the same few nodes (e.g. 200 authors of 50k posts), and an id read from a decoded node would
 * keep the node's string block alive (see detachString) – the kept ids are copies.
 */
function internDeps(pool: Map<string, QueryDependencies>, deps: QueryDependencies) {
  const key = `${[...deps.nodes].sort().join("\0")}\u0001${[...deps.connections].sort().join("\0")}`
  let shared = pool.get(key)
  if (!shared) {
    shared = new QueryDependencies()
    for (const id of deps.nodes) shared.addNode(detachString(id))
    for (const type of deps.connections) shared.addConnection(type)
    pool.set(key, shared)
  }
  return shared
}

/** the views of a view set in insertion order */
function viewList(entry: LazyViews, typeNames: string[]): ViewList {
  const { views } = entry
  let ids: string[]
  if (typeNames.length === 1 && typeof getDataStore().getNodeIdsByType === "function")
    ids = lazyIds(typeNames)
  else {
    // (counter order from the views: lazyIds would load every node again)
    const byCounter: Array<{ id: string; counter: number }> = []
    for (const [id, v] of views) byCounter.push({ id, counter: v.counter })
    byCounter.sort((a, b) => a.counter - b.counter)
    ids = byCounter.map((e) => e.id)
  }
  return { ids, views: ids.map((id) => views.get(id)?.view) }
}

/**
 * Positions (ascending) of the views with one of the values at the path: a superset of the
 * matches of an indexable filter. The projections hold the filtered paths' raw values (indexable
 * paths have no resolvers), so the value index of a view list loads no node.
 */
function listCandidates(list: ViewList, { path, values }: Indexable): ArrayLike<number> {
  const index = listIndex(list, JSON.stringify(path), (view, add) => {
    const v = getValueAt(view, path)
    if (Array.isArray(v)) for (const value of v) add(value)
    else add(v)
  })
  return candidatesOf(index, values)
}

/**
 * A filter's `eq` (else `in` of primitive values) that the index of a complete view set answers:
 * its leaf at the end of a path through the filter's objects and `elemMatch`es. The views hold
 * the materialized values (also of fields with resolvers, e.g. a `@link`ed author's id), so the
 * views with one of the values where the predicate reads them are a superset of the matches.
 */
type ViewIndexable = {
  /** the fields to the leaf, each read like the predicate reads it (elemMatch or object) */
  steps: Array<{ field: string; elemMatch: boolean }>
  leaf: string
  values: readonly unknown[]
}

function findViewIndexable(
  filter: Record<string, any>,
  type: GraphQLNamedType | undefined,
): ViewIndexable | undefined {
  return findViewOp(filter, type, [], "eq") ?? findViewOp(filter, type, [], "in")
}

/** walks the filter like compileFilter: one of the conjuncts of its predicate */
function findViewOp(
  filter: any,
  type: GraphQLNamedType | undefined,
  steps: ViewIndexable["steps"],
  op: "eq" | "in",
): ViewIndexable | undefined {
  if (!filter || typeof filter !== "object") return undefined
  const fields = fieldsOf(type)
  for (const [field, value] of Object.entries(filter)) {
    if (value === undefined || value === null) continue
    const def = fields?.[field]
    const named = def ? getNamedType(def.type) : undefined
    if (named ? isLeafType(named) : isOperatorObject(value)) {
      const values = indexedValues(value, op)
      if (values) return { steps, leaf: field, values }
    } else if (typeof value === "object") {
      const elemMatch = "elemMatch" in value
      const sub = elemMatch ? (value as any).elemMatch : value
      const found = findViewOp(sub, named, [...steps, { field, elemMatch }], op)
      if (found) return found
    }
  }
  return undefined
}

/**
 * The values a leaf's `eq` (non-null, not an object) or `in` (primitives, so no null) matches –
 * from the operands compileLeaf reads (own enumerable ones).
 */
function indexedValues(ops: unknown, op: "eq" | "in"): readonly unknown[] | undefined {
  for (const [key, operand] of Object.entries(ops as object)) {
    if (key !== op || operand === undefined) continue
    if (op === "eq") return operand !== null && typeof operand !== "object" ? [operand] : undefined
    const list = ([] as unknown[]).concat(operand)
    return list.length <= MAX_INDEXED_IN && list.every(isPrimitive) ? list : undefined
  }
  return undefined
}

/** positions (ascending) of the views with one of the values where the predicate reads them */
function viewCandidates(list: ViewList, { steps, leaf, values }: ViewIndexable): ArrayLike<number> {
  const index = listIndex(list, JSON.stringify({ steps, leaf }), (view, add) =>
    readLeaf(view, steps, 0, leaf, add),
  )
  return candidatesOf(index, values)
}

/** the values compileFilter's predicate compares at the leaf (elemMatch, objects and lists) */
function readLeaf(
  obj: any,
  steps: ViewIndexable["steps"],
  i: number,
  leaf: string,
  add: (value: unknown) => void,
) {
  if (i === steps.length) {
    const v = obj?.[leaf]
    if (Array.isArray(v)) for (const x of v) add(x)
    else add(v)
    return
  }
  const { field, elemMatch } = steps[i]!
  const v = obj?.[field]
  if (elemMatch) {
    if (v == null) return
    if (!Array.isArray(v)) readLeaf(v, steps, i + 1, leaf, add)
    else for (const e of v) if (e != null) readLeaf(e, steps, i + 1, leaf, add)
  } else if (!Array.isArray(v)) readLeaf(v ?? EMPTY, steps, i + 1, leaf, add)
  else if (!v.length) readLeaf(EMPTY, steps, i + 1, leaf, add)
  else for (const e of v) readLeaf(e ?? EMPTY, steps, i + 1, leaf, add)
}

/**
 * value → positions of the views with it, ascending: the buckets are ranges of one typed array
 * (an index costs 4 bytes per entry, not an array per value)
 */
type PositionIndex = { buckets: Map<unknown, number>; starts: Uint32Array; positions: Uint32Array }
const NO_POSITIONS = new Uint32Array(0)

function listIndex(
  list: ViewList,
  key: string,
  valuesOf: (view: unknown, add: (value: unknown) => void) => void,
): PositionIndex {
  let index = list.indexes?.get(key)
  if (!index) {
    index = positionIndex(list.views, valuesOf)
    ;(list.indexes ??= new Map()).set(key, index)
  }
  return index
}

function positionIndex(
  views: readonly unknown[],
  valuesOf: (view: unknown, add: (value: unknown) => void) => void,
): PositionIndex {
  const lists = new Map<unknown, number[] | number>()
  let total = 0
  let k = 0
  const add = (value: unknown) => {
    if (value === undefined || value === null) return
    let list = lists.get(value) as number[] | undefined
    if (!list) lists.set(value, (list = []))
    // (each view once per value)
    else if (list[list.length - 1] === k) return
    list.push(k)
    total++
  }
  // (filterAndSort skips missing views)
  for (; k < views.length; k++) if (views[k] !== undefined) valuesOf(views[k], add)
  const starts = new Uint32Array(lists.size + 1)
  const positions = new Uint32Array(total)
  let b = 0
  let at = 0
  for (const [value, list] of lists) {
    starts[b] = at
    for (const p of list as number[]) positions[at++] = p
    lists.set(value, b++)
  }
  starts[b] = at
  return { buckets: lists as Map<unknown, number>, starts, positions }
}

function candidatesOf(index: PositionIndex, values: readonly unknown[]): ArrayLike<number> {
  const bucket = (value: unknown) => {
    const b = index.buckets.get(value)
    return b === undefined
      ? undefined
      : index.positions.subarray(index.starts[b], index.starts[b + 1])
  }
  if (values.length === 1) return bucket(values[0]) ?? NO_POSITIONS
  return unionOfPositions([...new Set(values)].map(bucket))
}

/** `viewsDeps` of a complete set's list, computed once (the views of the list never change) */
function listDeps(list: ViewList): QueryDependencies | undefined {
  if (list.deps === undefined) list.deps = viewsDeps(list.views) ?? null
  return list.deps ?? undefined
}

/** what resolvers read to materialize the views (a result depends on the values of all of them) */
function viewsDeps(views: readonly unknown[]): QueryDependencies | undefined {
  let deps: QueryDependencies | undefined
  let last: QueryDependencies | undefined
  for (const view of views) {
    const d = view !== null && typeof view === "object" ? viewDeps.get(view) : undefined
    // (merging a shared one again adds nothing)
    if (d && d !== last) (deps ??= new QueryDependencies()).merge((last = d))
  }
  return deps
}

/**
 * The positions of all views of a (complete) list in the sort's order, computed once per sort.
 * Undefined unless the sort's order is total (each field's values all numbers or all strings, see
 * sortByKeys): compareAscending does not order mixed values transitively, and the matches of a
 * filter, sorted, could come out in another order than in the order of all views.
 */
function sortOrder(list: ViewList, sorts: SortSpec[]): SortOrder | undefined {
  const key = JSON.stringify(sorts)
  let sorted = list.orders?.get(key)
  if (sorted === undefined) {
    const positions = sortByKeys(list.views, range(list.views.length), sorts)
    if (positions) {
      const order = Uint32Array.from(positions)
      const rank = new Uint32Array(order.length)
      for (let i = 0; i < order.length; i++) rank[order[i]!] = i
      sorted = { order, rank }
    } else sorted = null
    ;(list.orders ??= new Map()).set(key, sorted)
  }
  return sorted ?? undefined
}

/**
 * Positions of the views matching the filter (of all views, or of the `candidates`: ascending
 * positions), sorted – ties keep the order of the list, like Gatsby. With `order` (the views'
 * positions in the sort's order, see sortOrder) nothing is sorted: the matches are taken in that
 * order (ties are in list order there, too).
 */
function filterAndSort(
  views: readonly unknown[],
  type: GraphQLNamedType | undefined,
  filter: Record<string, any> | undefined,
  sorts: SortSpec[],
  candidates?: ArrayLike<number>,
  order?: SortOrder,
): number[] {
  const hasFilter = !!filter && Object.keys(filter).length > 0
  if (order && sorts.length) {
    const predicate = hasFilter ? compileFilter(filter, type!) : undefined
    const out: number[] = []
    if (!candidates) {
      for (const k of order.order)
        if (!predicate || (views[k] !== undefined && predicate(views[k]))) out.push(k)
      return out
    }
    for (let c = 0; c < candidates.length; c++) {
      const k = candidates[c]!
      if (!predicate || (views[k] !== undefined && predicate(views[k]))) out.push(k)
    }
    const { rank } = order
    return out.sort((a, b) => rank[a]! - rank[b]!)
  }
  let positions: number[]
  if (hasFilter) {
    const predicate = compileFilter(filter, type!)
    positions = []
    const count = candidates ? candidates.length : views.length
    for (let c = 0; c < count; c++) {
      const k = candidates ? candidates[c]! : c
      if (views[k] !== undefined && predicate(views[k])) positions.push(k)
    }
  } else positions = range(views.length)
  if (sorts.length && positions.length > 1) positions = sortPositions(views, positions, sorts)
  return positions
}
/**
 * Sorts positions (ascending) like `compareAscending` per sort field, ties in list order. With
 * the values of each field all numbers or all strings (after its Date/array/boolean conversions,
 * nil aside), that comparison is a total order: a comparison of precomputed keys gives the one
 * sorted order. Other values (e.g. numbers and strings mixed, which `>`/`<` do not order
 * transitively) are sorted with `compareAscending` itself, exactly as always.
 */
function sortPositions(views: readonly unknown[], positions: number[], sorts: SortSpec[]) {
  return (
    sortByKeys(views, positions, sorts) ??
    compareSort(
      positions,
      sorts.map((s) => positions.map((k) => getValueAt(views[k], s.path))),
      sorts,
    )
  )
}

/** sortPositions by precomputed keys: undefined when a field's values are not of one kind */
function sortByKeys(
  views: readonly unknown[],
  positions: number[],
  sorts: SortSpec[],
): number[] | undefined {
  const values = sorts.map((s) => positions.map((k) => getValueAt(views[k], s.path)))
  const compares: Array<(a: number, b: number) => number> = []
  for (let g = 0; g < sorts.length; g++) {
    const compare = keyCompare(values[g]!, sorts[g]!.order === "DESC" ? -1 : 1)
    if (compare === undefined) return undefined
    // (all nil: ties)
    if (compare) compares.push(compare)
  }
  // indexes into `positions`; the sort is stable: ties stay in list order
  const order = range(positions.length)
  if (compares.length === 1) order.sort(compares[0])
  else if (compares.length > 1)
    order.sort((a, b) => {
      for (const compare of compares) {
        const c = compare(a, b)
        if (c !== 0) return c
      }
      return 0
    })
  return order.map((i) => positions[i]!)
}

/**
 * `compareAscending(values[a], values[b]) * dir` from keys: numbers (Float64Array, NaN for nil)
 * or strings (undefined for nil). Null: all values are nil; undefined: no such keys.
 */
function keyCompare(
  values: unknown[],
  dir: number,
): ((a: number, b: number) => number) | null | undefined {
  let numbers: Float64Array | undefined
  let strings: Array<string | undefined> | undefined
  for (let i = 0; i < values.length; i++) {
    let v: any = values[i]
    if (v === null || v === undefined || (typeof v === "number" && Number.isNaN(v))) continue
    if (v instanceof Date) v = v.getTime()
    if (Array.isArray(v)) v = v[0]
    if (typeof v === "boolean") v = v ? 1 : 0
    // (NaN from an invalid Date or an array: not nil there, and ordered by nothing)
    if (typeof v === "number" && !Number.isNaN(v) && !strings)
      (numbers ??= new Float64Array(values.length).fill(NaN))[i] = v
    else if (typeof v === "string" && !numbers)
      (strings ??= Array(values.length).fill(undefined))[i] = v
    else return undefined
  }
  if (numbers) {
    const keys = numbers
    return (a, b) => {
      const x = keys[a]!
      const y = keys[b]!
      if (x === y) return 0
      // (nil last, before the direction)
      if (x !== x) return y !== y ? 0 : dir
      if (y !== y) return -dir
      return x < y ? -dir : dir
    }
  }
  if (strings) {
    const keys = strings
    return (a, b) => {
      const x = keys[a]
      const y = keys[b]
      if (x === y) return 0
      if (x === undefined) return dir
      if (y === undefined) return -dir
      return x < y ? -dir : dir
    }
  }
  return null
}

/** [0, 1, …, n - 1] */
function range(n: number): number[] {
  const out: number[] = []
  for (let i = 0; i < n; i++) out.push(i)
  return out
}

/** the sort by `compareAscending` (any values) */
function compareSort(positions: number[], values: unknown[][], sorts: SortSpec[]): number[] {
  const dirs = sorts.map((s) => (s.order === "DESC" ? -1 : 1))
  const keyed = positions.map((k, i) => ({ k, keys: values.map((v) => v[i]) }))
  keyed.sort((a, b) => {
    for (let g = 0; g < dirs.length; g++) {
      const c = compareAscending(a.keys[g], b.keys[g])
      if (c !== 0) return c * dirs[g]!
    }
    return a.k - b.k
  })
  return keyed.map((e) => e.k)
}

/**
 * (tests) A filter and sort over views like over a complete view set's: the candidates of the
 * view index (undefined: none answers the filter), the result from them and from a scan.
 */
export function viewListQuery(
  views: unknown[],
  filter: Record<string, any> | undefined,
  sorts: SortSpec[] = [],
  type?: GraphQLNamedType,
) {
  const found = filter ? findViewIndexable(filter, type) : undefined
  const candidates = found && viewCandidates({ ids: [], views }, found)
  return {
    candidates: candidates && Array.from(candidates),
    positions: filterAndSort(views, type, filter, sorts, candidates),
    scan: filterAndSort(views, type, filter, sorts),
  }
}

/**
 * Like `runQuery`, but returns node ids – lets paginated connections and `findAll` with
 * skip/limit resolve only the nodes they return (lazy datastores). Records dependencies like
 * `runQuery`.
 */
export async function runQueryIds(args: RunQueryArgs, rc: ResolveContext): Promise<string[]> {
  const { schema } = rc
  const type = typeof args.type === "string" ? schema.getType(args.type) : args.type
  if (!type) throw new Error(`Unknown type "${String(args.type)}"`)
  const typeNames = getNodeTypeNames(type, schema)
  if (typeNames.length === 0) return []
  if (!isLazyStore()) return (await runQuery(args, rc)).map((n) => n.id)
  readingNodesOfTypes(typeNames)
  const { ids, deps } = await runLazyQueryIds(args, rc, type, typeNames)
  const tracked: QueryDependencies | undefined = rc.context?.nodeModel?.dependencies
  if (tracked) {
    tracked.merge(deps)
    if (args.firstOnly && ids[0] && !normalizeSort(args.query?.sort).length) tracked.addNode(ids[0])
    else for (const t of typeNames) tracked.addConnection(t)
  }
  return ids
}

/** Resolves (materializes) a field path on a node, e.g. for distinct/group on resolver fields. */
export async function resolveFieldPath(
  node: any,
  type: GraphQLNamedType,
  path: string[],
  rc: ResolveContext,
): Promise<any> {
  const tree: FieldTree = new Map()
  addPath(tree, path)
  if (!treeNeedsResolve(tree, type, rc.schema)) return getValueAt(node, path)
  const view = await materialize(node, type, tree, rc)
  return getValueAt(view, path)
}
