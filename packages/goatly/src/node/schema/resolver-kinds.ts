/**
 * What goatly's own resolvers do, by resolver function: the engine (@goatly/wasm) runs a field
 * itself when its resolver is one of these (`engine/schema-ir.ts`), and calls the resolver in JS
 * otherwise. A resolver wrapped by anything else (e.g. `createResolvers`) is not in this map: the
 * engine calls it.
 */
export type ResolverKind =
  /** `post(id: { eq })`, `post(...)`: the root field of a node type */
  | { k: "findOne"; type: string }
  /** `allPost(filter, sort, skip, limit)` */
  | { k: "findMany"; type: string }
  /** `@link`: `inner` is the field's resolver before the extension (undefined: none) */
  | { k: "link"; by: string; from?: string; fromNode?: boolean; on?: unknown; inner?: unknown }
  /** `@dateformat`: the directive's options, `inner` as for links */
  | { k: "date"; from?: string; fromNode?: boolean; inner?: unknown }
  /** `Node.parent` / `Node.children` */
  | { k: "parent" }
  | { k: "children" }
  /** `childX` / `childrenX` of a parent type */
  | { k: "child"; type: string }
  | { k: "childrenOf"; type: string }
  /** a connection's `distinct` / `max` / `min` / `sum` / `group` */
  | { k: "distinct" | "max" | "min" | "sum" | "group" }

export const resolverKinds = new WeakMap<Function, ResolverKind>()

export function tagResolver<F extends Function>(resolve: F, kind: ResolverKind): F {
  resolverKinds.set(resolve, kind)
  return resolve
}

/** resolveType functions that answer `value.internal.type` (node interfaces and unions) */
export const nodeTypeResolvers = new WeakSet<Function>()

export function nodeTypeResolver<F extends Function>(resolve: F): F {
  nodeTypeResolvers.add(resolve)
  return resolve
}
