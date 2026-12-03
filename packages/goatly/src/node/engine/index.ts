/**
 * goatly's GraphQL engine: every query (page, static and API queries, `nodeModel` queries) runs
 * in the Rust engine of @goatly/wasm, one instance per thread. This module is its host: it
 * describes the schema and documents to it, answers its calls into JS (JS resolvers, values only
 * JS holds, custom scalars, regex and glob filters, nodes from the datastore) and turns its
 * results into graphql-js results.
 *
 * graphql-js still parses and validates documents and coerces variables and arguments (the schema
 * lives in JS); everything else of execution happens in the engine.
 */
import picomatch from "picomatch"
import {
  GraphQLError,
  TypeNameMetaFieldDef,
  defaultFieldResolver,
  getArgumentValues,
  isObjectType,
  locatedError,
  type DocumentNode,
  type FieldNode,
  type GraphQLField,
  type GraphQLLeafType,
  type GraphQLObjectType,
  type GraphQLAbstractType,
  type GraphQLResolveInfo,
  type GraphQLSchema,
  type OperationDefinitionNode,
} from "../gql"
import { Engine, type EngineHost, type Path, type ViewRequest, type Views } from "@goatly/wasm"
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
import { compileDocument, shouldInclude, usesVariables, type CompiledDoc } from "./document"
import { computeViews, getNodeTypeNames, normalizeSort, viewKey } from "./materialize"
import { buildSchemaIR, type SchemaIR } from "./schema-ir"
import { inspect } from "./inspect"
import { compileFormatTokens, dateFormatLocale } from "../schema/date"
import { engineLoadAheadBytes } from "../utils/memory"

interface Group {
  parent: GraphQLObjectType
  def: GraphQLField<unknown, unknown>
  nodes: FieldNode[]
  resolve: ((...args: any[]) => unknown) | undefined
  /** the resolver never changes its arguments: one object for all its calls in an execution */
  shareArgs: boolean
}

interface ExecState {
  schema: GraphQLSchema
  ir: SchemaIR
  compiled: CompiledDoc
  variables: Record<string, unknown>
  context: unknown
  args: Map<number, Record<string, unknown>>
  /** resolvers as graphql-js calls them: no synchronous variants */
  strict: boolean
}

let engine: Engine | undefined
let ir: SchemaIR | undefined
let irSchema: GraphQLSchema | undefined
let generation = getDataStoreGeneration()
const execs = new Map<number, ExecState>()
let compiledDocs = new WeakMap<DocumentNode, CompiledDoc>()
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
  const g = e.compiled.groups.get(id) as Group | undefined
  if (!g) throw new Error(`goatly engine: unknown field group ${id}`)
  return g
}

function argsOf(e: ExecState, id: number, g: Group): Record<string, unknown> {
  if (!g.def.args.length) return g.shareArgs ? EMPTY_ARGS : {}
  if (!g.shareArgs) return getArgumentValues(g.def as any, g.nodes[0]!, e.variables)
  let args = e.args.get(id)
  if (!args) {
    args = getArgumentValues(g.def as any, g.nodes[0]!, e.variables)
    e.args.set(id, args)
  }
  return args
}

function infoOf(e: ExecState, g: Group, path: Path): GraphQLResolveInfo {
  return {
    fieldName: g.def.name,
    fieldNodes: g.nodes,
    returnType: g.def.type,
    parentType: g.parent,
    path,
    schema: e.schema,
    fragments: e.compiled.fragments,
    rootValue: undefined,
    operation: e.compiled.operation,
    variableValues: e.variables,
  }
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
  resolve(id, group, source, path) {
    const e = exec(id)
    const g = groupOf(e, group)
    const resolve = (e.strict ? g.def.resolve : g.resolve) ?? defaultFieldResolver
    return resolve(source, argsOf(e, group, g), e.context, infoOf(e, g, path))
  },
  get(id, group, source, path) {
    const e = exec(id)
    const g = groupOf(e, group)
    // (graphql-js coerces the arguments before its default resolver: they may fail)
    const args = g.def.args.length ? argsOf(e, group, g) : EMPTY_ARGS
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
        nodes: g.nodes,
      })
    return true
  },
  loadType(type) {
    // (reads of SitePage nodes are reported per query: `reading`)
    const stamp = getTypesTick([type])
    const ds = getDataStore()
    return { stamp, nodes: reporting(ds.iterateNodesByType(type), () => ds.countNodes(type)) }
  },
  loadNode(id) {
    const node = getDataStore().getNode(id)
    return { stamp: node ? getTypesTick([node.internal.type]) : 0, node }
  },
  loadRawType(type) {
    const ds = getDataStore()
    if (!rawRecords || !ds.iterateRawNodesByType || !ds.getNodeStructures) return undefined
    const stamp = getTypesTick([type])
    return { stamp, records: reporting(ds.iterateRawNodesByType(type), () => ds.countNodes(type)) }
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
      if (e.compiled.doc.id !== doc) continue
      const parent = e.ir.types[parentType] as GraphQLObjectType
      const def = (field < 0 ? TypeNameMetaFieldDef : e.ir.fields[parentType]![field]!) as any
      e.compiled.groups.set(group, {
        parent,
        def,
        nodes: nodes.map((i) => e.compiled.fieldNodes[i]!),
        resolve: syncVariantOf(def.resolve),
        shareArgs: !def.resolve || sharesArgs(def.resolve),
      } satisfies Group)
      return
    }
  },
  args(id, group) {
    const e = exec(id)
    const g = groupOf(e, group)
    // (the engine reads them, never changes them: without variables they are the same each time)
    return { args: argsOf(e, group, g), fixed: !g.nodes[0]!.arguments?.some(usesVariables) }
  },
  cond(id, index) {
    const e = exec(id)
    return shouldInclude(e.compiled.conds[index]!, e.variables)
  },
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
  const nodes = g.nodes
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

/** this thread's engine, with the schema's IR */
function engineFor(schema: GraphQLSchema): { engine: Engine; ir: SchemaIR } {
  if (!engine) {
    engine = new Engine(host)
    if (process.env.GOATLY_ENGINE_TRACE)
      process.on("exit", () =>
        process.stderr.write(`engine memory: ${JSON.stringify(engineMemory())}\n`),
      )
  }
  if (irSchema !== schema || !ir) {
    ir = buildSchemaIR(schema)
    engine.setSchema(ir.data)
    irSchema = schema
    compiledDocs = new WeakMap()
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
 * Executes the operation of a validated document with coerced variables (graphql-js' execute),
 * recording the nodes and types it reads into `dependencies`.
 */
export async function executeDocument(
  schema: GraphQLSchema,
  document: DocumentNode,
  operation: OperationDefinitionNode,
  variables: Record<string, unknown>,
  context: unknown,
  dependencies: QueryDependencies | undefined,
  options: ExecuteOptions = {},
): Promise<ExecuteResult> {
  // (from inside a resolver call: once it returned)
  if (engine?.busy) await Promise.resolve()
  const { engine: eng, ir: schemaIR } = engineFor(schema)
  let compiled = compiledDocs.get(document)
  if (!compiled) {
    compiled = compileDocument(schemaIR, document, operation)
    compiledDocs.set(document, compiled)
  }
  const run = async (strict: boolean) => {
    const id = eng.reserveExec()
    execs.set(id, {
      schema,
      ir: schemaIR,
      compiled: compiled!,
      variables,
      context,
      args: new Map(),
      strict,
    })
    try {
      return await eng.execute(compiled!.doc, {
        json: !!options.json,
        plainObjects: !!options.plainObjects,
        exec: id,
        strict,
      })
    } finally {
      execs.delete(id)
    }
  }
  let result = await run(false)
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
    const c = compiled
    out.errors = result.errors.map(({ error, path, group }) => {
      const nodes = (c.groups.get(group) as Group | undefined)?.nodes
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

/** the engine's memory (stats; not while a query runs: see engineMemorySize) */
export function engineMemory(): { allocated: number; memory: number; nodes: number } {
  if (!engine) return { allocated: 0, memory: 0, nodes: 0 }
  return { ...engine.memory(), nodes: engine.nodeCount() }
}

/** the size (bytes) of the engine's memory, also while it loads nodes (the memory governor) */
export function engineMemorySize(): number {
  return engine?.memorySize ?? 0
}

/** the JS values the engine holds (see Engine.handleCount): its part of this thread's heap */
export function engineHandles(): number {
  return engine?.handleCount ?? 0
}

/** nodes between two reports while the engine loads a type (the chunk it reads them in) */
const LOAD_REPORT_EVERY = 2000
let loadListener: ((aheadBytes: number) => void) | undefined
/**
 * `listener` is called every 2000 nodes while the engine loads a type – one call into the engine,
 * which may take seconds and hundreds of MB: a query worker publishes its memory meanwhile
 * (engineMemorySize; the engine itself must not be called). `aheadBytes` is what the engine will
 * still take for this type, by what the nodes loaded so far took and how many the type has – a
 * lower bound, see engineLoadAheadBytes (0 once it is loaded).
 */
export function onEngineLoad(listener: ((aheadBytes: number) => void) | undefined) {
  loadListener = listener
}
function reporting<T>(items: Iterable<T>, count: () => number): Iterable<T> {
  const listener = loadListener
  if (!listener) return items
  return (function* () {
    const before = engineMemorySize()
    let total: number | undefined
    let n = 0
    let reported = false
    try {
      for (const item of items) {
        yield item
        if (++n % LOAD_REPORT_EVERY) continue
        total ??= count()
        listener(engineLoadAheadBytes({ before, now: engineMemorySize(), read: n, total }))
        reported = true
      }
    } finally {
      if (reported) listener(0)
    }
  })()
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
  compiledDocs = new WeakMap()
  return bytes
}

/** drops the nodes and caches the engine holds (they are loaded again when queried) */
export function clearEngineCaches() {
  engine?.reset()
}
