import { ALL_TYPES, type QueryDependencies } from "../query/dependencies"
import { getLatestTypeTick, getStoreEpoch, getTypesTick, takeNodeChanges } from "../redux"

/**
 * Which of develop's query results (page data, static queries) the node changes since the last
 * check make stale: those whose dependencies (the nodes and node types their query read, see
 * QueryDependencies) the changes hit – as in `classifyPages` of incremental builds. Results still
 * being computed are checked too: their dependencies so far hit the changes made before they read
 * them, and they read the later ones.
 */
export class NodeChangeTracker {
  /** the change tick of node types at the last check */
  private tick: number
  private epoch: number

  /** the node changes made before: the results computed from now on include them */
  constructor() {
    takeNodeChanges()
    this.tick = getLatestTypeTick()
    this.epoch = getStoreEpoch()
  }

  /** a test of the results' dependencies against the node changes since the last call */
  takeChanges(): (dependencies: QueryDependencies) => boolean {
    const ids = takeNodeChanges()
    const since = this.tick
    this.tick = getLatestTypeTick()
    // (a store reset forgets the changed nodes: every result is stale)
    if (this.epoch !== getStoreEpoch()) {
      this.epoch = getStoreEpoch()
      return () => true
    }
    if (ids.size === 0 && this.tick === since) return () => false
    return (dependencies) => {
      for (const type of dependencies.connections) {
        if (type === ALL_TYPES || getTypesTick([type]) > since) return true
      }
      if (ids.size < dependencies.nodes.size) {
        for (const id of ids.keys()) if (dependencies.nodes.has(id)) return true
      } else for (const id of dependencies.nodes) if (ids.has(id)) return true
      return false
    }
  }
}
