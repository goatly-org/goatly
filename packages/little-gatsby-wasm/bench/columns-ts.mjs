// The TS side of the lg-columns parity check and microbenchmark: the real query engine of
// packages/little-gatsby/dist (runQueryIds, normalizeSort, the connection resolvers' distinct) on a
// real LogFileDataStore with the API benchmark's schema (examples/benchmark-api/gatsby-node.mjs).
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { lg } from "./lib.mjs"

const redux = await import(lg("node/redux/index.js"))
const datastore = await import(lg("node/datastore/index.js"))
const { LogFileDataStore } = await import(lg("node/datastore/logfile/index.js"))
const actions = await import(lg("node/actions/index.js"))
const schemaMod = await import(lg("node/schema/index.js"))
export const engine = await import(lg("node/schema/query-engine.js"))
export const resolvers = await import(lg("node/schema/resolvers.js"))
const { reporter } = await import(lg("node/reporter.js"))
const gql = await import(lg("node/gql.js"))
const { LocalNodeModel } = await import(lg("node/schema/node-model.js"))

// (resolver context like the query runner's createResolverContext: link/custom resolvers that a
// resolver-backed filter/sort/distinct materializes need context.nodeModel)
const contexts = new WeakMap()
function contextOf(schema) {
  let c = contexts.get(schema)
  if (!c) contexts.set(schema, (c = { nodeModel: new LocalNodeModel({ schema: () => schema }) }))
  return c
}

/** the type definitions of examples/benchmark-api/gatsby-node.mjs (createSchemaCustomization) */
export const API_TYPES = `
  type Post implements Node @dontInfer {
    postId: Int!
    slug: String!
    title: String!
    date: Date! @dateformat
    updatedAt: Date! @dateformat
    description: String!
    tags: [String!]!
    excerpt: String!
    readingTime: Int!
    body: String!
    author: Author @link
    categories: [Category!] @link
    related: [Post!] @link
    images: [PostImage!]
    seo: PostSeo
  }
  type PostImage { url: String! alt: String! width: Int! height: Int! }
  type PostSeo { title: String! description: String! canonical: String! noindex: Boolean! }
  type Author implements Node @dontInfer {
    authorId: Int!
    slug: String!
    name: String!
    bio: String!
    avatar: PostImage!
    updatedAt: Date! @dateformat
  }
  type Category implements Node @dontInfer {
    categoryId: Int!
    slug: String!
    name: String!
    description: String!
    updatedAt: Date! @dateformat
  }
`

/**
 * A fresh redux state with a LogFileDataStore at `dir` holding `nodes` (written with setNode +
 * flush, like sourcing does), and the schema built from `types` (or inferred when omitted).
 */
export async function tsSite(nodes, { dir, types = API_TYPES, onNode } = {}) {
  dir ??= fs.mkdtempSync(path.join(os.tmpdir(), "lg-columns-ts-"))
  reporter.silent = true
  redux.resetStore()
  const ds = new LogFileDataStore({ dir })
  await ds.load?.()
  datastore.setDataStore(ds)
  actions.resetActionCaches?.()
  actions.clearBoundActionCache?.()
  engine.clearQueryEngineCaches()
  redux.store.dispatch({
    type: "SET_SITE_FLATTENED_PLUGINS",
    payload: [
      {
        id: "p0",
        name: "bench",
        version: "1.0.0",
        resolve: "/",
        pluginOptions: { plugins: [] },
        nodeAPIs: [],
        browserAPIs: [],
        ssrAPIs: [],
        pluginFilepath: "/",
      },
    ],
  })
  if (types)
    actions.getActionsForApi("createSchemaCustomization", { name: "bench" }).createTypes(types)
  for await (const node of nodes) {
    ds.setNode(node)
    onNode?.(node)
  }
  await ds.flush?.()
  await ds.ready?.()
  const schema = await schemaMod.buildSchema()
  return { ds, schema, dir }
}

/** runQueryIds (query-engine.ts) + the slicing of paginateIds (resolvers.ts:78-149) */
export async function tsQuery(schema, type, filter, sort, skip = 0, limit) {
  const ids = await engine.runQueryIds(
    { type, query: { filter, sort } },
    { schema, context: contextOf(schema) },
  )
  const page =
    skip || limit != null ? ids.slice(skip, limit != null ? skip + limit : undefined) : ids
  return { totalCount: ids.length, ids: page }
}

/**
 * `allX(filter, sort, skip, limit) { distinct(field) }` like findManyPaginatedResolver (lazy
 * store) + createConnectionResolvers(type).distinct (resolvers.ts): runQueryIds, paginateIds with
 * the fields the query reads (slim node copies), distinct over its edges.
 */
export async function tsDistinct(schema, type, filter, sort, field, skip = 0, limit) {
  const ids = await engine.runQueryIds(
    { type, query: { filter, sort } },
    { schema, context: contextOf(schema) },
  )
  const head = engine.fieldSelectorToPath(field).split(".")[0]
  const source = resolvers.paginateIds(ids, { skip, limit }, {}, new Set([head]))
  return resolvers
    .createConnectionResolvers(type)
    .distinct(source, { field }, contextOf(schema), { schema })
}

/** the same for min/max/sum */
export async function tsAggregate(schema, type, filter, sort, field, kind, skip = 0, limit) {
  const ids = await engine.runQueryIds(
    { type, query: { filter, sort } },
    { schema, context: contextOf(schema) },
  )
  const head = engine.fieldSelectorToPath(field).split(".")[0]
  const source = resolvers.paginateIds(ids, { skip, limit }, {}, new Set([head]))
  return resolvers
    .createConnectionResolvers(type)
    [kind](source, { field }, contextOf(schema), { schema })
}

/**
 * compileFilter's leaf decision (query-engine.ts:291-294) for the shim: whether the schema field
 * at `path` (from the root type) is a leaf; undefined when it's not in the schema.
 */
export function schemaIsLeaf(schema, typeName) {
  return (path) => {
    let type = schema.getType(typeName)
    for (let i = 0; i < path.length; i++) {
      const fields =
        type && (gql.isObjectType(type) || gql.isInterfaceType(type)) ? type.getFields() : undefined
      const def = fields?.[path[i]]
      if (!def) return undefined
      const named = gql.getNamedType(def.type)
      if (i === path.length - 1) return gql.isLeafType(named)
      type = named
    }
    return undefined
  }
}

/**
 * Whether the schema field path (from the root type) is raw: no field on it has a custom
 * resolver (query-engine.ts hasCustomResolver, as treeNeedsResolve:360 decides; @link, @proxy,
 * createResolvers), and no abstract type is crossed. Fields outside the schema are raw (like
 * treeNeedsResolve's `if (!def) continue`).
 */
export function schemaIsRaw(schema, typeName) {
  return (path) => {
    let type = schema.getType(typeName)
    for (let i = 0; i < path.length; i++) {
      if (type && gql.isAbstractType(type)) return false
      const fields =
        type && (gql.isObjectType(type) || gql.isInterfaceType(type)) ? type.getFields() : undefined
      if (!fields) return true
      const def = fields[path[i]]
      if (!def) return true
      if (engine.hasCustomResolver(def)) return false
      type = gql.getNamedType(def.type)
    }
    return true
  }
}

/** { isLeaf, isRaw } of a node type for WasmColumns.planFor/distinct/aggregate */
export const schemaPaths = (schema, typeName) => ({
  isLeaf: schemaIsLeaf(schema, typeName),
  isRaw: schemaIsRaw(schema, typeName),
})
