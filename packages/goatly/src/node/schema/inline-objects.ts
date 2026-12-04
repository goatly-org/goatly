import type { GraphQLNamedType, GraphQLSchema } from "../gql"
import { getNamedType, isAbstractType, isInterfaceType, isObjectType } from "../gql"
import type { Node } from "../types"

/**
 * Inline objects of nodes (e.g. `frontmatter`) → id of the node they belong to, so resolvers
 * such as `@fileByRelativePath` can find the root node of a nested object
 * (`nodeModel.findRootNodeAncestor`). Filled by walking a node (see trackInlineObjects); read with
 * `inlineObjectRoot`.
 */
const inlineObjectRoots = new WeakMap<object, string>()
/** the nodes whose objects are in `inlineObjectRoots` */
const walked = new WeakSet<object>()

/**
 * Built-in resolvers that look up the root node of their source (`findRootNodeAncestor(source)`)
 * and of nothing else: `@fileByRelativePath`, and `@link`, `@dateformat` and `@proxy` with
 * `fromNode`.
 */
const sourceRootResolvers = new WeakSet<Function>()

export function sourceRoot<F extends Function>(resolve: F): F {
  sourceRootResolvers.add(resolve)
  return resolve
}

/** whether a field resolver is one of goatly's own that looks up the root node of its source */
export function looksUpSourceRoot(resolve: unknown): boolean {
  return typeof resolve === "function" && sourceRootResolvers.has(resolve)
}

/**
 * Resolvers known not to look up the root node of an object (no `findRootNodeAncestor`), e.g.
 * `@link` by id or `@dateformat` without `from`/`fromNode`
 */
const rootFreeResolvers = new WeakSet<Function>()

/**
 * Built-in resolvers that read nothing of their source but its own field (`source[fieldName]`):
 * `@link` and `@dateformat` without `from` and without a resolver of their own field. The query
 * engine may pass them a node without its other (large) fields.
 */
const ownFieldResolvers = new WeakSet<Function>()

export function ownField<F extends Function>(resolve: F): F {
  ownFieldResolvers.add(resolve)
  return resolve
}

/** whether a field resolver (or no resolver: the default one) reads only its own field */
export function readsOwnFieldOnly(resolve: unknown): boolean {
  return resolve == null || (typeof resolve === "function" && ownFieldResolvers.has(resolve))
}

/** marks a built-in resolver as one that never calls `findRootNodeAncestor` */
export function rootFree<F extends Function>(resolve: F): F {
  rootFreeResolvers.add(resolve)
  return resolve
}

/** whether a field resolver (or no resolver: the default one) never looks up root nodes */
export function isRootFree(resolve: unknown): boolean {
  return resolve == null || (typeof resolve === "function" && rootFreeResolvers.has(resolve))
}

/**
 * Resolvers that never change their arguments object and pass it only to resolvers that don't
 * (goatly's own, e.g. `@dateformat` and `@link`): the query executor gives all their calls
 * in a query the same object instead of computing the arguments for every node of a list.
 */
const argsSharingResolvers = new WeakSet<Function>()

export function sharedArgs<F extends Function>(resolve: F): F {
  argsSharingResolvers.add(resolve)
  return resolve
}

/** whether a field resolver's calls can share one arguments object (see `sharedArgs`) */
export function sharesArgs(resolve: unknown): boolean {
  return typeof resolve === "function" && argsSharingResolvers.has(resolve)
}

/** marks a wrapping resolver when the resolver it calls (none: the default one) shares them */
export function sharedArgsIf<F extends Function>(resolve: F, inner: unknown): F {
  return inner == null || sharesArgs(inner) ? sharedArgs(resolve) : resolve
}

/**
 * Synchronous variants of goatly's own resolvers (`@link`, `@dateformat`, `x(id: { eq })`).
 * The resolvers in the schema return a promise, as Gatsby's do (plugins chain on them, graphql-js
 * orders sibling fields' errors by it). The variant returns its value when everything it reads
 * is synchronous: the query executor and the query engine, which handle both, call it instead.
 */
const syncVariants = new WeakMap<Function, Function>()

export function withSyncVariant<F extends Function>(resolve: F, sync: Function): F {
  syncVariants.set(resolve, sync)
  return resolve
}

/** the synchronous variant of a resolver, or the resolver itself */
export function syncVariantOf<F extends Function | undefined>(resolve: F): F {
  return ((resolve && syncVariants.get(resolve)) ?? resolve) as F
}

/** an object type of nodes */
export function isNodeObjectType(type: unknown): boolean {
  return isObjectType(type) && type.getInterfaces().some((i) => i.name === "Node")
}

/**
 * Who may look up root nodes on `schema`:
 * - `types`: the node types with an object (of an inline type) one of goatly's own resolvers looks
 *   up the root of – it asks about its source, an object of the type its field is on;
 * - `custom`: a resolver (or `resolveType` / `isTypeOf`) of a plugin or the site: it gets the
 *   `nodeModel`, and may ask about any object it has.
 */
function rootLookupsOf(schema: GraphQLSchema): { types: string[]; custom: boolean } {
  let custom = false
  /** the inline types with a field whose resolver looks up the root of its source */
  const lookedUp = new Set<string>()
  const types = Object.values(schema.getTypeMap()).filter((type) => !type.name.startsWith("__"))
  for (const type of types) {
    // (resolveType and isTypeOf get the context, with its nodeModel, too)
    if (isAbstractType(type) && !isRootFree(type.resolveType)) custom = true
    if (!isObjectType(type) && !isInterfaceType(type)) continue
    if (isObjectType(type) && !isRootFree(type.isTypeOf)) custom = true
    for (const field of Object.values(type.getFields())) {
      if (isRootFree(field.resolve)) continue
      if (!looksUpSourceRoot(field.resolve)) custom = true
      // (a node is its own root: nothing to look up)
      else if (isObjectType(type)) {
        if (!isNodeObjectType(type)) lookedUp.add(type.name)
      } else
        for (const possible of schema.getPossibleTypes(type))
          if (!isNodeObjectType(possible)) lookedUp.add(possible.name)
    }
  }
  if (!lookedUp.size) return { types: [], custom }
  /** whether objects of `type` hold an object of one of those types (not: the nodes they link to) */
  const holds = (type: GraphQLNamedType, seen: Set<string>): boolean => {
    if (seen.has(type.name)) return false
    seen.add(type.name)
    if (isAbstractType(type))
      return schema
        .getPossibleTypes(type)
        .some((possible) => !isNodeObjectType(possible) && inside(possible, seen))
    if (!isObjectType(type)) return false
    for (const field of Object.values(type.getFields())) {
      const named = getNamedType(field.type)
      if (!isNodeObjectType(named) && inside(named, seen)) return true
    }
    return false
  }
  const inside = (type: GraphQLNamedType, seen: Set<string>) =>
    lookedUp.has(type.name) || holds(type, seen)
  return {
    types: types
      .filter((type) => isNodeObjectType(type) && holds(type, new Set()))
      .map((t) => t.name),
    custom,
  }
}

/**
 * How the nodes handed out to resolvers are tracked – walked, to put their objects into
 * `inlineObjectRoots`. Walking every node a query reads was the largest single cost of the queries
 * of a site whose resolvers resolve references with `nodeModel.getNodeById` (as sites sourced with
 * gatsby-graphql-source-toolkit do): a fifth of their time and 40% of what they allocated – the
 * map gets an entry per object of every node read, which the collector then has to clear again –
 * and such a site never looks up a root. So a node is walked only when a lookup can concern it:
 *
 * - ALL: every node, when it is handed out. Until a schema is built, and from the first lookup on
 *   that the walked nodes did not answer (see LAZY).
 * - NONE: no resolver looks up root nodes (goatly's own without `fromNode` and
 *   `@fileByRelativePath`, see `rootFree`).
 * - TYPES: only goatly's own resolvers do. They ask about their source: an object of a node whose
 *   type has such a field in one of its inline types (`eagerTypes`, e.g. `MarkdownRemark` for
 *   `frontmatter.image: File @fileByRelativePath`). Nodes of these types are walked – by the
 *   query executor only those with a field that looks up in the query's selection (see
 *   `HandedOut.completion`).
 * - LAZY: the schema has resolvers of plugins. They may look up the root of any object they have
 *   (few ever do), and they may keep objects from one query to another. Nodes of `eagerTypes` are
 *   walked when they are handed out, as before. Other nodes are remembered by the node model of
 *   the query they are handed out in (`HandedOut`), as long as that query runs; the first lookup
 *   the map does not answer walks them, and switches to ALL. So what a lookup finds is what it
 *   found when every node was walked – except for an object of a node (not of `eagerTypes`) that
 *   was handed out before the first such lookup in an earlier query, and kept by a plugin without
 *   the node: a memoized node that a resolver returns is known again (the executor hands it out),
 *   and so is a node the plugin tells the node model about (`trackInlineObjectsInRootNode`).
 */
const ALL = 0
const NONE = 1
const TYPES = 2
const LAZY = 3
let mode: typeof ALL | typeof NONE | typeof TYPES | typeof LAZY = ALL

/** no schema yet, or one is being built */
let building = true
/** a lookup found nothing in the map (LAZY): every node is walked from then on */
let lookedUp = false
/** the node types whose nodes are walked when they are handed out (TYPES, LAZY) */
let eagerTypes = new Set<string>()
/** a schema of this process had resolvers of plugins */
let custom = false

function updateMode() {
  mode = building || lookedUp ? ALL : custom ? LAZY : eagerTypes.size ? TYPES : NONE
}

/**
 * Called when a schema is built (in the main process, the query workers and develop): with
 * `undefined` while it is built. What a schema of this process needed stays needed: a develop
 * session's queries may still run on that schema while the next one is built.
 */
export function updateInlineRootsNeeded(schema: GraphQLSchema | undefined) {
  building = !schema
  if (schema) {
    const lookups = rootLookupsOf(schema)
    for (const type of lookups.types) eagerTypes.add(type)
    custom ||= lookups.custom
  }
  updateMode()
}

/** (tests: like a new process) */
export function resetInlineRootsNeeded() {
  building = true
  lookedUp = false
  eagerTypes = new Set()
  custom = false
  updateMode()
}

/** whether the query executor hands out the nodes of its results (see HandedOut.completion) */
export function tracksResults(): boolean {
  return mode === TYPES || mode === LAZY || (mode === ALL && custom)
}

/** the nodes a node model remembers at most: beyond that the oldest are walked instead */
const HANDED_OUT_MAX = 256
/** up to this many they are an array (most queries hand out a few nodes) */
const HANDED_OUT_FEW = 16

/**
 * The nodes handed out through a node model – to a query's resolvers – that were not walked (LAZY).
 * They are kept as long as the node model: a resolver may hold an object of a node, and not the
 * node, while its query runs. A model derived for a step of a query (`withDependencies`: a node a
 * filter is resolved for) has its own, and looks into its parent's as well.
 */
export class HandedOut {
  /**
   * The query executor (execute.ts) hands out the nodes of the query's result itself, when it
   * completes them: the ones with a resolver in the query's selection that may look up a root –
   * a list of 100,000 nodes of which the query reads the ids is neither walked nor remembered.
   * Resolvers that return nodes to it (`allX`, `x`, `@link`) need not hand them out then; without
   * it (graphql-js executes the query) they do. Where the query engine calls such a resolver
   * itself, for a field of a path (a filter, a sort, `distinct`, `group`: `materialize`), it hands
   * out the nodes whose fields it goes on to resolve.
   */
  completion = false
  private few: Node[] | undefined
  private many: Set<Node> | undefined

  constructor(private readonly parent?: HandedOut) {}

  add(node: Node) {
    if (walked.has(node)) return
    const many = this.many
    if (many) {
      many.add(node)
      if (many.size <= HANDED_OUT_MAX) return
      // (walked, they need not be kept)
      let count = HANDED_OUT_MAX / 2
      for (const oldest of many) {
        walkNode(oldest)
        many.delete(oldest)
        if (--count === 0) break
      }
      return
    }
    const few = (this.few ??= [])
    if (few.includes(node)) return
    if (few.length < HANDED_OUT_FEW) few.push(node)
    else {
      this.many = new Set(few).add(node)
      this.few = undefined
    }
  }

  /** walks the nodes handed out (they need not be kept then) */
  walk() {
    const nodes = this.few ?? this.many
    if (nodes) {
      for (const node of nodes) walkNode(node)
      this.few = this.many = undefined
    }
    this.parent?.walk()
  }
}

/** the nodes handed out through the node model of a query's context, if it is goatly's */
export function handedOutOf(context: unknown): HandedOut | undefined {
  const handedOut = (context as any)?.nodeModel?.handedOut
  return handedOut instanceof HandedOut ? handedOut : undefined
}

/**
 * Hands `node` out to the resolvers of a query through the node model of its context: goatly's
 * (NodeModel.handOut), or another one that tracks nodes
 */
export function handOutNode(nodeModel: unknown, node: Node, result?: () => boolean): boolean {
  const model = nodeModel as Record<string, unknown> | null | undefined
  if (typeof model?.handOut === "function") model.handOut(node, result)
  else if (typeof model?.trackInlineObjectsInRootNode === "function")
    model.trackInlineObjectsInRootNode(node)
  else return false
  return true
}

/** the nodes walked (for tests) */
export const inlineObjectStats = { walked: 0 }

/** puts the objects of `node` into `inlineObjectRoots` */
function walkNode(node: Node) {
  if (walked.has(node)) return
  walked.add(node)
  inlineObjectStats.walked++
  const id = node.id
  const walk = (value: any) => {
    if (value === null || typeof value !== "object") return
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) walk(value[i])
      return
    }
    if (inlineObjectRoots.has(value)) return
    inlineObjectRoots.set(value, id)
    for (const key in value) if (key !== "internal") walk(value[key])
  }
  for (const key in node) {
    if (key === "internal" || key === "children" || key === "parent" || key === "id") continue
    walk((node as any)[key])
  }
}

/**
 * A node is handed out to a resolver (a query's result, `nodeModel.getNodeById`, ...).
 *
 * `handedOut`: the nodes of the node model it is handed out through (none: the node is walked
 * where it would be remembered). `result`: whether a built-in resolver returns the node to the
 * query executor, as its field's value – asked only where that matters.
 */
export function trackInlineObjects(node: Node, handedOut?: HandedOut, result?: () => boolean) {
  if (mode === NONE || !node || typeof node !== "object") return
  if (mode === ALL) return walkNode(node)
  // (a function: a plugin that passes a node model's method to `map` passes more arguments)
  const returned = () => typeof result === "function" && !!handedOut?.completion && result()
  if (eagerTypes.has(node.internal?.type)) {
    if (mode === TYPES && returned()) return
    return walkNode(node)
  }
  if (mode === TYPES) return
  if (!handedOut) return walkNode(node)
  if (!returned()) handedOut.add(node)
}

/**
 * The id of the node `object` belongs to, when it is an inline object of a node handed out –
 * `handedOut`: through the node model that is asked.
 */
export function inlineObjectRoot(object: object, handedOut?: HandedOut): string | undefined {
  let id = inlineObjectRoots.get(object)
  if (id !== undefined || mode === NONE || mode === TYPES) return id
  // (also after the switch: a query that began before it may have nodes that were not walked)
  if (handedOut) {
    handedOut.walk()
    id = inlineObjectRoots.get(object)
  }
  if (mode === LAZY) {
    lookedUp = true
    updateMode()
  }
  return id
}
