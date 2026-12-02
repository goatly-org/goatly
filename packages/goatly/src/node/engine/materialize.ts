/**
 * The JS side of the query engine: what only JS can compute. The engine (Rust, @goatly/wasm)
 * filters and sorts nodes by their own values; a filter or sort on a field with a resolver
 * needs that resolver's values for every node – "views" (the filtered and sorted fields of a
 * node, resolved) – which `computeViews` materializes here. `resolveFieldPath` does the same for
 * one node (`nodeModel.getFieldValue`, connection aggregates of a connection built in JS).
 */
import {
  getNamedType,
  isAbstractType,
  isInterfaceType,
  isObjectType,
  isUnionType,
  type GraphQLField,
  type GraphQLNamedType,
  type GraphQLObjectType,
  type GraphQLSchema,
} from "../gql"
import { getDataStore, readingNodesOfTypes } from "../datastore"
import { QueryDependencies } from "../query/dependencies"
import { syncVariantOf, trackInlineObjects } from "../schema/inline-objects"
import { detachString, detachValue } from "../utils/strings"
import type { Node } from "../types"

const OPERATORS = new Set(["eq", "ne", "in", "nin", "regex", "glob", "gt", "gte", "lt", "lte"])

export interface SortSpec {
  path: string[]
  order: "ASC" | "DESC"
}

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

/** the node types of a type (an object type, or the object types of an interface or union) */
export function getNodeTypeNames(type: GraphQLNamedType, schema: GraphQLSchema): string[] {
  if (isObjectType(type)) return [type.name]
  if (isInterfaceType(type) || isUnionType(type))
    return schema.getPossibleTypes(type).map((t) => t.name)
  return []
}

// ---- field trees ---------------------------------------------------------------------------

type FieldTree = Map<string, FieldTree | null>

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

/** a resolver the query engine runs to filter or sort by the field */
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

// ---- materialization -----------------------------------------------------------------------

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

/** only the values of the tree (materialize copies whole nodes) */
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

/** the nodes of types, as the engine lists them (one type: store order, else by counter) */
function nodesOfTypes(typeNames: string[]): Node[] {
  const ds = getDataStore()
  if (typeNames.length === 1) return [...ds.iterateNodesByType(typeNames[0]!)]
  const all: Node[] = []
  for (const t of typeNames) for (const n of ds.iterateNodesByType(t)) all.push(n)
  return all
}

/** what views depend on: the queried type, its node types and the fields of the filter and sort */
export function viewKey(request: {
  type: string
  types: string[]
  filter: unknown
  sort: unknown
}): string {
  const tree: FieldTree = new Map()
  filterToTree(request.filter, tree)
  for (const s of normalizeSort(request.sort)) addPath(tree, s.path)
  return `${request.type}::${request.types.join("|")}::${treeKey(tree)}`
}

/**
 * The views of all nodes of `typeNames` for a filter and sort on `type` (the engine asks when the
 * filter or sort reads a field with a resolver), and the nodes and types the resolvers read.
 */
export async function computeViews(
  request: { type: string; types: string[]; filter: unknown; sort: unknown },
  rc: ResolveContext,
  collected: QueryDependencies,
): Promise<{ ids: string[]; views: unknown[] }> {
  const { schema } = rc
  const type = schema.getType(request.type)
  const tree: FieldTree = new Map()
  filterToTree(request.filter, tree)
  for (const s of normalizeSort(request.sort)) addPath(tree, s.path)
  readingNodesOfTypes(request.types)
  const nodes = nodesOfTypes(request.types)
  const ids: string[] = Array.from({ length: nodes.length })
  const views = await Promise.all(
    nodes.map(async (node, i) => {
      ids[i] = node.id
      const concrete =
        type && isAbstractType(type)
          ? (schema.getType(node.internal.type) as GraphQLObjectType)
          : type
      // (resolvers of nested objects, e.g. @fileByRelativePath, look up their root node)
      trackInlineObjects(node)
      return project(await materialize(node, concrete ?? undefined, tree, rc), tree)
    }),
  )
  void collected
  return { ids, views }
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
