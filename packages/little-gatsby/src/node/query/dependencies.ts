/**
 * Data dependencies of a query (Gatsby's page dependencies): the ids of the nodes it read and
 * the node types it queried as a whole ("connections" – any added, changed or removed node of
 * such a type can change the result). Used by incremental query running.
 */
export class QueryDependencies {
  readonly nodes = new Set<string>()
  readonly connections = new Set<string>()

  addNode(id: string | null | undefined) {
    if (typeof id === "string" && id) this.nodes.add(id)
  }

  addConnection(typeName: string) {
    this.connections.add(typeName)
  }

  merge(other: QueryDependencies | undefined) {
    if (!other || other === this) return
    for (const id of other.nodes) this.nodes.add(id)
    for (const type of other.connections) this.connections.add(type)
  }

  get size() {
    return this.nodes.size + this.connections.size
  }
}

/** connection on every node type (e.g. `getAllNodes()` without a type) */
export const ALL_TYPES = "*"
