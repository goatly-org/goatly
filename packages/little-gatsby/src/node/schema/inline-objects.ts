import type { GraphQLSchema } from "../gql"
import { isAbstractType, isInterfaceType, isObjectType } from "../gql"
import type { Node } from "../types"

/**
 * Inline objects of nodes (e.g. `frontmatter`) → id of the node they belong to, so resolvers
 * such as `@fileByRelativePath` can find the root node of a nested object
 * (`nodeModel.findRootNodeAncestor`).
 */
export const inlineObjectRoots = new WeakMap<object, string>()
const trackedNodes = new WeakSet<object>()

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
 * (little-gatsby's own, e.g. `@dateformat` and `@link`): the query executor gives all their calls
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
 * Synchronous variants of little-gatsby's own resolvers (`@link`, `@dateformat`, `x(id: { eq })`).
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

/**
 * Whether inline objects are tracked: until a schema is built, and with any resolver that may
 * look up root nodes (a custom resolver, `@fileByRelativePath`, `fromNode`, ...). Without them
 * nothing reads `inlineObjectRoots`, and tracking would walk every node read (e.g. every post of
 * a list query).
 */
let rootsNeeded = true
/**
 * Whether a schema of this process needed them: tracking stays on (a develop session's queries
 * may still run on that schema while the next one is built)
 */
let neededBefore = false

/**
 * Called when a schema is built (in the main process, the query workers and develop): with
 * `undefined` while it is built.
 */
export function updateInlineRootsNeeded(schema: GraphQLSchema | undefined) {
  if (!schema) {
    rootsNeeded = true
    return
  }
  rootsNeeded = neededBefore || schemaMayFindRootNodes(schema)
  neededBefore = rootsNeeded
}

/** (tests: like a new process) */
export function resetInlineRootsNeeded() {
  rootsNeeded = true
  neededBefore = false
}

function schemaMayFindRootNodes(schema: GraphQLSchema): boolean {
  for (const type of Object.values(schema.getTypeMap())) {
    if (type.name.startsWith("__")) continue
    // (resolveType and isTypeOf get the context, with its nodeModel, too)
    if (isAbstractType(type) && !isRootFree(type.resolveType)) return true
    if (!isObjectType(type) && !isInterfaceType(type)) continue
    if (isObjectType(type) && !isRootFree(type.isTypeOf)) return true
    for (const field of Object.values(type.getFields())) if (!isRootFree(field.resolve)) return true
  }
  return false
}

export function trackInlineObjects(node: Node) {
  if (!rootsNeeded || !node || typeof node !== "object" || trackedNodes.has(node)) return
  trackedNodes.add(node)
  const walk = (value: any) => {
    if (value === null || typeof value !== "object") return
    if (Array.isArray(value)) {
      for (const v of value) walk(v)
      return
    }
    if (inlineObjectRoots.has(value)) return
    inlineObjectRoots.set(value, node.id)
    for (const [k, v] of Object.entries(value)) if (k !== "internal") walk(v)
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === "internal" || k === "children" || k === "parent" || k === "id") continue
    walk(v)
  }
}
