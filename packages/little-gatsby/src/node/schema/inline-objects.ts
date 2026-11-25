import type { GraphQLSchema } from "../gql"
import { isInterfaceType, isObjectType } from "../gql"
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
 * Whether inline objects are tracked: until a schema is built, and with any resolver that may
 * look up root nodes (a custom resolver, `@fileByRelativePath`, `fromNode`, ...). Without them
 * nothing reads `inlineObjectRoots`, and tracking would walk every node read (e.g. every post of
 * a list query).
 */
let rootsNeeded = true

/** called when a schema is built (in the main process, the query workers and develop) */
export function updateInlineRootsNeeded(schema: GraphQLSchema | undefined) {
  rootsNeeded = !schema || schemaMayFindRootNodes(schema)
}

function schemaMayFindRootNodes(schema: GraphQLSchema): boolean {
  for (const type of Object.values(schema.getTypeMap())) {
    if (type.name.startsWith("__") || (!isObjectType(type) && !isInterfaceType(type))) continue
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
