import { isAbstractType, type GraphQLNamedType, type GraphQLSchema } from "../gql"
import { getDataStore, getNode } from "../datastore"
import type { Node } from "../types"
import { getNodeTypeNames, resolveFieldPath, runQuery } from "./query-engine"

const inlineObjectRoots = new WeakMap<object, string>()
const trackedNodes = new WeakSet<object>()

function trackInlineObjects(node: Node) {
  if (!node || typeof node !== "object" || trackedNodes.has(node)) return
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
  private customContext: Record<string, unknown>

  constructor(options: NodeModelOptions, path?: string) {
    this.getSchema = options.schema
    this.customContext = options.customContext ?? {}
    this.path = path
  }

  get schema() {
    return this.getSchema()
  }

  withContext({ path }: { path?: string } = {}) {
    return new LocalNodeModel({ schema: this.getSchema, customContext: this.customContext }, path)
  }

  private resolveType(type: unknown): GraphQLNamedType | undefined {
    if (!type) return undefined
    if (typeof type === "string") return this.schema.getType(type) ?? undefined
    return type as GraphQLNamedType
  }

  private matchesType(node: Node, type?: unknown): boolean {
    if (!type) return true
    const t = this.resolveType(type)
    if (!t) return node.internal.type === type
    if (isAbstractType(t)) return getNodeTypeNames(t, this.schema).includes(node.internal.type)
    return t.name === node.internal.type
  }

  getNodeById(args: { id: string; type?: unknown }, _pageDependencies?: unknown): Node | null {
    const { id, type } = args ?? ({} as any)
    if (!id) return null
    const node = getNode(id)
    if (!node || !this.matchesType(node, type)) return null
    trackInlineObjects(node)
    return node
  }

  getNodesByIds(args: { ids: string[]; type?: unknown }, _pageDependencies?: unknown): Node[] {
    const { ids, type } = args ?? ({} as any)
    if (!Array.isArray(ids)) return []
    const result: Node[] = []
    for (const id of ids) {
      const node = getNode(id)
      if (node && this.matchesType(node, type)) {
        trackInlineObjects(node)
        result.push(node)
      }
    }
    return result
  }

  /** @deprecated removed in Gatsby 5 – kept for older plugins */
  getAllNodes(args: { type?: string } = {}): Node[] {
    const ds = getDataStore()
    if (!args.type) return ds.getNodes()
    const t = this.resolveType(args.type)
    if (!t) return []
    return getNodeTypeNames(t, this.schema).flatMap((n) => ds.getNodesByType(n))
  }

  async findAll(
    args: { type: unknown; query?: { filter?: any; sort?: any; skip?: number; limit?: number } },
    _options?: { connectionType?: string },
  ): Promise<{ entries: Node[]; totalCount: () => Promise<number> }> {
    const type = this.resolveType(args.type)
    if (!type) return { entries: [], totalCount: async () => 0 }
    const all = await runQuery(
      { type, query: args.query },
      { schema: this.schema, context: this.createResolverContext() },
    )
    const skip = args.query?.skip ?? 0
    const limit = args.query?.limit
    const entries =
      skip || limit !== undefined
        ? all.slice(skip, limit !== undefined ? skip + limit : undefined)
        : all
    for (const n of entries) trackInlineObjects(n)
    return { entries, totalCount: async () => all.length }
  }

  async findOne(
    args: { type: unknown; query?: { filter?: any; sort?: any } },
    _options?: unknown,
  ): Promise<Node | null> {
    const type = this.resolveType(args.type)
    if (!type) return null
    const result = await runQuery(
      { type, query: args.query, firstOnly: true },
      { schema: this.schema, context: this.createResolverContext() },
    )
    const node = result[0] ?? null
    if (node) trackInlineObjects(node)
    return node
  }

  /** @deprecated Gatsby 4 API */
  async runQuery(args: { type: unknown; query?: any; firstOnly?: boolean }) {
    if (args.firstOnly) return this.findOne(args)
    return (await this.findAll(args)).entries
  }

  getTypes(): string[] {
    return getDataStore().getTypes()
  }

  trackPageDependencies<T>(result: T, _pageDependencies?: unknown): T {
    return result
  }

  findRootNodeAncestor(obj: any, predicate?: (node: Node) => boolean): Node | null {
    let node: Node | undefined
    if (obj?.internal?.type && obj.id) node = obj
    else {
      const rootId = obj && typeof obj === "object" ? inlineObjectRoots.get(obj) : undefined
      node = rootId ? getNode(rootId) : undefined
    }
    let last: Node | undefined
    while (node) {
      if (predicate?.(node)) return node
      last = node
      node = node.parent ? getNode(node.parent) : undefined
    }
    return predicate ? null : (last ?? null)
  }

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
