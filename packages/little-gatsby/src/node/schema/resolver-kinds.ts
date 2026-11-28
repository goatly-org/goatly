/**
 * What little-gatsby's own resolvers do, by resolver function: the WASM data side of the query
 * workers (`wasm-data/lower.ts`) lowers a query only when every field it reads is resolved by one
 * of these (or by no resolver: the field's own property). A resolver wrapped by anything else
 * (e.g. `createResolvers`) is not in this map, and the query runs in JS.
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

export const resolverKinds = new WeakMap<Function, ResolverKind>()

export function tagResolver<F extends Function>(resolve: F, kind: ResolverKind): F {
  resolverKinds.set(resolve, kind)
  return resolve
}
