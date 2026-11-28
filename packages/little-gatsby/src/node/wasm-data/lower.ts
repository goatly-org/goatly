/**
 * Lowers a page query to the plan IR of the WASM data side (`crates/lg-data`, see its README):
 * the fields are collected like the query executor collects them (`collectFields`), each field is
 * classified by its resolver (`resolverKinds`), and everything the WASM side does not reproduce
 * exactly makes the whole query unsupported – it then runs in JS, as before.
 *
 * Supported: one query operation; fragments and literal `@skip`/`@include`; aliases;
 * `__typename`; root fields `x(id: { eq })` and `allX(filter, sort, skip, limit)` selecting
 * `totalCount`, `nodes` and `__typename`; filters with one predicate (`eq`/`in` on an own scalar
 * field, `link: { id: { eq } }`, `links: { elemMatch: { id: { eq } } }`); sorts by own scalar
 * fields; own fields (scalars, Date, inline objects); `@link(by: "id")`; `@dateformat` with a
 * literal English `formatString`. Not: SitePage, interfaces and unions, JSON and custom scalars,
 * custom resolvers (also those of createResolvers), lists of lists.
 */
import {
  GraphQLBoolean,
  GraphQLFloat,
  GraphQLID,
  GraphQLInt,
  GraphQLString,
  Kind,
  defaultFieldResolver as graphqlDefaultFieldResolver,
  getArgumentValues,
  getNamedType,
  getNullableType,
  isInputObjectType,
  isLeafType,
  isListType,
  isNonNullType,
  isObjectType,
  print,
  typeFromAST,
  valueFromAST,
  type DocumentNode,
  type FieldNode,
  type FragmentDefinitionNode,
  type GraphQLField,
  type GraphQLInputType,
  type GraphQLNamedType,
  type GraphQLObjectType,
  type GraphQLOutputType,
  type GraphQLSchema,
  type ObjectValueNode,
  type OperationDefinitionNode,
  type SelectionSetNode,
  type ValueNode,
} from "../gql"
import { collectFields, documentSupported } from "../query/execute"
import { GraphQLDate, compileFormatTokens, dateFormatLocale } from "../schema/date"
import { defaultFieldResolver } from "../schema/extensions"
import { normalizeSort } from "../schema/query-engine"
import { resolverKinds, type ResolverKind } from "../schema/resolver-kinds"

export interface Shape {
  nonNull: boolean
  list: [] | [boolean]
}
export type Arg = { lit: unknown } | { var: string } | { list: Arg[] }
export type Filter =
  | { path: [string]; op: "eq" | "in"; value: Arg }
  | { link: string; list: boolean; target: string; op: "eq"; value: Arg }
export type Op =
  | { k: "typename"; name: string }
  | { k: "leaf"; field: string; scalar: string; shape: Shape }
  | { k: "date"; field: string; program: Array<string | { t: string }>; shape: Shape }
  | { k: "object"; field: string; sel: Sel; shape: Shape }
  | { k: "link"; field: string; target: string; sel: Sel; shape: Shape }
  | { k: "findOne"; type: string; id: Arg; sel: Sel; nonNull: boolean }
  | {
      k: "findMany"
      type: string
      connType: string
      filter: Filter | null
      sort: Array<{ path: [string]; desc: boolean }>
      skip: Arg | null
      limit: Arg | null
      sel: Array<[string, "totalCount" | { typename: string } | { nodes: Sel }]>
    }
export type Sel = Array<[string, Op]>
export interface PlanIR {
  vars: Array<{ name: string; type: string; default?: unknown }>
  root: Sel
}

export type Lowered = { ir: PlanIR; vars: string[] } | { unsupported: string }

class Unsupported extends Error {}
const no = (reason: string): never => {
  throw new Unsupported(reason)
}

/** the built-in scalars the WASM side serializes (by name, as the IR names them) */
const SCALARS = new Map<GraphQLNamedType, string>([
  [GraphQLString, "String"],
  [GraphQLInt, "Int"],
  [GraphQLFloat, "Float"],
  [GraphQLBoolean, "Boolean"],
  [GraphQLID, "ID"],
  [GraphQLDate, "Date"],
])
function scalarName(type: GraphQLNamedType): string | undefined {
  const known = SCALARS.get(type)
  if (known) return known
  // (the schema may hold its own instance of a built-in: the same name and serialize)
  for (const [scalar, name] of SCALARS)
    if (type.name === scalar.name && (type as any).serialize === (scalar as any).serialize)
      return name
  return undefined
}

function shapeOf(
  type: GraphQLOutputType,
  where: string,
): { shape: Shape; named: GraphQLNamedType } {
  const nonNull = isNonNullType(type)
  let t: GraphQLOutputType = getNullableType(type)
  let list: Shape["list"] = []
  if (isListType(t)) {
    const item = t.ofType as GraphQLOutputType
    const inner = getNullableType(item)
    if (isListType(inner)) no(`${where}: a list of lists`)
    list = [isNonNullType(item)]
    t = inner
  }
  return { shape: { nonNull, list }, named: t as GraphQLNamedType }
}

const isNodeType = (type: GraphQLNamedType): type is GraphQLObjectType =>
  isObjectType(type) && type.getInterfaces().some((i) => i.name === "Node")

function usesVariables(node: unknown): boolean {
  if (!node || typeof node !== "object") return false
  if (Array.isArray(node)) return node.some(usesVariables)
  if ((node as any).kind === Kind.VARIABLE) return true
  for (const key in node) {
    if (key === "loc") continue
    if (usesVariables((node as any)[key])) return true
  }
  return false
}

/** a scalar literal (no objects: they never reach the WASM side) */
function literal(value: unknown, where: string): { lit: unknown } {
  if (value === undefined) no(`${where}: an invalid literal`)
  if (value !== null && typeof value === "object") no(`${where}: an object or list literal`)
  if (typeof value === "number" && !Number.isFinite(value)) no(`${where}: a non-finite number`)
  return { lit: value }
}

/** a filter operand, skip or limit (`type`: its input type) */
function argOf(node: ValueNode, type: GraphQLInputType, where: string): Arg {
  if (node.kind === Kind.VARIABLE) return { var: node.name.value }
  if (node.kind === Kind.NULL) return { lit: null }
  const nullable = getNullableType(type) as GraphQLInputType
  if (isListType(nullable)) {
    const item = nullable.ofType as GraphQLInputType
    // (GraphQL wraps a single value where a list is expected)
    if (node.kind !== Kind.LIST) return { list: [argOf(node, item, where)] }
    return { list: node.values.map((v) => argOf(v, item, where)) }
  }
  if (node.kind === Kind.LIST || node.kind === Kind.OBJECT) no(`${where}: a list or object value`)
  return literal(valueFromAST(node, nullable), where)
}

interface Context {
  schema: GraphQLSchema
  fragments: Record<string, FragmentDefinitionNode>
}

const selectionSetsOf = (nodes: readonly FieldNode[]) =>
  nodes.flatMap((n) => (n.selectionSet ? [n.selectionSet] : []))

const isDefaultResolver = (resolve: unknown) =>
  resolve === undefined ||
  resolve === graphqlDefaultFieldResolver ||
  resolve === defaultFieldResolver

function kindOf(def: GraphQLField<unknown, unknown>, where: string): ResolverKind | undefined {
  if (isDefaultResolver(def.resolve)) return undefined
  const kind = resolverKinds.get(def.resolve as Function)
  if (!kind) no(`${where}: a custom resolver`)
  return kind
}

const SITE_PAGE = "SitePage"

function checkType(type: GraphQLNamedType, where: string) {
  if (type.name === SITE_PAGE) no(`${where}: reads SitePage nodes`)
}

/** the fields of `type` selected by `sets` */
function lowerSel(cx: Context, type: GraphQLObjectType, sets: readonly SelectionSetNode[]): Sel {
  checkType(type, type.name)
  if (type.isTypeOf) no(`${type.name}: isTypeOf`)
  const out: Sel = []
  for (const [key, nodes] of collectFields(cx.schema, cx.fragments, type, sets)) {
    const name = nodes[0]!.name.value
    const where = `${type.name}.${name}`
    if (name === "__typename") {
      out.push([key, { k: "typename", name: type.name }])
      continue
    }
    if (name.startsWith("__")) no(`${where}: introspection`)
    const def = type.getFields()[name]
    // (the executor leaves out fields the type does not have)
    if (!def) continue
    out.push([key, lowerField(cx, def, nodes, where)])
  }
  return out
}

function lowerField(
  cx: Context,
  def: GraphQLField<unknown, unknown>,
  nodes: FieldNode[],
  where: string,
): Op {
  const kind = kindOf(def, where)
  const { shape, named } = shapeOf(def.type, where)
  checkType(named, where)
  if (kind?.k === "findOne" || kind?.k === "findMany") no(`${where}: a root field below the root`)
  if (kind?.k === "link") {
    if (kind.by !== "id" || kind.from || kind.fromNode || kind.on != null || kind.inner != null)
      no(`${where}: @link with options`)
    if (!isNodeType(named) || named.isTypeOf) no(`${where}: @link to a non-node type`)
    const target = named as GraphQLObjectType
    return {
      k: "link",
      field: def.name,
      target: target.name,
      sel: lowerSel(cx, target, selectionSetsOf(nodes)),
      shape,
    }
  }
  if (kind?.k === "date") {
    if (kind.from || kind.fromNode || kind.inner != null) no(`${where}: @dateformat with options`)
    if (nodes.some((n) => usesVariables(n.arguments))) no(`${where}: @dateformat with variables`)
    const scalar = isLeafType(named) ? scalarName(named) : undefined
    if (!scalar) no(`${where}: @dateformat of a ${named.name}`)
    const args = getArgumentValues(def, nodes[0]!, {}) as Record<string, any>
    if (args.fromNow || args.difference) no(`${where}: fromNow / difference`)
    if (!args.formatString) return { k: "leaf", field: def.name, scalar: scalar!, shape }
    if (typeof args.formatString !== "string" || dateFormatLocale(args.locale) !== "en")
      no(`${where}: a formatString in another locale`)
    const program = compileFormatTokens(args.formatString)
    if (!program) no(`${where}: formatString "${args.formatString}" is formatted by dayjs`)
    return { k: "date", field: def.name, program: program!, shape }
  }
  // the field's own property (graphql-js' default resolver)
  if (def.args.length) no(`${where}: a field with arguments`)
  if (isLeafType(named)) {
    const scalar = scalarName(named)
    if (!scalar) no(`${where}: the scalar ${named.name}`)
    return { k: "leaf", field: def.name, scalar: scalar!, shape }
  }
  if (!isObjectType(named)) no(`${where}: an interface or union`)
  return {
    k: "object",
    field: def.name,
    sel: lowerSel(cx, named as GraphQLObjectType, selectionSetsOf(nodes)),
    shape,
  }
}

/** the only field of an object value (a predicate after flattening) */
function single(node: ValueNode, where: string) {
  if (node.kind !== Kind.OBJECT) no(`${where}: not an object`)
  const fields = (node as ObjectValueNode).fields
  if (fields.length !== 1) no(`${where}: more than one predicate`)
  return fields[0]!
}

function inputField(type: GraphQLInputType, name: string, where: string): GraphQLInputType {
  const t = getNullableType(type)
  if (!isInputObjectType(t)) no(`${where}: not an input object`)
  const field = (t as any).getFields()[name]
  if (!field) no(`${where}: unknown input field ${name}`)
  return field.type
}

/** a field filters and sorts can read as stored (no resolver, or a @dateformat passthrough) */
function ownScalarField(type: GraphQLObjectType, name: string, where: string) {
  const def = type.getFields()[name]
  if (!def) no(`${where}: unknown field ${name}`)
  const kind = kindOf(def!, where)
  if (kind && !(kind.k === "date" && (def!.resolve as any).__lgPassthrough))
    no(`${where}: ${name} is resolved`)
  const { named } = shapeOf(def!.type, where)
  if (!isLeafType(named) || !scalarName(named)) no(`${where}: ${name} is not a scalar`)
  return def!
}

function lowerFilter(
  node: ValueNode,
  type: GraphQLObjectType,
  filterType: GraphQLInputType,
  where: string,
): Filter | null {
  if (node.kind === Kind.VARIABLE) no(`${where}: a filter variable`)
  if (node.kind === Kind.NULL) return null
  if (node.kind !== Kind.OBJECT) no(`${where}: not an object`)
  if (!(node as ObjectValueNode).fields.length) return null
  const field = single(node, where)
  const name = field.name.value
  const def = type.getFields()[name]
  if (!def) no(`${where}: unknown field ${name}`)
  const kind = kindOf(def!, where)
  const fieldInput = inputField(filterType, name, where)
  if (kind?.k === "link") {
    if (kind.by !== "id" || kind.from || kind.fromNode || kind.on != null || kind.inner != null)
      no(`${where}: @link with options`)
    const { shape, named } = shapeOf(def!.type, where)
    if (!isNodeType(named)) no(`${where}: @link to a non-node type`)
    checkType(named, where)
    let inner = field.value
    let innerType = fieldInput
    const list = shape.list.length > 0
    if (list) {
      const elem = single(inner, where)
      if (elem.name.value !== "elemMatch") no(`${where}: ${name}: not elemMatch`)
      inner = elem.value
      innerType = inputField(innerType, "elemMatch", where)
    }
    const idField = single(inner, where)
    if (idField.name.value !== "id") no(`${where}: ${name}: a filter on a linked field`)
    const op = single(idField.value, where)
    if (op.name.value !== "eq") no(`${where}: ${name}.id: not eq`)
    const opType = inputField(inputField(innerType, "id", where), "eq", where)
    return {
      link: name,
      list,
      target: named.name,
      op: "eq",
      value: argOf(op.value, opType, where),
    }
  }
  ownScalarField(type, name, where)
  const op = single(field.value, where)
  const opName = op.name.value
  if (opName !== "eq" && opName !== "in") no(`${where}: the operator ${opName}`)
  const opType = inputField(fieldInput, opName, where)
  return { path: [name], op: opName as "eq" | "in", value: argOf(op.value, opType, where) }
}

function lowerRootField(
  cx: Context,
  def: GraphQLField<unknown, unknown>,
  nodes: FieldNode[],
  where: string,
): Op {
  const anyKind = kindOf(def, where)
  if (anyKind?.k !== "findOne" && anyKind?.k !== "findMany") no(`${where}: not a node query field`)
  const kind = anyKind as Extract<ResolverKind, { k: "findOne" | "findMany" }>
  if (kind.type === SITE_PAGE) no(`${where}: reads SitePage nodes`)
  const node = nodes[0]!
  const args = new Map((node.arguments ?? []).map((a) => [a.name.value, a]))
  const argType = (name: string) => def.args.find((a) => a.name === name)!.type
  if (kind.k === "findOne") {
    const named = getNamedType(def.type)
    if (!isObjectType(named) || named.name !== kind.type) no(`${where}: not an object type`)
    const id = args.get("id")
    if (args.size !== 1 || !id) no(`${where}: not a lookup by id`)
    const eq = single(id!.value, where)
    if (eq.name.value !== "eq") no(`${where}: id: not eq`)
    return {
      k: "findOne",
      type: kind.type,
      id: argOf(eq.value, inputField(argType("id"), "eq", where), where),
      sel: lowerSel(cx, named as GraphQLObjectType, selectionSetsOf(nodes)),
      nonNull: isNonNullType(def.type),
    }
  }
  for (const name of args.keys())
    if (name !== "filter" && name !== "sort" && name !== "skip" && name !== "limit")
      no(`${where}: the argument ${name}`)
  const conn = getNamedType(def.type)
  if (!isObjectType(conn)) no(`${where}: not a connection`)
  const nodesDef = (conn as GraphQLObjectType).getFields().nodes
  const nodeType = nodesDef && getNamedType(nodesDef.type)
  if (!nodeType || !isObjectType(nodeType) || nodeType.name !== kind.type)
    no(`${where}: not a connection of ${kind.type}`)
  const type = nodeType as GraphQLObjectType
  const filterArg = args.get("filter")
  const filter = filterArg
    ? lowerFilter(filterArg.value, type, argType("filter"), `${where}(filter)`)
    : null
  let sort: Array<{ path: [string]; desc: boolean }> = []
  const sortArg = args.get("sort")
  if (sortArg) {
    if (usesVariables(sortArg.value)) no(`${where}: a sort with variables`)
    const value = valueFromAST(sortArg.value, argType("sort"))
    if (value === undefined) no(`${where}: an invalid sort`)
    sort = normalizeSort(value).map((s) => {
      if (s.path.length !== 1) no(`${where}: a sort by a nested field`)
      ownScalarField(type, s.path[0]!, `${where}(sort)`)
      return { path: [s.path[0]!], desc: s.order === "DESC" }
    })
  }
  const intArg = (name: string): Arg | null => {
    const a = args.get(name)
    return a ? argOf(a.value, argType(name), `${where}(${name})`) : null
  }
  const sel: Array<[string, "totalCount" | { typename: string } | { nodes: Sel }]> = []
  const connType = conn as GraphQLObjectType
  for (const [key, fieldNodes] of collectFields(
    cx.schema,
    cx.fragments,
    connType,
    selectionSetsOf(nodes),
  )) {
    const name = fieldNodes[0]!.name.value
    if (name === "__typename") {
      sel.push([key, { typename: connType.name }])
      continue
    }
    const fieldDef = connType.getFields()[name]
    if (!fieldDef) continue
    if (!isDefaultResolver(fieldDef.resolve)) no(`${where}.${name}: a custom resolver`)
    if (name === "totalCount") sel.push([key, "totalCount"])
    else if (name === "nodes")
      sel.push([key, { nodes: lowerSel(cx, type, selectionSetsOf(fieldNodes)) }])
    else no(`${where}.${name}: not supported`)
  }
  return {
    k: "findMany",
    type: type.name,
    connType: connType.name,
    filter,
    sort,
    skip: intArg("skip"),
    limit: intArg("limit"),
    sel,
  }
}

/** the declared variables (built-in scalars and lists of them only) */
function lowerVars(schema: GraphQLSchema, operation: OperationDefinitionNode) {
  const vars: PlanIR["vars"] = []
  for (const def of operation.variableDefinitions ?? []) {
    const name = def.variable.name.value
    const type = typeFromAST(schema, def.type as any) as GraphQLInputType | undefined
    if (!type) no(`$${name}: unknown type`)
    let t: GraphQLInputType = getNullableType(type!) as GraphQLInputType
    if (isListType(t)) t = getNullableType(t.ofType as GraphQLInputType) as GraphQLInputType
    if (!isLeafType(t) || !scalarName(t)) no(`$${name}: the type ${print(def.type)}`)
    const v: PlanIR["vars"][number] = { name, type: print(def.type) }
    if (def.defaultValue) {
      const value = valueFromAST(def.defaultValue, type!)
      if (value === undefined) no(`$${name}: an invalid default`)
      const items = Array.isArray(value) ? value : [value]
      for (const item of items)
        if (item !== null && typeof item === "object") no(`$${name}: an object default`)
      v.default = value
    }
    vars.push(v)
  }
  return vars
}

/** lowers a validated query document (see the module comment) */
export function lowerQuery(schema: GraphQLSchema, document: DocumentNode): Lowered {
  try {
    let operation: OperationDefinitionNode | undefined
    const fragments: Record<string, FragmentDefinitionNode> = Object.create(null)
    for (const definition of document.definitions) {
      if (definition.kind === Kind.OPERATION_DEFINITION) {
        if (operation) no("more than one operation")
        operation = definition
      } else if (definition.kind === Kind.FRAGMENT_DEFINITION)
        fragments[definition.name.value] = definition
      else no("a type system definition")
    }
    if (!operation || operation.operation !== "query") no("not a query")
    if (!documentSupported(document)) no("@skip / @include with variables")
    const op = operation!
    const root = schema.getQueryType()
    if (!root) no("no query type")
    const cx: Context = { schema, fragments }
    const vars = lowerVars(schema, op)
    const sel: Sel = []
    for (const [key, nodes] of collectFields(schema, fragments, root!, [op.selectionSet])) {
      const name = nodes[0]!.name.value
      if (name === "__typename") {
        sel.push([key, { k: "typename", name: root!.name }])
        continue
      }
      if (name.startsWith("__")) no(`${name}: introspection`)
      const def = root!.getFields()[name]
      if (!def) continue
      sel.push([key, lowerRootField(cx, def, nodes, `Query.${name}`)])
    }
    if (!sel.length) no("no fields")
    return { ir: { vars, root: sel }, vars: vars.map((v) => v.name) }
  } catch (e) {
    if (e instanceof Unsupported) return { unsupported: e.message }
    return { unsupported: `lowering failed: ${(e as Error)?.message ?? String(e)}` }
  }
}
