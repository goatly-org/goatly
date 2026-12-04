import type { GraphQLResolveInfo } from "graphql"
import type { Node } from "../types"
import {
  fieldSelectorToPath,
  getValueAt,
  isLazyStore,
  connectionReadFields,
  queryResultNode,
  queryResultNodes,
  resolveFieldPath,
  runIdQuery,
  runQuery,
  runQueryIds,
  type RunQueryArgs,
} from "./query-engine"
import { handOutNode, rootFree, sharedArgs, withSyncVariant } from "./inline-objects"

export interface PaginationArgs {
  skip?: number
  limit?: number
}

/** Same pagination semantics as Gatsby's `paginate()` */
export function paginate(all: Node[], { skip = 0, limit }: PaginationArgs) {
  const totalCount = all.length
  const items =
    skip || (limit !== undefined && limit !== null)
      ? all.slice(skip, limit != null ? skip + limit : undefined)
      : all
  const pageCount = limit
    ? Math.ceil(skip / limit) + Math.ceil((totalCount - skip) / limit)
    : skip
      ? 2
      : 1
  const currentPage = limit ? Math.ceil(skip / limit) + 1 : skip ? 2 : 1
  const hasPreviousPage = currentPage > 1
  const hasNextPage = limit ? skip + limit < totalCount : false
  return {
    totalCount,
    edges: items.map((node, i, arr) => ({ node, next: arr[i + 1], previous: arr[i - 1] })),
    nodes: items,
    pageInfo: {
      currentPage,
      hasPreviousPage,
      hasNextPage,
      itemCount: items.length,
      pageCount,
      perPage: limit,
      totalCount,
    },
  }
}

export function findOneResolver(typeName: string) {
  const query = (args: Record<string, any>, info: GraphQLResolveInfo): RunQueryArgs => ({
    type: info.schema.getType(typeName)!,
    query: { filter: Object.keys(args).length ? args : undefined },
    firstOnly: true,
  })
  // (the node is the field's value – unless another resolver wraps this one, see
  // HandedOut.completion)
  const direct = (info: GraphQLResolveInfo) => () =>
    info.parentType.getFields()[info.fieldName]?.resolve === resolveFindOne
  const found = (result: Node[], context: any, info: GraphQLResolveInfo) => {
    const node = result[0] ?? null
    if (node) handOutNode(context.nodeModel, node, direct(info))
    return node
  }
  const resolveFindOne = async function resolveFindOne(
    _source: unknown,
    args: Record<string, any>,
    context: any,
    info: GraphQLResolveInfo,
  ) {
    return found(await runQuery(query(args, info), { schema: info.schema, context }), context, info)
  }
  // (a lookup by id answers without a promise)
  return withSyncVariant(
    resolveFindOne,
    function resolveFindOneSync(
      _source: unknown,
      args: Record<string, any>,
      context: any,
      info: GraphQLResolveInfo,
    ): Node | null | Promise<Node | null> {
      const q = query(args, info)
      const rc = { schema: info.schema, context }
      const byId = runIdQuery(q, rc)
      return byId
        ? found(byId, context, info)
        : runQuery(q, rc).then((result) => found(result, context, info))
    },
  )
}

/** connections with more nodes than this are resolved node by node (lazy datastores) */
const LAZY_LIST_THRESHOLD = 1000

/**
 * `paginate` for node ids (lazy datastores): only the returned page of nodes is loaded, large
 * pages are resolved one node at a time while GraphQL consumes the list.
 */
export function paginateIds(
  ids: readonly string[],
  { skip = 0, limit }: PaginationArgs,
  context: any,
  /** the top-level fields the query reads of the nodes (connectionReadFields), if known */
  reads?: ReadonlySet<string>,
  /** the connection is a field's value, the query executor gets its nodes (HandedOut.completion) */
  direct = false,
) {
  const totalCount = ids.length
  const pageIds =
    skip || (limit !== undefined && limit !== null)
      ? ids.slice(skip, limit != null ? skip + limit : undefined)
      : ids
  const page = paginate([], { skip, limit })
  const pageInfo = {
    ...page.pageInfo,
    hasNextPage: limit ? skip + limit < totalCount : false,
    itemCount: pageIds.length,
    pageCount: limit
      ? Math.ceil(skip / limit) + Math.ceil((totalCount - skip) / limit)
      : skip
        ? 2
        : 1,
    totalCount,
  }
  const result = () => direct
  const track = (node: Node) => {
    handOutNode(context?.nodeModel, node, result)
    return node
  }
  if (pageIds.length <= LAZY_LIST_THRESHOLD) {
    const items = queryResultNodes(pageIds, reads).map(track)
    return {
      totalCount,
      edges: items.map((node, i, arr) => ({ node, next: arr[i + 1], previous: arr[i - 1] })),
      nodes: items,
      pageInfo,
    }
  }
  const nodeAt = (i: number) => {
    const id = pageIds[i]
    const node = id === undefined ? undefined : queryResultNode(id, reads)
    return node ? track(node) : undefined
  }
  return {
    totalCount,
    pageInfo,
    get nodes() {
      return (function* () {
        for (let i = 0; i < pageIds.length; i++) {
          const node = nodeAt(i)
          if (node) yield node
        }
      })()
    },
    get edges() {
      return (function* () {
        for (let i = 0; i < pageIds.length; i++) {
          const node = nodeAt(i)
          if (!node) continue
          yield {
            node,
            get next() {
              return nodeAt(i + 1)
            },
            get previous() {
              return nodeAt(i - 1)
            },
          }
        }
      })()
    },
  }
}

export function findManyPaginatedResolver(typeName: string) {
  return resolveFindManyOf(typeName)
}

function resolveFindManyOf(typeName: string) {
  return async function resolveFindMany(
    _source: unknown,
    args: { filter?: any; sort?: any; skip?: number; limit?: number },
    context: any,
    info: GraphQLResolveInfo,
  ) {
    if (isLazyStore()) {
      const ids = await runQueryIds(
        { type: info.schema.getType(typeName)!, query: { filter: args.filter, sort: args.sort } },
        { schema: info.schema, context },
      )
      // (slim nodes only when this resolver answers the field itself: a resolver wrapping it,
      // e.g. of createResolvers, may read any field of the nodes)
      const direct: boolean =
        info.parentType.getFields()[info.fieldName]?.resolve === resolveFindMany
      return paginateIds(
        ids,
        { skip: args.skip ?? 0, limit: args.limit },
        context,
        direct ? connectionReadFields(info, typeName) : undefined,
        direct,
      )
    }
    const type = info.schema.getType(typeName)!
    const all = await runQuery(
      { type, query: { filter: args.filter, sort: args.sort } },
      { schema: info.schema, context },
    )
    const result = paginate(all, { skip: args.skip ?? 0, limit: args.limit })
    const direct = () => info.parentType.getFields()[info.fieldName]?.resolve === resolveFindMany
    for (const n of result.nodes) if (!handOutNode(context.nodeModel, n, direct)) break
    return result
  }
}

async function valueFor(node: Node, field: any, info: GraphQLResolveInfo, context: any) {
  const path = fieldSelectorToPath(field).split(".")
  const type = info.schema.getType(node.internal?.type)
  if (!type) return getValueAt(node, path)
  return resolveFieldPath(node, type, path, { schema: info.schema, context })
}

export function createConnectionResolvers(_typeName: string) {
  const numeric = async (source: any, args: any, context: any, info: GraphQLResolveInfo) => {
    const values: number[] = []
    for (const { node } of source.edges) {
      let v = await valueFor(node, args.field, info, context)
      for (const x of Array.isArray(v) ? v : [v]) {
        v = typeof x === "number" ? x : Number(x)
        if (x !== null && x !== undefined && !Number.isNaN(v)) values.push(v as number)
      }
    }
    return values
  }
  return {
    async distinct(source: any, args: any, context: any, info: GraphQLResolveInfo) {
      const values = new Set<string>()
      for (const { node } of source.edges) {
        const value = await valueFor(node, args.field, info, context)
        for (const v of Array.isArray(value) ? value.flat(Infinity) : [value]) {
          if (v === null || v === undefined) continue
          values.add(v instanceof Date ? v.toISOString() : String(v))
        }
      }
      return [...values].sort()
    },
    async max(source: any, args: any, context: any, info: GraphQLResolveInfo) {
      const values = await numeric(source, args, context, info)
      return values.length ? Math.max(...values) : null
    },
    async min(source: any, args: any, context: any, info: GraphQLResolveInfo) {
      const values = await numeric(source, args, context, info)
      return values.length ? Math.min(...values) : null
    },
    async sum(source: any, args: any, context: any, info: GraphQLResolveInfo) {
      const values = await numeric(source, args, context, info)
      return values.length ? values.reduce((a, b) => a + b, 0) : null
    },
    async group(source: any, args: any, context: any, info: GraphQLResolveInfo) {
      const fieldPath = fieldSelectorToPath(args.field)
      const groups = new Map<string, Node[]>()
      for (const { node } of source.edges) {
        const value = await valueFor(node, args.field, info, context)
        const values = Array.isArray(value) ? value.flat(Infinity) : [value]
        for (const v of new Set(values)) {
          if (v === null || v === undefined) continue
          const key = v instanceof Date ? v.toISOString() : String(v)
          let list = groups.get(key)
          if (!list) {
            list = []
            groups.set(key, list)
          }
          list.push(node)
        }
      }
      return [...groups.keys()].sort().map((fieldValue) => ({
        ...paginate(groups.get(fieldValue)!, { skip: args.skip ?? 0, limit: args.limit }),
        field: fieldPath,
        fieldValue,
      }))
    },
  }
}

export function createChildrenField(typeName: string) {
  return {
    type: () => `[${typeName}]`,
    description: `Returns all children nodes filtered by type ${typeName}`,
    resolve: sharedArgs(
      rootFree((source: Node, _args: unknown, context: any) =>
        context.nodeModel.getNodesByIds({ ids: source.children, type: typeName }),
      ),
    ),
  }
}

export function createChildField(typeName: string) {
  return {
    type: () => typeName,
    description: `Returns the first child node of type ${typeName} or null if there are no children of given type on this node`,
    resolve: sharedArgs(
      rootFree((source: Node, _args: unknown, context: any) => {
        const result = context.nodeModel.getNodesByIds({ ids: source.children, type: typeName })
        return result.length ? result[0] : null
      }),
    ),
  }
}
