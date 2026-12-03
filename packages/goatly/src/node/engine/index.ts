/**
 * goatly's GraphQL engine: every query (page, static and API queries, `nodeModel` queries) runs
 * in the Rust engine of @goatly/wasm, one instance per thread. This module is its host: it
 * describes the schema and documents to it, answers its calls into JS (JS resolvers, values only
 * JS holds, custom scalars, regex and glob filters, nodes from the datastore) and turns its
 * results into graphql-js results.
 *
 * The engine also parses and validates documents, coerces variables and arguments and resolves
 * introspection (its front end, crate/src/gql): graphql-js is the schema's type system here – the
 * schema is built in JS (graphql-compose, plugins, inference) – and its GraphQLError, but it
 * processes no documents.
 */
import picomatch from "picomatch"
import {
  GraphQLError,
  TypeNameMetaFieldDef,
  isObjectType,
  type FieldNode,
  type FragmentDefinitionNode,
  type GraphQLField,
  type GraphQLLeafType,
  type GraphQLObjectType,
  type GraphQLAbstractType,
  type GraphQLResolveInfo,
  type GraphQLScalarType,
  type GraphQLSchema,
  type OperationDefinitionNode,
} from "../gql"
import {
  Engine,
  type EngineDoc,
  type EngineError,
  type EngineHost,
  type Path,
  type Prepared,
  type ViewRequest,
  type Views,
} from "@goatly/wasm"
import {
  getDataStore,
  getDataStoreGeneration,
  getNode,
  getSitePageReadWatcher,
  nodeTypeOf,
  readingNodesOfTypes,
} from "../datastore"
import { QueryDependencies } from "../query/dependencies"
import { getTypeTick, getTypesTick } from "../redux"
import { createGraphQLContext, getSchema } from "../schema"
import { sharesArgs, syncVariantOf, trackInlineObjects } from "../schema/inline-objects"
import { computeViews, getNodeTypeNames, normalizeSort, viewKey } from "./materialize"
import { buildSchemaIR, type SchemaIR } from "./schema-ir"
import { inspect } from "./inspect"
import { compileFormatTokens, dateFormatLocale } from "../schema/date"

interface Group {
  parent: GraphQLObjectType
  def: GraphQLField<unknown, unknown>
  /** the ids of the field nodes in the document's AST */
  ids: number[]
  /** the field nodes (from the AST, on first use) */
  nodes: FieldNode[] | undefined
  resolve: ((...args: any[]) => unknown) | undefined
  /** the resolver never changes its arguments: one object for all its calls in an execution */
  shareArgs: boolean
}

/** what resolve infos need of a document: its operation and fragments, the groups of its fields */
interface DocState {
  doc: EngineDoc
  operation?: OperationDefinitionNode
  fragments?: Record<string, FragmentDefinitionNode>
  /** groups the engine registered: id → the fields of a response key */
  groups: Map<number, Group>
}

interface ExecState {
  schema: GraphQLSchema
  ir: SchemaIR
  doc: DocState
  /** the coerced variables */
  variables: Record<string, unknown>
  context: unknown
  args: Map<number, unknown>
  /** resolvers as graphql-js calls them: no synchronous variants */
  strict: boolean
}

let engine: Engine | undefined
let ir: SchemaIR | undefined
let irSchema: GraphQLSchema | undefined
let generation = getDataStoreGeneration()
const execs = new Map<number, ExecState>()
let docStates = new WeakMap<EngineDoc, DocState>()
const regexes = new Map<string, RegExp>()
const globs = new Map<string, (s: string) => boolean>()

function toRegExp(value: unknown): RegExp {
  if (value instanceof RegExp) return value
  const str = String(value)
  let re = regexes.get(str)
  if (!re) {
    const m = /^\/(.*)\/([gimsuyd]*)$/s.exec(str)
    re = m ? new RegExp(m[1]!, m[2]!.replace("g", "")) : new RegExp(str)
    if (regexes.size > 1000) regexes.clear()
    regexes.set(str, re)
  }
  return re
}

function globOf(value: unknown): (s: string) => boolean {
  const str = String(value)
  let g = globs.get(str)
  if (!g) {
    g = picomatch(str)
    if (globs.size > 1000) globs.clear()
    globs.set(str, g)
  }
  return g
}

const EMPTY_ARGS = Object.freeze({}) as Record<string, unknown>

/** GOATLY_ENGINE_RAW=0: nodes go to the engine decoded, not as the datastore's records (debugging) */
const rawRecords = process.env.GOATLY_ENGINE_RAW !== "0"

function groupOf(e: ExecState, id: number): Group {
  const g = e.doc.groups.get(id)
  if (!g) throw new Error(`goatly engine: unknown field group ${id}`)
  return g
}

/**
 * the arguments of a call (the engine coerced them: a new object per call, undefined without
 * arguments), one object for all calls of a resolver that never changes them
 */
function argsOf(e: ExecState, id: number, g: Group, args: unknown): Record<string, unknown> {
  if (args === undefined) return g.shareArgs ? EMPTY_ARGS : {}
  if (!g.shareArgs) return args as Record<string, unknown>
  let shared = e.args.get(id)
  if (!shared) {
    shared = args
    e.args.set(id, shared)
  }
  return shared as Record<string, unknown>
}

/** the document's operation and fragments (graphql-js' buildExecutionContext) */
function docParts(d: DocState) {
  if (!d.operation) {
    const fragments: Record<string, FragmentDefinitionNode> = Object.create(null)
    for (const def of d.doc.ast.document.definitions) {
      if (def.kind === "OperationDefinition") d.operation ??= def
      else if (def.kind === "FragmentDefinition") fragments[def.name.value] = def
    }
    d.fragments = fragments
  }
  return d as Required<DocState>
}

function nodesOf(e: ExecState, g: Group): FieldNode[] {
  return (g.nodes ??= g.ids.map((id) => e.doc.doc.ast.nodes[id]))
}

function infoOf(e: ExecState, g: Group, path: Path): GraphQLResolveInfo {
  const parts = docParts(e.doc)
  return {
    fieldName: g.def.name,
    fieldNodes: nodesOf(e, g),
    returnType: g.def.type,
    parentType: g.parent,
    path,
    schema: e.schema,
    fragments: parts.fragments,
    rootValue: undefined,
    operation: parts.operation,
    variableValues: e.variables,
  }
}

/** graphql-js' defaultFieldResolver */
function defaultFieldResolver(
  source: any,
  args: unknown,
  context: unknown,
  info: GraphQLResolveInfo,
): unknown {
  if ((typeof source === "object" && source !== null) || typeof source === "function") {
    const property = source[info.fieldName]
    if (typeof property === "function") return source[info.fieldName](args, context, info)
    return property
  }
  return undefined
}

/** graphql-js' locatedError */
function locatedError(
  raw: unknown,
  nodes: readonly FieldNode[] | undefined,
  path: ReadonlyArray<string | number> | undefined,
): GraphQLError {
  const original = raw instanceof Error ? raw : new Error("Unexpected error value: " + inspect(raw))
  if (Array.isArray((original as any).path)) return original as GraphQLError
  return new GraphQLError(original.message, {
    nodes: (original as any).nodes ?? nodes,
    source: (original as any).source,
    positions: (original as any).positions,
    path,
    originalError: original,
  })
}

/** an error of the front end as graphql-js' GraphQLError (its nodes from the document's AST) */
export function frontError(e: EngineError, astNodes: () => any[]): GraphQLError {
  const all = e.nodes.length ? astNodes() : []
  return new GraphQLError(e.message, {
    nodes: e.nodes.length ? e.nodes.map((id) => all[id]) : undefined,
  })
}

const exec = (id: number): ExecState => {
  const e = execs.get(id)
  if (!e) throw new Error(`goatly engine: unknown execution ${id}`)
  return e
}

const host: EngineHost = {
  tick() {
    const g = getDataStoreGeneration()
    if (g !== generation) {
      generation = g
      engine?.reset()
    }
    return getTypeTick()
  },
  node(id) {
    const node = getNode(id)
    if (node) trackInlineObjects(node)
    return node
  },
  resolve(id, group, source, path, args) {
    const e = exec(id)
    const g = groupOf(e, group)
    const resolve = (e.strict ? g.def.resolve : g.resolve) ?? defaultFieldResolver
    return resolve(source, argsOf(e, group, g, args), e.context, infoOf(e, g, path))
  },
  get(id, group, source, path, rawArgs) {
    const e = exec(id)
    const g = groupOf(e, group)
    const args = argsOf(e, group, g, rawArgs)
    if (source === null || (typeof source !== "object" && typeof source !== "function"))
      return undefined
    const value = (source as any)[g.def.name]
    if (typeof value === "function")
      return (source as any)[g.def.name](args, e.context, infoOf(e, g, path))
    return value
  },
  serialize(id, type, value) {
    const t = exec(id).ir.types[type] as GraphQLLeafType
    const serialized = t.serialize(value)
    if (serialized == null)
      throw new Error(
        `Expected \`${inspect(t)}.serialize(${inspect(value)})\` to return non-nullish value, returned: ${inspect(serialized)}`,
      )
    return serialized
  },
  resolveType(id, group, type, value, path) {
    const e = exec(id)
    const g = groupOf(e, group)
    const info = infoOf(e, g, path)
    const abstract = e.ir.types[type] as GraphQLAbstractType
    const resolveType = abstract.resolveType ?? defaultTypeResolver
    const name = resolveType(value, e.context, info, abstract)
    return runtimeTypeIndex(e, abstract, name, value, g)
  },
  isTypeOf(id, group, type, value, path) {
    const e = exec(id)
    const g = groupOf(e, group)
    const t = e.ir.types[type] as GraphQLObjectType
    const ok = t.isTypeOf!(value, e.context, infoOf(e, g, path))
    if (ok && typeof (ok as any).then === "function")
      throw new Error(`goatly: an asynchronous isTypeOf of "${t.name}" is not supported`)
    if (!ok)
      throw new GraphQLError(`Expected value of type "${t.name}" but got: ${inspect(value)}.`, {
        nodes: nodesOf(e, g),
      })
    return true
  },
  loadType(type) {
    // (reads of SitePage nodes are reported per query: `reading`)
    const stamp = getTypesTick([type])
    return { stamp, nodes: getDataStore().iterateNodesByType(type) }
  },
  loadNode(id) {
    const node = getDataStore().getNode(id)
    return { stamp: node ? getTypesTick([node.internal.type]) : 0, node }
  },
  loadRawType(type) {
    const ds = getDataStore()
    if (!rawRecords || !ds.iterateRawNodesByType || !ds.getNodeStructures) return undefined
    const stamp = getTypesTick([type])
    return { stamp, records: ds.iterateRawNodesByType(type) }
  },
  loadRawNode(id) {
    const ds = getDataStore()
    if (!rawRecords || !ds.getRawNode || !ds.getNodeStructures) return undefined
    // (reads of SitePage ids are reported per query: `reading`)
    const bytes = ds.getRawNode(id)
    const type = bytes && nodeTypeOf(id)
    return { stamp: type ? getTypesTick([type]) : 0, bytes }
  },
  nodeStructures() {
    return getDataStore().getNodeStructures?.()
  },
  typeStamp(type) {
    return getTypesTick([type])
  },
  reading(what) {
    if (typeof what === "string") getSitePageReadWatcher()?.(`getNode("${what}")`)
    else readingNodesOfTypes(what)
    return getTypeTick()
  },
  dateProgram(format, locale) {
    if (dateFormatLocale(locale as string | undefined) !== "en") return null
    return compileFormatTokens(format)
  },
  regex(pattern, value) {
    return toRegExp(pattern).test(value)
  },
  glob(pattern, value) {
    return globOf(pattern)(value)
  },
  registerGroup(doc, group, parentType, field, nodes) {
    for (const e of execs.values()) {
      if (e.doc.doc.id !== doc) continue
      const parent = e.ir.types[parentType] as GraphQLObjectType
      const def = (field < 0 ? TypeNameMetaFieldDef : e.ir.fields[parentType]![field]!) as any
      e.doc.groups.set(group, {
        parent,
        def,
        ids: nodes,
        nodes: undefined,
        resolve: syncVariantOf(def.resolve),
        shareArgs: !def.resolve || sharesArgs(def.resolve),
      } satisfies Group)
      return
    }
  },
  parseValue(type, value) {
    return (ir!.types[type] as GraphQLScalarType).parseValue(value)
  },
  parseLiteral(type, node, variables) {
    return (ir!.types[type] as GraphQLScalarType).parseLiteral(node as any, variables as any)
  },
  jsValue(index) {
    return ir!.jsValues[index]
  },
  inspect,
  materialize(request) {
    // (the pages of a template ask for the same views at once: they are computed once)
    readingNodesOfTypes(request.types)
    const tick = getTypeTick()
    const key = `${tick}::${viewKey(request)}`
    let views = materializing.get(key)
    if (!views) {
      views = materialize(request, tick).finally(() => materializing.delete(key))
      materializing.set(key, views)
    }
    return views
  },
}

/** views being computed, by tick and what they depend on */
const materializing = new Map<string, Promise<Views>>()

async function materialize(request: ViewRequest, tick: number): Promise<Views> {
  const collected = new QueryDependencies()
  const schema = getSchema()
  // (the tick before: nodes changed while resolvers ran make the views stale, not current)
  const { ids, views } = await computeViews(request, {
    schema,
    context: createGraphQLContext(undefined, collected),
  })
  return {
    tick,
    ids,
    views,
    nodes: [...collected.nodes],
    connections: [...collected.connections],
  }
}

/** graphql-js' defaultTypeResolver: `__typename`, else the first possible type's isTypeOf */
function defaultTypeResolver(
  value: any,
  context: unknown,
  info: GraphQLResolveInfo,
  abstract: GraphQLAbstractType,
): unknown {
  if (value !== null && typeof value === "object" && typeof value.__typename === "string")
    return value.__typename
  for (const t of info.schema.getPossibleTypes(abstract)) {
    if (!t.isTypeOf) continue
    const ok = t.isTypeOf(value, context, info)
    if (ok && typeof (ok as any).then === "function")
      throw new Error(`goatly: an asynchronous isTypeOf of "${t.name}" is not supported`)
    if (ok) return t.name
  }
  return undefined
}

/** graphql-js' ensureValidRuntimeType: the runtime type's index */
function runtimeTypeIndex(
  e: ExecState,
  abstract: GraphQLAbstractType,
  name: unknown,
  value: unknown,
  g: Group,
): number {
  if (name && typeof (name as any).then === "function")
    throw new Error(`goatly: an asynchronous resolveType of "${abstract.name}" is not supported`)
  const nodes = nodesOf(e, g)
  const field = `${g.parent.name}.${g.def.name}`
  if (name == null)
    throw new GraphQLError(
      `Abstract type "${abstract.name}" must resolve to an Object type at runtime for field "${field}". Either the "${abstract.name}" type should provide a "resolveType" function or each possible type should provide an "isTypeOf" function.`,
      { nodes },
    )
  if (isObjectType(name))
    throw new GraphQLError(
      "Support for returning GraphQLObjectType from resolveType was removed in graphql-js@16.0.0 please return type name instead.",
    )
  if (typeof name !== "string")
    throw new GraphQLError(
      `Abstract type "${abstract.name}" must resolve to an Object type at runtime for field "${field}" with value ${inspect(value)}, received "${inspect(name)}".`,
    )
  const runtime = e.schema.getType(name)
  if (runtime == null)
    throw new GraphQLError(
      `Abstract type "${abstract.name}" was resolved to a type "${name}" that does not exist inside the schema.`,
      { nodes },
    )
  if (!isObjectType(runtime))
    throw new GraphQLError(
      `Abstract type "${abstract.name}" was resolved to a non-object type "${name}".`,
      { nodes },
    )
  if (!e.schema.isSubType(abstract, runtime))
    throw new GraphQLError(
      `Runtime Object type "${runtime.name}" is not a possible type for "${abstract.name}".`,
      { nodes },
    )
  return e.ir.index.get(runtime.name)!
}

/** this thread's engine, with the schema's IR (no schema: an engine to parse with) */
function engineFor(schema: GraphQLSchema): { engine: Engine; ir: SchemaIR }
function engineFor(schema: GraphQLSchema | undefined): { engine: Engine; ir: SchemaIR | undefined }
function engineFor(schema: GraphQLSchema | undefined): {
  engine: Engine
  ir: SchemaIR | undefined
} {
  if (!engine) {
    engine = new Engine(host)
    if (process.env.GOATLY_ENGINE_TRACE)
      process.on("exit", () =>
        process.stderr.write(`engine memory: ${JSON.stringify(engineMemory())}\n`),
      )
  }
  if (!schema) return { engine, ir }
  if (irSchema !== schema || !ir) {
    ir = buildSchemaIR(schema)
    engine.setSchema(ir.data)
    irSchema = schema
    docStates = new WeakMap()
  }
  return { engine, ir }
}

export interface ExecuteOptions {
  /** the data as JSON text (`json`) instead of an object */
  json?: boolean
  /** result objects with Object.prototype (else prototype-less, like graphql-js') */
  plainObjects?: boolean
}

export interface ExecuteResult {
  data?: unknown
  json?: string
  errors?: GraphQLError[]
}

/**
 * Parses and validates a document against the schema (graphql-js' parse and validate with
 * goatly's rules; `register`: executable when it has one query operation).
 */
export function prepareDocument(
  schema: GraphQLSchema,
  source: string,
  options: { validate?: boolean; register?: boolean; sitePages?: boolean } = {
    validate: true,
    register: true,
  },
): Prepared {
  return engineFor(schema).engine.prepare(source, options)
}

/** the GraphQLErrors of a document that didn't parse or validate */
export function preparedErrors(prepared: Prepared): GraphQLError[] {
  if (prepared.kind === "syntax")
    return [
      new GraphQLError(prepared.message, {
        source: prepared.source as any,
        positions: [prepared.position],
      }),
    ]
  if (prepared.kind === "invalid")
    return prepared.errors.map((e) => frontError(e, () => prepared.ast.nodes))
  return []
}

/** this thread's engine, for what needs no schema (parsing) */
function anyEngine(): Engine {
  return engineFor(undefined).engine
}

/**
 * graphql-js' parse(source): the document in graphql-js' form, parsed by the engine (throws
 * graphql-js' syntax error)
 */
export function parseDocument(source: string): any {
  const prepared = anyEngine().prepare(source, {})
  if (prepared.kind === "syntax") throw preparedErrors(prepared)[0]
  return (prepared as Extract<Prepared, { kind: "valid" }>).ast().document
}

/** the definitions of a document, or its syntax error (query extraction) */
export function summarizeDocument(source: string) {
  return engineFor(getSchema()).engine.summary(source)
}

/** graphql-js' printSchema of the schema */
export function printSchemaText(schema: GraphQLSchema): string {
  return engineFor(schema).engine.printSchema()
}

/**
 * Executes the (validated) document's operation with the variables (graphql-js' execute with
 * getVariableValues), recording the nodes and types it reads into `dependencies`.
 */
export async function executeDocument(
  schema: GraphQLSchema,
  doc: EngineDoc,
  variables: Record<string, unknown>,
  context: unknown,
  dependencies: QueryDependencies | undefined,
  options: ExecuteOptions = {},
): Promise<ExecuteResult> {
  // (from inside a resolver call: once it returned)
  if (engine?.busy) await Promise.resolve()
  const { engine: eng, ir: schemaIR } = engineFor(schema)
  let state = docStates.get(doc)
  if (!state) {
    state = { doc, groups: new Map() }
    docStates.set(doc, state)
  }
  const docState = state
  const run = async (strict: boolean) => {
    const id = eng.reserveExec()
    const e: ExecState = {
      schema,
      ir: schemaIR,
      doc: docState,
      variables: {},
      context,
      args: new Map(),
      strict,
    }
    execs.set(id, e)
    try {
      return await eng.execute(doc, {
        json: !!options.json,
        plainObjects: !!options.plainObjects,
        exec: id,
        strict,
        variables,
        onVariables: (coerced) => (e.variables = coerced),
      })
    } finally {
      execs.delete(id)
    }
  }
  let result = await run(false)
  if (result.variableErrors)
    return { errors: result.variableErrors.map((e) => frontError(e, () => doc.ast.nodes)) }
  // goatly's own resolvers run in the engine (or as their synchronous variants), graphql-js
  // calls them in JS – and they return promises: with an error the order fields complete in can
  // change which siblings run and which errors are reported. A query with errors runs again
  // with every resolver in JS, for graphql-js' errors.
  if (result.errors.length) result = await run(true)
  if (dependencies) {
    for (const n of result.nodes) dependencies.addNode(n)
    for (const c of result.connections) dependencies.addConnection(c)
  }
  const out: ExecuteResult = {}
  if (result.errors.length) {
    out.errors = result.errors.map(({ error, path, group }) => {
      const g = docState.groups.get(group)
      const nodes = g ? g.ids.map((i) => doc.ast.nodes[i]) : undefined
      if (Array.isArray(error)) {
        // (an argument that isn't valid: a GraphQLError with its own nodes)
        const [message, ids] = error as [string, number[]]
        const all = doc.ast.nodes
        const own = ids.length ? ids.map((i) => all[i]) : undefined
        return locatedError(new GraphQLError(message, { nodes: own }), nodes, path)
      }
      return locatedError(typeof error === "string" ? new Error(error) : error, nodes, path)
    })
  }
  if (options.json) out.json = result.data as string
  else out.data = result.data
  return out
}

/**
 * A node query (`nodeModel.findAll/findOne`, the JS variants of goatly's root resolvers): the ids
 * of the matching nodes in order, the dependencies it read recorded in `dependencies`.
 */
export async function queryNodeIds(
  type: string,
  typeNames: string[],
  query: { filter?: unknown; sort?: unknown },
  firstOnly: boolean,
  dependencies: QueryDependencies | undefined,
): Promise<string[]> {
  if (typeNames.length === 0) return []
  // (a malformed sort throws as it did in JS)
  normalizeSort(query.sort)
  readingNodesOfTypes(typeNames)
  // (a call from a resolver runs once the engine's call into it returned)
  await Promise.resolve()
  const { engine: eng } = engineFor(getSchema())
  const r = await eng.query({
    type,
    types: typeNames,
    filter: query.filter,
    sort: query.sort,
    firstOnly,
  })
  if (dependencies) {
    for (const n of r.nodes) dependencies.addNode(n)
    for (const c of r.connections) dependencies.addConnection(c)
  }
  return r.ids
}

export { getNodeTypeNames }

/** the engine's memory (the memory governor, stats) */
export function engineMemory(): { allocated: number; memory: number; nodes: number } {
  if (!engine) return { allocated: 0, memory: 0, nodes: 0 }
  return { ...engine.memory(), nodes: engine.nodeCount() }
}

/**
 * Drops this thread's engine instance (its memory goes with it: a WebAssembly memory never
 * shrinks, and a dropped one is returned by a full collection): the main thread before the query
 * workers start. The next query creates a new one. Returns the bytes of the memory dropped (0: no
 * engine, or one in use).
 */
export function releaseEngine(): number {
  if (!engine || engine.busy || execs.size) return 0
  const bytes = engine.memory().memory
  engine = undefined
  ir = undefined
  irSchema = undefined
  docStates = new WeakMap()
  return bytes
}

/** drops the nodes and caches the engine holds (they are loaded again when queried) */
export function clearEngineCaches() {
  engine?.reset()
}
