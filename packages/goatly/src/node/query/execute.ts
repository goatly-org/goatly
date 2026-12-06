import {
  GraphQLBoolean,
  GraphQLFloat,
  GraphQLID,
  GraphQLIncludeDirective,
  GraphQLInt,
  GraphQLSkipDirective,
  GraphQLString,
  Kind,
  SchemaMetaFieldDef,
  TypeMetaFieldDef,
  TypeNameMetaFieldDef,
  assertValidSchema,
  defaultTypeResolver,
  execute,
  getArgumentValues,
  getDirectiveValues,
  getNamedType,
  getVariableValues,
  isAbstractType,
  isLeafType,
  isListType,
  isNonNullType,
  isObjectType,
  typeFromAST,
  type DocumentNode,
  type ExecutionResult,
  type FieldNode,
  type FragmentDefinitionNode,
  type GraphQLAbstractType,
  type GraphQLField,
  type GraphQLLeafType,
  type GraphQLObjectType,
  type GraphQLOutputType,
  type GraphQLResolveInfo,
  type GraphQLSchema,
  type OperationDefinitionNode,
  type SelectionSetNode,
} from "../gql"
import {
  handedOutOf,
  isNodeObjectType,
  isRootFree,
  sharesArgs,
  syncVariantOf,
  trackInlineObjects,
  tracksResults,
  type HandedOut,
} from "../schema/inline-objects"
import type { Node } from "../types"

/**
 * Executes queries like graphql-js' `execute`, from a plan compiled once per document: the fields
 * of each selection set are collected once (not for every object of a list), the arguments of
 * goatly's own resolvers are computed once per query (not for every node), fields without
 * a resolver are read without a resolve info, and goatly's own resolvers run their
 * synchronous variants (no promise per field). Page queries, whose results are only serialized,
 * get plain objects (`plainObjects`): graphql-js' prototype-less ones are dictionaries in V8,
 * slower to build and to `JSON.stringify`.
 *
 * The result is graphql-js': the same data in the same key order, the same resolver calls (with
 * the same arguments, context and resolve info, `path` included) in the same order. Anything
 * this plan does not cover runs on graphql-js: documents with introspection fields, `@skip` /
 * `@include` with variables, other operations than one query, and any query that hits an error
 * (a resolver that throws, a non-null field without a value, ...) – that query is executed again
 * by graphql-js, which reports its errors with their paths and partial data.
 */

interface Path {
  readonly prev: Path | undefined
  readonly key: string | number
  readonly typename: string | undefined
}

/** one execution of a plan */
interface Run {
  schema: GraphQLSchema
  fragments: Record<string, FragmentDefinitionNode>
  operation: OperationDefinitionNode
  variableValues: Record<string, unknown>
  context: unknown
  /** arguments of resolvers that share them, by field plan */
  args: Map<FieldPlan, Record<string, unknown>> | undefined
  /** result objects with Object.prototype (they are only serialized), else prototype-less ones */
  plainObjects: boolean
  /**
   * the nodes handed out through the context's node model, when the nodes of the result are handed
   * out here (see completeObject)
   */
  roots: HandedOut | undefined
}

/** completes a resolved value of a field (a promise when part of it is asynchronous) */
type Complete = (
  run: Run,
  value: unknown,
  path: Path | undefined,
  info: Info | undefined,
) => unknown

type Info = GraphQLResolveInfo

interface FieldPlan {
  /** response name */
  key: string
  name: string
  nodes: FieldNode[]
  def: GraphQLField<unknown, unknown>
  parentType: GraphQLObjectType
  /** undefined: graphql-js' default field resolver (else the resolver's synchronous variant) */
  resolve: GraphQLField<unknown, unknown>["resolve"]
  /** `__typename` */
  typename: boolean
  /** the field has arguments */
  hasArgs: boolean
  /** the resolver never changes its arguments: one object for all its calls in a query */
  shareArgs: boolean
  /** the completion needs the field's path / resolve info (objects, lists, abstract types) */
  needsPath: boolean
  needsInfo: boolean
  /** the resolver may look up the root node of an object (not `rootFree`) */
  looksUp: boolean
  /** the plan of the field's objects, when its type is an object type */
  object?: ObjectPlan
  complete: Complete
}

interface ObjectPlan {
  plan: Plan
  type: GraphQLObjectType
  /** the field nodes whose selection sets are collected */
  nodes: readonly FieldNode[]
  fields?: FieldPlan[]
  /** its objects are nodes that are handed out when they are completed (see completeObject) */
  handsOut?: boolean
}

interface Plan {
  schema: GraphQLSchema
  operation: OperationDefinitionNode
  fragments: Record<string, FragmentDefinitionNode>
  root: ObjectPlan
}

/** a plan per document and schema (undefined: graphql-js executes the document) */
const plans = new WeakMap<DocumentNode, { schema: GraphQLSchema; plan: Plan | undefined }>()

/** queries graphql-js executed instead (unsupported documents, errors): for tests */
export const executeStats = { planned: 0, fallbacks: 0 }

/** graphql-js' execute, after the plan could not be used */
function fallback(args: Parameters<typeof execute>[0]) {
  executeStats.fallbacks++
  // (graphql-js does not hand out the nodes of the result: the resolvers that return them do)
  const roots = handedOutOf(args.contextValue)
  if (roots) roots.completion = false
  return execute(args)
}

/** graphql-js' isPromise (primitives first: no `then` lookup on their prototype) */
const isPromise = (value: unknown): value is Promise<unknown> =>
  ((typeof value === "object" && value !== null) || typeof value === "function") &&
  typeof (value as any).then === "function"

/**
 * `execute()` of graphql-js for the queries goatly runs (page, static and API queries):
 * the same result, faster. Rejects nothing graphql-js would not reject.
 */
export function executeQuery(
  args: {
    schema: GraphQLSchema
    document: DocumentNode
    variableValues?: Record<string, unknown>
    contextValue?: unknown
  },
  options: {
    /**
     * Results with Object.prototype objects, which `JSON.stringify` writes faster on Node (page
     * queries, whose results are only serialized). Without it they have no prototype, like
     * graphql-js' (what API callers such as createPages get).
     */
    plainObjects?: boolean
  } = {},
): ExecutionResult | Promise<ExecutionResult> {
  const plan = planFor(args.schema, args.document)
  // (graphql-js rejects variables that are not an object)
  if (!plan || (args.variableValues != null && typeof args.variableValues !== "object"))
    return fallback(args)
  const coerced = getVariableValues(
    args.schema,
    plan.operation.variableDefinitions ?? [],
    args.variableValues ?? {},
    { maxErrors: 50 },
  )
  // (graphql-js reports them)
  if (coerced.errors) return fallback(args)
  executeStats.planned++
  const roots = tracksResults() ? handedOutOf(args.contextValue) : undefined
  if (roots) roots.completion = true
  const run: Run = {
    schema: args.schema,
    fragments: plan.fragments,
    operation: plan.operation,
    variableValues: coerced.coerced,
    context: args.contextValue,
    args: undefined,
    plainObjects: options.plainObjects === true,
    roots,
  }
  let data: unknown
  try {
    data = executeFields(run, plan.root, undefined, undefined)
  } catch {
    return fallback(args)
  }
  if (isPromise(data))
    return data.then(
      (value) => ({ data: value as Record<string, unknown> }),
      () => fallback(args),
    )
  return { data: data as Record<string, unknown> }
}

function planFor(schema: GraphQLSchema, document: DocumentNode): Plan | undefined {
  const cached = plans.get(document)
  if (cached && cached.schema === schema) return cached.plan
  let plan: Plan | undefined
  try {
    // (graphql-js throws for an invalid schema: it does, on its path)
    assertValidSchema(schema)
    plan = compile(schema, document)
  } catch {
    plan = undefined
  }
  plans.set(document, { schema, plan })
  return plan
}

function compile(schema: GraphQLSchema, document: DocumentNode): Plan | undefined {
  let operation: OperationDefinitionNode | undefined
  const fragments: Record<string, FragmentDefinitionNode> = Object.create(null)
  for (const definition of document.definitions) {
    if (definition.kind === Kind.OPERATION_DEFINITION) {
      // (several operations need an operation name: graphql-js reports that)
      if (operation) return undefined
      operation = definition
    } else if (definition.kind === Kind.FRAGMENT_DEFINITION)
      fragments[definition.name.value] = definition
  }
  if (!operation || operation.operation !== "query") return undefined
  const root = schema.getQueryType()
  if (!root || !supported(document)) return undefined
  const plan: Plan = {
    schema,
    operation,
    fragments,
    root: undefined as unknown as ObjectPlan,
  }
  plan.root = { plan, type: root, nodes: [] }
  // (the root's fields come from the operation's selection set)
  plan.root.fields = fieldPlans(plan, root, [operation.selectionSet])
  if (plan.root.fields.some((f) => f.def === SchemaMetaFieldDef || f.def === TypeMetaFieldDef))
    return undefined
  return plan
}

/**
 * Documents whose field collection does not depend on variables (`@skip`/`@include` with
 * literal arguments only) and whose response names are plain object keys.
 */
function supported(node: unknown): boolean {
  if (!node || typeof node !== "object") return true
  if (Array.isArray(node)) return node.every(supported)
  const n = node as any
  if (n.kind === Kind.DIRECTIVE) {
    const name = n.name.value
    if ((name === "skip" || name === "include") && n.arguments?.some(usesVariables)) return false
    return true
  }
  if (n.kind === Kind.FIELD && (n.alias?.value ?? n.name.value) === "__proto__") return false
  if (n.kind === Kind.OPERATION_DEFINITION) return supported(n.selectionSet)
  if (n.kind === Kind.FRAGMENT_DEFINITION) return supported(n.selectionSet)
  if (n.kind === Kind.DOCUMENT) return supported(n.definitions)
  if (n.kind === Kind.SELECTION_SET) return supported(n.selections)
  return supported(n.directives) && supported(n.selectionSet)
}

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

// ---- field collection (graphql-js' collectFields, without variables) -------------------------

function shouldInclude(node: { directives?: readonly any[] }): boolean {
  if (!node.directives?.length) return true
  const skip = getDirectiveValues(GraphQLSkipDirective, node as any, {})
  if (skip?.if === true) return false
  const include = getDirectiveValues(GraphQLIncludeDirective, node as any, {})
  return include?.if !== false
}

function conditionMatches(
  schema: GraphQLSchema,
  fragment: { typeCondition?: any },
  type: GraphQLObjectType,
): boolean {
  if (!fragment.typeCondition) return true
  const condition = typeFromAST(schema, fragment.typeCondition)
  if (condition === type) return true
  return !!condition && isAbstractType(condition) && schema.isSubType(condition, type)
}

function collect(
  plan: Plan,
  type: GraphQLObjectType,
  selectionSet: SelectionSetNode,
  fields: Map<string, FieldNode[]>,
  visited: Set<string>,
) {
  for (const selection of selectionSet.selections) {
    switch (selection.kind) {
      case Kind.FIELD: {
        if (!shouldInclude(selection)) continue
        const key = selection.alias ? selection.alias.value : selection.name.value
        const list = fields.get(key)
        if (list) list.push(selection)
        else fields.set(key, [selection])
        break
      }
      case Kind.INLINE_FRAGMENT:
        if (!shouldInclude(selection) || !conditionMatches(plan.schema, selection, type)) continue
        collect(plan, type, selection.selectionSet, fields, visited)
        break
      case Kind.FRAGMENT_SPREAD: {
        const name = selection.name.value
        if (visited.has(name) || !shouldInclude(selection)) continue
        visited.add(name)
        const fragment = plan.fragments[name]
        if (!fragment || !conditionMatches(plan.schema, fragment, type)) continue
        collect(plan, type, fragment.selectionSet, fields, visited)
        break
      }
    }
  }
}

function fieldPlans(
  plan: Plan,
  type: GraphQLObjectType,
  selectionSets: readonly SelectionSetNode[],
): FieldPlan[] {
  const fields = new Map<string, FieldNode[]>()
  const visited = new Set<string>()
  for (const set of selectionSets) collect(plan, type, set, fields, visited)
  const out: FieldPlan[] = []
  for (const [key, nodes] of fields) {
    const name = nodes[0]!.name.value
    let def: GraphQLField<unknown, unknown> | undefined
    if (name === SchemaMetaFieldDef.name && plan.schema.getQueryType() === type)
      def = SchemaMetaFieldDef
    else if (name === TypeMetaFieldDef.name && plan.schema.getQueryType() === type)
      def = TypeMetaFieldDef
    else if (name === TypeNameMetaFieldDef.name) def = TypeNameMetaFieldDef
    else def = type.getFields()[name]
    // (graphql-js leaves out fields the type does not have)
    if (!def) continue
    const named = getNamedType(def.type)
    const composite = !isLeafType(named)
    // (resolveType and isTypeOf get the field's resolve info)
    const typeInfo = isAbstractType(named) || (isObjectType(named) && !!named.isTypeOf)
    const field: FieldPlan = {
      key,
      name,
      nodes,
      def,
      parentType: type,
      resolve: syncVariantOf(def.resolve),
      typename: def === TypeNameMetaFieldDef,
      hasArgs: def.args.length > 0,
      shareArgs: def.resolve !== undefined && sharesArgs(def.resolve),
      needsPath: def.resolve !== undefined || composite,
      needsInfo: def.resolve !== undefined || typeInfo,
      looksUp: !isRootFree(def.resolve),
      complete: undefined as unknown as Complete,
    }
    field.complete = completer(plan, field, def.type)
    out.push(field)
  }
  return out
}

// ---- execution -------------------------------------------------------------------------------

/** handles the rejections of promises a failed execution leaves behind */
function settle(values: unknown[]) {
  for (const value of values) if (isPromise(value)) value.then(undefined, () => {})
}

const fieldsOf = (plan: ObjectPlan): FieldPlan[] =>
  (plan.fields ??= fieldPlans(
    plan.plan,
    plan.type,
    plan.nodes.flatMap((node) => (node.selectionSet ? [node.selectionSet] : [])),
  ))

function executeFields(
  run: Run,
  plan: ObjectPlan,
  source: unknown,
  path: Path | undefined,
): unknown {
  const fields = fieldsOf(plan)
  const out: Record<string, unknown> = run.plainObjects ? {} : Object.create(null)
  let pending: unknown[] | undefined
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!
    let value: unknown
    try {
      value = executeField(run, field, source, path)
    } catch (e) {
      if (pending) settle(pending)
      throw e
    }
    if (isPromise(value)) {
      out[field.key] = null
      ;(pending ??= []).push(field.key, value)
    } else out[field.key] = value
  }
  if (!pending) return out
  const keys = pending
  const promises: unknown[] = []
  for (let i = 1; i < keys.length; i += 2) promises.push(keys[i])
  return Promise.all(promises).then((values) => {
    for (let i = 0; i < values.length; i++) out[keys[2 * i] as string] = values[i]
    return out
  })
}

function executeField(run: Run, field: FieldPlan, source: unknown, parent: Path | undefined) {
  if (field.typename) return field.parentType.name
  const path: Path | undefined = field.needsPath
    ? { prev: parent, key: field.key, typename: field.parentType.name }
    : undefined
  let info: Info | undefined
  let value: unknown
  const resolve = field.resolve
  if (resolve === undefined) {
    // graphql-js' defaultFieldResolver (graphql-js coerces the arguments first: they may fail)
    if (field.hasArgs) argsOf(run, field, true)
    if (source !== null && (typeof source === "object" || typeof source === "function")) {
      value = (source as any)[field.name]
      if (typeof value === "function") {
        info = resolveInfo(run, field, path ?? fieldPath(field, parent))
        value = (source as any)[field.name](argsOf(run, field), run.context, info)
      }
    }
  } else {
    info = resolveInfo(run, field, path!)
    value = resolve(source, argsOf(run, field), run.context, info)
  }
  if (field.needsInfo) info ??= resolveInfo(run, field, path!)
  if (isPromise(value)) return value.then((resolved) => field.complete(run, resolved, path, info))
  return field.complete(run, value, path, info)
}

const fieldPath = (field: FieldPlan, parent: Path | undefined): Path => ({
  prev: parent,
  key: field.key,
  typename: field.parentType.name,
})

function resolveInfo(run: Run, field: FieldPlan, path: Path): Info {
  return {
    fieldName: field.def.name,
    fieldNodes: field.nodes,
    returnType: field.def.type,
    parentType: field.parentType,
    path,
    schema: run.schema,
    fragments: run.fragments,
    rootValue: undefined,
    operation: run.operation,
    variableValues: run.variableValues,
  }
}

const EMPTY_ARGS = Object.freeze({}) as Record<string, unknown>

/** a field's arguments (`check`: only coerced, once per query, for a field without resolver) */
function argsOf(run: Run, field: FieldPlan, check = false): Record<string, unknown> {
  if (!field.hasArgs) return field.shareArgs ? EMPTY_ARGS : {}
  if (!field.shareArgs && !check)
    return getArgumentValues(field.def, field.nodes[0]!, run.variableValues)
  const cache = (run.args ??= new Map())
  let args = cache.get(field)
  if (!args) {
    args = getArgumentValues(field.def, field.nodes[0]!, run.variableValues)
    cache.set(field, args)
  }
  return args
}

// ---- completion --------------------------------------------------------------------------------

function nullError(field: FieldPlan): Error {
  return new Error(
    `Cannot return null for non-nullable field ${field.parentType.name}.${field.def.name}.`,
  )
}

function completer(plan: Plan, field: FieldPlan, type: GraphQLOutputType): Complete {
  if (isNonNullType(type)) {
    const inner = completer(plan, field, type.ofType)
    return (run, value, path, info) => {
      if (value instanceof Error) throw value
      const completed = inner(run, value, path, info)
      if (completed === null) throw nullError(field)
      return completed
    }
  }
  if (isListType(type)) {
    const item = completer(plan, field, type.ofType)
    return (run, value, path, info) => {
      if (value instanceof Error) throw value
      if (value == null) return null
      if (typeof value !== "object" || typeof (value as any)[Symbol.iterator] !== "function")
        throw new Error(`Expected Iterable for field "${field.parentType.name}.${field.name}".`)
      // (an iterable is completed while it is read, like graphql-js does: e.g. the lazy node
      // lists of large connections, which load one node at a time)
      const out: unknown[] = []
      let promises = false
      try {
        if (Array.isArray(value))
          for (let i = 0; i < value.length; i++) {
            const completed = completeItem(run, field, item, value[i], i, path, info)
            if (isPromise(completed)) promises = true
            out.push(completed)
          }
        else
          for (const raw of value as Iterable<unknown>) {
            const completed = completeItem(run, field, item, raw, out.length, path, info)
            if (isPromise(completed)) promises = true
            out.push(completed)
          }
      } catch (e) {
        if (promises) settle(out)
        // (graphql-js reads every item, and handles the rejections of the promises among them)
        if (Array.isArray(value)) settle(value)
        throw e
      }
      return promises ? Promise.all(out) : out
    }
  }
  if (isLeafType(type)) {
    const serialize = serializer(type)
    return (_run, value) => {
      if (value instanceof Error) throw value
      if (value == null) return null
      return serialize(value)
    }
  }
  if (isAbstractType(type)) return abstractCompleter(plan, field, type)
  const object: ObjectPlan = { plan, type: type as GraphQLObjectType, nodes: field.nodes }
  field.object = object
  return (run, value, path, info) => {
    if (value instanceof Error) throw value
    if (value == null) return null
    return completeObject(run, object, value, path, info)
  }
}

/**
 * Whether a resolver that may look up a root node gets an object of the nodes `object` completes:
 * the node or an object inside it (not the nodes it links to – they are completed themselves).
 */
function lookedUpBelow(object: ObjectPlan): boolean {
  if (!isRootFree(object.type.isTypeOf)) return true
  for (const field of fieldsOf(object)) {
    if (field.typename) continue
    if (field.looksUp) return true
    const named = getNamedType(field.def.type)
    if (isAbstractType(named)) {
      // (inline objects of several types: their plans are made when one is completed)
      if (
        !isRootFree(named.resolveType) ||
        object.plan.schema.getPossibleTypes(named).some((type) => !isNodeObjectType(type))
      )
        return true
    } else if (field.object && !isNodeObjectType(named) && lookedUpBelow(field.object)) return true
  }
  return false
}

/** a node of the result is handed out, like by the node model (see HandedOut.completion) */
function handOut(roots: HandedOut, value: unknown) {
  if (typeof (value as any)?.id === "string" && (value as any).internal)
    trackInlineObjects(value as Node, roots)
}

function completeItem(
  run: Run,
  field: FieldPlan,
  item: Complete,
  raw: unknown,
  index: number,
  path: Path | undefined,
  info: Info | undefined,
): unknown {
  const itemPath: Path | undefined = field.needsPath
    ? { prev: path, key: index, typename: undefined }
    : undefined
  return isPromise(raw)
    ? raw.then((resolved) => item(run, resolved, itemPath, info))
    : item(run, raw, itemPath, info)
}

function completeObject(
  run: Run,
  object: ObjectPlan,
  value: unknown,
  path: Path | undefined,
  info: Info | undefined,
): unknown {
  // The nodes of the result are handed out here, where the query's selection is known: the ones
  // with a resolver in it that may look up the root of one of their objects. A memoized node that
  // a plugin's resolver returns is one, too.
  if (
    run.roots !== undefined &&
    (object.handsOut ??= isNodeObjectType(object.type) && lookedUpBelow(object))
  )
    handOut(run.roots, value)
  if (object.type.isTypeOf) {
    const matches = object.type.isTypeOf(value, run.context, info!)
    if (isPromise(matches))
      return matches.then((ok) => {
        if (!ok) throw new Error(`Expected value of type "${object.type.name}".`)
        return executeFields(run, object, value, path)
      })
    if (!matches) throw new Error(`Expected value of type "${object.type.name}".`)
  }
  return executeFields(run, object, value, path)
}

function abstractCompleter(plan: Plan, field: FieldPlan, type: GraphQLAbstractType): Complete {
  /** a plan per runtime type (validated once) */
  const objects = new Map<string, ObjectPlan>()
  const objectFor = (run: Run, name: unknown): ObjectPlan => {
    if (typeof name !== "string") throw new Error(`Abstract type "${type.name}": no type.`)
    let object = objects.get(name)
    if (!object) {
      const runtime = run.schema.getType(name)
      if (!runtime || !isObjectType(runtime) || !run.schema.isSubType(type, runtime))
        throw new Error(`Abstract type "${type.name}": invalid runtime type "${name}".`)
      object = { plan, type: runtime, nodes: field.nodes }
      objects.set(name, object)
    }
    return object
  }
  return (run, value, path, info) => {
    if (value instanceof Error) throw value
    if (value == null) return null
    const resolveType = type.resolveType ?? defaultTypeResolver
    // (a plugin's resolveType gets the node model, too)
    if (run.roots !== undefined && !isRootFree(type.resolveType)) handOut(run.roots, value)
    const name = resolveType(value, run.context, info!, type)
    if (isPromise(name))
      return name.then((resolved) =>
        completeObject(run, objectFor(run, resolved), value, path, info!),
      )
    return completeObject(run, objectFor(run, name), value, path, info!)
  }
}

const MAX_INT = 2147483647
const MIN_INT = -2147483648

/** a leaf type's serialize, with the identity cases of the built-in scalars inlined */
function serializer(type: GraphQLLeafType): (value: unknown) => unknown {
  const checked = (value: unknown) => {
    const serialized = type.serialize(value)
    if (serialized == null) throw new Error(`Expected ${type.name}.serialize to return a value.`)
    return serialized
  }
  if (type === GraphQLString || type === GraphQLID)
    return (value) => (typeof value === "string" ? value : checked(value))
  if (type === GraphQLBoolean)
    return (value) => (typeof value === "boolean" ? value : checked(value))
  if (type === GraphQLInt)
    return (value) =>
      typeof value === "number" && Number.isInteger(value) && value <= MAX_INT && value >= MIN_INT
        ? value
        : checked(value)
  if (type === GraphQLFloat)
    return (value) => (typeof value === "number" && Number.isFinite(value) ? value : checked(value))
  return checked
}
