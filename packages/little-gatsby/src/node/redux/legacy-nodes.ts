import { getDataStoreGeneration, getNodes } from "../datastore"
import { reporter } from "../reporter"
import type { Node } from "../types"
import { getNodeChangeCount, getStoreEpoch } from "./node-changes"
import type { State } from "./state"

/**
 * `state.nodes` for plugins written for Gatsby < 3, whose store kept every node in it: a map of all
 * nodes, made from the datastore when it is first read. little-gatsby itself never reads it.
 */
export function withLegacyNodes(state: Omit<State, "nodes">): State {
  // (not enumerable: copying or serializing the state doesn't read every node)
  return Object.defineProperty(state as State, "nodes", {
    configurable: true,
    enumerable: false,
    get: legacyNodes,
  })
}

/** the map made last, kept until a node changes (or the store is reset or replaced) */
let cached: { stamp: string; nodes: ReadonlyMap<string, Node> } | undefined
let hinted = false

function legacyNodes(): ReadonlyMap<string, Node> {
  if (!hinted) {
    hinted = true
    reporter.verbose(
      "A plugin read store.getState().nodes: it loads every node, use getNodes() or getNode() instead.",
    )
  }
  const stamp = `${getStoreEpoch()}:${getDataStoreGeneration()}:${getNodeChangeCount()}`
  if (cached?.stamp !== stamp)
    cached = { stamp, nodes: new Map(getNodes().map((node) => [node.id, node])) }
  return cached.nodes
}
