import { isAbstractType, type GraphQLNamedType, type GraphQLSchema } from "../gql"
import { getDataStore, getNode, readingAllNodes, readingNodesOfTypes } from "../datastore"
import { withSitePageType } from "../site-page-nodes"
import type { Node } from "../types"
import {
  getNodeTypeNames,
  isLazyStore,
  nodesByIds,
  resolveFieldPath,
  runQuery,
  runQueryIds,
} from "./query-engine"
import { ALL_TYPES, QueryDependencies } from "../query/dependencies"
import { HandedOut, inlineObjectRoot, trackInlineObjects } from "./inline-objects"

export interface NodeModelOptions {
  schema: () => GraphQLSchema
  customContext?: Record<string, unknown>
}

/**
 * Gatsby's `context.nodeModel` (findAll / findOne / getNodeById / getNodesByIds ...).
 */
export class LocalNodeModel {
  private getSchema: () => GraphQLSchema
  readonly path?: string
  /** data dependencies of the running query (incremental query running) */
  readonly dependencies?: QueryDependencies
  private customContext: Record<string, unknown>
  /**
   * the nodes handed out through this model (and the models `withContext` derives from it) whose
   * inline objects are not tracked yet: see HandedOut
   */
  readonly handedOut: HandedOut

  constructor(
    options: NodeModelOptions,
    path?: string,
    dependencies?: QueryDependencies,
    handedOut = new HandedOut(),
  ) {
    this.getSchema = options.schema
    this.customContext = options.customContext ?? {}
    this.path = path
    this.dependencies = dependencies
    this.handedOut = handedOut
  }

  get schema() {
    return this.getSchema()
  }

  /** like Gatsby: the derived model keeps the context (path, dependency tracking) unless overridden */
  withContext({
    path = this.path,
    dependencies = this.dependencies,
  }: { path?: string; dependencies?: QueryDependencies } = {}) {
    return new LocalNodeModel(
      { schema: this.getSchema, customContext: this.customContext },
      path,
      dependencies,
      this.handedOut,
    )
  }

  /**
   * The same node model recording reads into `dependencies`, for a step of a query (the fields of
   * a node a filter or sort reads): what it hands out is kept for that step only.
   */
  withDependencies(dependencies: QueryDependencies) {
    return new LocalNodeModel(
      { schema: this.getSchema, customContext: this.customContext },
      this.path,
      dependencies,
      new HandedOut(this.handedOut),
    )
  }

  private resolveType(type: unknown): GraphQLNamedType | undefined {
    if (!type) return undefined
    if (typeof type === "string") return this.schema.getType(type) ?? undefined
    return type as GraphQLNamedType
  }

  private matchesType(node: Node, type?: unknown): boolean {
    return this.typeMatcher(type)(node)
  }

  /** `matchesType` for one type and many nodes (the type is looked up once) */
  private typeMatcher(type?: unknown): (node: Node) => boolean {
    if (!type) return () => true
    const t = this.resolveType(type)
    if (!t) return (node) => node.internal.type === type
    if (isAbstractType(t)) {
      const names = getNodeTypeNames(t, this.schema)
      return (node) => names.includes(node.internal.type)
    }
    const name = t.name
    return (node) => name === node.internal.type
  }

  /**
   * `result` (here and below; goatly's own resolvers): whether the caller returns the nodes to the
   * query executor as its field's value, which then hands them out (see HandedOut.completion)
   */
  getNodeById(
    args: { id: string; type?: unknown },
    _pageDependencies?: unknown,
    result?: () => boolean,
  ): Node | null {
    const { id, type } = args ?? ({} as any)
    if (!id) return null
    // (also when the node does not exist yet: creating it changes the result)
    this.dependencies?.addNode(id)
    const node = getNode(id)
    if (!node || !this.matchesType(node, type)) return null
    trackInlineObjects(node, this.handedOut, result)
    return node
  }

  getNodesByIds(
    args: { ids: string[]; type?: unknown },
    _pageDependencies?: unknown,
    result?: () => boolean,
  ): Node[] {
    const { ids, type } = args ?? ({} as any)
    if (!Array.isArray(ids)) return []
    const nodes: Node[] = []
    // (the type is looked up once a node is found, as before)
    let matches: ((node: Node) => boolean) | undefined
    for (const id of ids) {
      this.dependencies?.addNode(id)
      const node = getNode(id)
      if (node && (matches ??= this.typeMatcher(type))(node)) {
        trackInlineObjects(node, this.handedOut, result)
        nodes.push(node)
      }
    }
    return nodes
  }

  /** @deprecated removed in Gatsby 5 – kept for older plugins */
  getAllNodes(args: { type?: string } = {}): Node[] {
    const ds = getDataStore()
    if (!args.type) {
      this.dependencies?.addConnection(ALL_TYPES)
      readingAllNodes("nodeModel.getAllNodes()")
      return ds.getNodes()
    }
    const t = this.resolveType(args.type)
    if (!t) return []
    const typeNames = getNodeTypeNames(t, this.schema)
    readingNodesOfTypes(typeNames)
    for (const n of typeNames) this.dependencies?.addConnection(n)
    return typeNames.flatMap((n) => ds.getNodesByType(n))
  }

  async findAll(
    args: { type: unknown; query?: { filter?: any; sort?: any; skip?: number; limit?: number } },
    _options?: { connectionType?: string },
    result?: () => boolean,
  ): Promise<{ entries: Node[]; totalCount: () => Promise<number> }> {
    const type = this.resolveType(args.type)
    if (!type) return { entries: [], totalCount: async () => 0 }
    if (isLazyStore()) {
      // only load the nodes that are returned
      const ids = await runQueryIds(
        { type, query: args.query },
        { schema: this.schema, context: this.createResolverContext() },
      )
      const skip = args.query?.skip ?? 0
      const limit = args.query?.limit
      const pageIds =
        skip || limit !== undefined
          ? ids.slice(skip, limit !== undefined ? skip + limit : undefined)
          : ids
      const entries = nodesByIds(pageIds)
      for (const n of entries) trackInlineObjects(n, this.handedOut, result)
      return { entries, totalCount: async () => ids.length }
    }
    const all = await runQuery(
      { type, query: args.query },
      { schema: this.schema, context: this.createResolverContext() },
    )
    const skip = args.query?.skip ?? 0
    const limit = args.query?.limit
    // (a copy: the query engine's result arrays are shared cache entries callers might mutate)
    const entries = all.slice(skip, limit !== undefined ? skip + limit : undefined)
    for (const n of entries) trackInlineObjects(n, this.handedOut, result)
    return { entries, totalCount: async () => all.length }
  }

  async findOne(
    args: { type: unknown; query?: { filter?: any; sort?: any } },
    _options?: unknown,
    result?: () => boolean,
  ): Promise<Node | null> {
    const type = this.resolveType(args.type)
    if (!type) return null
    const found = await runQuery(
      { type, query: args.query, firstOnly: true },
      { schema: this.schema, context: this.createResolverContext() },
    )
    const node = found[0] ?? null
    if (node) trackInlineObjects(node, this.handedOut, result)
    return node
  }

  /** @deprecated Gatsby 4 API */
  async runQuery(args: { type: unknown; query?: any; firstOnly?: boolean }) {
    if (args.firstOnly) return this.findOne(args)
    return (await this.findAll(args)).entries
  }

  getTypes(): string[] {
    return withSitePageType(getDataStore().getTypes())
  }

  trackPageDependencies<T>(
    result: T,
    pageDependencies?: { path?: string; nodeId?: string; connectionType?: string },
  ): T {
    const deps = this.dependencies
    if (!deps) return result
    if (pageDependencies?.connectionType) deps.addConnection(pageDependencies.connectionType)
    if (pageDependencies?.nodeId) deps.addNode(pageDependencies.nodeId)
    if (!pageDependencies?.connectionType)
      for (const node of Array.isArray(result) ? result : [result])
        if (node && typeof node === "object" && (node as any).internal)
          deps.addNode((node as any).id)
    return result
  }

  findRootNodeAncestor(obj: any, predicate?: (node: Node) => boolean): Node | null {
    let node: Node | undefined
    if (obj?.internal?.type && obj.id) node = obj
    else {
      const rootId =
        obj && typeof obj === "object" ? inlineObjectRoot(obj, this.handedOut) : undefined
      node = rootId ? getNode(rootId) : undefined
    }
    let last: Node | undefined
    while (node) {
      this.dependencies?.addNode(node.id)
      if (predicate?.(node)) return node
      last = node
      node = node.parent ? getNode(node.parent) : undefined
    }
    return predicate ? null : (last ?? null)
  }

  /**
   * `node` is handed to the resolvers of this model's query (goatly's own resolvers and query
   * engine call this): its objects are tracked when a lookup can concern them, see
   * trackInlineObjects. `result`: see getNodeById.
   */
  handOut(node: Node, result?: () => boolean) {
    trackInlineObjects(node, this.handedOut, result)
  }

  /** Gatsby's API, for plugins: the objects of `node` are known from now on */
  trackInlineObjectsInRootNode(node: Node) {
    trackInlineObjects(node)
  }

  async getFieldValue(node: Node, fieldPath: string): Promise<unknown> {
    const type = this.schema.getType(node.internal.type)
    if (!type) return undefined
    return resolveFieldPath(node, type, fieldPath.split("."), {
      schema: this.schema,
      context: this.createResolverContext(),
    })
  }

  async prepareNodes() {}

  createResolverContext(): Record<string, any> {
    return { ...this.customContext, nodeModel: this, path: this.path }
  }
}
