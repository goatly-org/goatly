import picomatch from "picomatch"
import {
  getNamedType,
  isAbstractType,
  isInterfaceType,
  isLeafType,
  isObjectType,
  isUnionType,
  type GraphQLField,
  type GraphQLNamedType,
  type GraphQLObjectType,
  type GraphQLSchema,
} from "../gql"
import { getDataStore } from "../datastore"
import { QueryDependencies } from "../query/dependencies"
import { trackInlineObjects } from "./inline-objects"
import { emitter } from "../redux"
import type { Node } from "../types"

/**
 * In-memory query engine used by `nodeModel.findAll/findOne` and the `allX`/`x`
 * root fields. Supports all Gatsby filter operators, Gatsby 5 sort syntax,
 * lazily built `eq` indexes, materialization of fields with custom resolvers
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

let dataVersion = 0
const bump = () => {
  dataVersion++
}
for (const t of [
  "CREATE_NODE",
  "DELETE_NODE",
  "ADD_FIELD_TO_NODE",
  "ADD_CHILD_NODE_TO_PARENT_NODE",
  "SET_SCHEMA",
]) {
  emitter.on(t, bump)
}
// emitter.removeAllListeners() (store reset) must not detach the engine permanently
export function reattachQueryEngineListeners() {
  for (const t of [
    "CREATE_NODE",
    "DELETE_NODE",
    "ADD_FIELD_TO_NODE",
    "ADD_CHILD_NODE_TO_PARENT_NODE",
    "SET_SCHEMA",
  ]) {
    emitter.off(t, bump)
    emitter.on(t, bump)
  }
}
export function invalidateQueryCaches() {
  bump()
}
export function getDataVersion() {
  return dataVersion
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
  if (resolve.__lgPassthrough) return false
  return true
}

function treeNeedsResolve(
  tree: FieldTree,
  type: GraphQLNamedType | undefined,
  schema: GraphQLSchema,
  seen = new Set<string>(),
): boolean {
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
  const out: any = Array.isArray(obj) ? obj : { ...obj }
  for (const [field, sub] of tree) {
    const def = fields[field]
    if (!def) continue
    let value = hasCustomResolver(def)
      ? await def.resolve!(obj, defaultArgs(def), rc.context, fakeInfo(def, type!, rc.schema))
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

const indexCache = new Map<string, { version: number; index: Map<unknown, Node[]> }>()
const resultCache = new Map<string, CacheEntry>()
const viewCache = new WeakMap<object, Map<string, any>>()
/** dependencies collected while materializing a (cached) view */
const viewDeps = new WeakMap<object, QueryDependencies>()
const MAX_RESULT_CACHE = 1000

export function clearQueryEngineCaches() {
  indexCache.clear()
  resultCache.clear()
}

export function getNodeTypeNames(type: GraphQLNamedType, schema: GraphQLSchema): string[] {
  if (isObjectType(type)) return [type.name]
  if (isInterfaceType(type) || isUnionType(type))
    return schema.getPossibleTypes(type).map((t) => t.name)
  return []
}

function getNodesForTypes(typeNames: string[]): Node[] {
  const ds = getDataStore()
  if (typeNames.length === 1) {
    const nodes = ds.iterateNodesByType(typeNames[0]!)
    return Array.isArray(nodes) ? nodes : [...nodes]
  }
  const all: Node[] = []
  for (const t of typeNames) for (const n of ds.iterateNodesByType(t)) all.push(n)
  all.sort((a, b) => (a.internal.counter ?? 0) - (b.internal.counter ?? 0))
  return all
}

/** Finds a top level indexable `eq` (raw value, no custom resolvers along the path). */
function findIndexableEq(
  filter: any,
  type: GraphQLNamedType,
  prefix: string[] = [],
): { path: string[]; value: unknown } | undefined {
  const fields = fieldsOf(type)
  if (!fields || !filter) return undefined
  for (const [key, value] of Object.entries(filter)) {
    if (value == null || typeof value !== "object") continue
    const def = fields[key]
    if (!def || hasCustomResolver(def)) continue
    const named = getNamedType(def.type)
    if (isLeafType(named)) {
      const eq = (value as any).eq
      if (eq !== undefined && eq !== null && typeof eq !== "object")
        return { path: [...prefix, key], value: eq }
    } else if (!("elemMatch" in value) && isObjectType(named)) {
      const found = findIndexableEq(value, named, [...prefix, key])
      if (found) return found
    }
  }
  return undefined
}

function getIndex(typeNames: string[], path: string[], nodes: Node[]): Map<unknown, Node[]> {
  const key = `${typeNames.join("|")}::${path.join(".")}`
  const cached = indexCache.get(key)
  if (cached && cached.version === dataVersion) return cached.index
  const index = new Map<unknown, Node[]>()
  for (const node of nodes) {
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
  const { schema } = rc
  const type = typeof args.type === "string" ? schema.getType(args.type) : args.type
  if (!type) throw new Error(`Unknown type "${String(args.type)}"`)
  const typeNames = getNodeTypeNames(type, schema)
  if (typeNames.length === 0) return []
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

  let cacheKey: string | undefined
  let nodes = getNodesForTypes(typeNames)
  const indexable = hasFilter ? findIndexableEq(filter, type) : undefined
  if (indexable) {
    nodes = getIndex(typeNames, indexable.path, nodes).get(indexable.value) ?? []
  } else if (hasFilter || sorts.length) {
    cacheKey = `${typeNames.join("|")}::${JSON.stringify(filter ?? null)}::${JSON.stringify(sorts)}`
    const cached = resultCache.get(cacheKey)
    if (cached && cached.version === dataVersion) return { nodes: cached.value, deps: cached.deps }
  } else {
    return { nodes }
  }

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
          // (resolvers of nested objects, e.g. @fileByRelativePath, look up their root node)
          trackInlineObjects(node)
          view = await materialize(node, concrete, tree, viewRc)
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
  if (cacheKey) {
    if (resultCache.size >= MAX_RESULT_CACHE) resultCache.delete(resultCache.keys().next().value!)
    resultCache.set(cacheKey, { version: dataVersion, value: result, deps })
  }
  return { nodes: result, deps }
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
  trackInlineObjects(node)
  const view = await materialize(node, type, tree, rc)
  return getValueAt(view, path)
}
