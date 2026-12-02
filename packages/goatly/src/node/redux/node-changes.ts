import { nodeDigest } from "../build/incremental"
import type { Node } from "../types"

/**
 * Bookkeeping of node changes, kept up to date by the node reducers (before any listener runs):
 * the digests incremental builds need, the node types schema inference must look at again and the
 * per-type change ticks of the query engine's caches.
 */

/**
 * Nodes changed by actions since the process started: id → [digest, type] (null: deleted).
 * Incremental query running applies these to the previous build's node digests instead of
 * reading every node again (for lazy datastores that means not deserializing all nodes).
 */
let nodeChanges = new Map<string, [string, string] | null>()

export function getNodeChanges(): ReadonlyMap<string, [string, string] | null> {
  resolveDeferredDigests(0)
  return nodeChanges
}

/** the changes recorded so far; later changes are recorded from scratch (frees the entries) */
export function takeNodeChanges(): ReadonlyMap<string, [string, string] | null> {
  resolveDeferredDigests(0)
  const taken = nodeChanges
  nodeChanges = new Map()
  return taken
}

/**
 * Node types with created, changed or deleted nodes since the last schema build: inference
 * results of all other types are still valid. `storeEpoch` changes when the store is reset.
 */
const changedTypes = new Set<string>()
let storeEpoch = 0
/** number of node changes since the process started (monotonic) */
let nodeChangeCount = 0

export function getNodeChangeCount() {
  return nodeChangeCount
}
export function getChangedNodeTypes(): ReadonlySet<string> {
  return changedTypes
}
export function clearChangedNodeTypes() {
  changedTypes.clear()
}
export function getStoreEpoch() {
  return storeEpoch
}

/**
 * Change ticks per node type for the query engine's caches of raw node values (id lists, value
 * indexes, projections): the SitePage node createPage creates between two queries of createPages
 * leaves the caches of all other types valid. One counter for all types that never goes back (also
 * not on a store reset), so a tick never repeats a cache stamp of other data.
 */
let typeTick = 0
const typeTicks = new Map<string, number>()
/** changes of unknown type (and store resets) count for every type */
let allTypesTick = 0

function bumpType(type: string) {
  typeTicks.set(type, ++typeTick)
}
function bumpAllTypes() {
  allTypesTick = ++typeTick
}

/** the latest change tick of any node (the engine's caches are current while it is unchanged) */
export function getTypeTick(): number {
  return typeTick
}

/** the latest change tick of nodes of these types */
export function getTypesTick(typeNames: readonly string[]): number {
  let tick = allTypesTick
  for (const type of typeNames) {
    const t = typeTicks.get(type)
    if (t !== undefined && t > tick) tick = t
  }
  return tick
}

/**
 * Nodes whose digest is computed later: the datastore's working copies that actions change in place
 * (`getNodeForUpdate`), which nothing else changes – a node that gets many links or fields is
 * digested once. The most recently changed come last; at most MAX_DEFERRED are kept.
 */
const deferredDigests = new Map<string, Node>()
const MAX_DEFERRED = 1000
function resolveDeferredDigests(keep: number) {
  for (const [id, node] of deferredDigests) {
    if (deferredDigests.size <= keep) break
    deferredDigests.delete(id)
    nodeChanges.set(id, [nodeDigest(node), node.internal.type])
  }
}

/**
 * A node was created or changed. `previousType` is its stored type before the change (a retyped
 * node leaves its old type too); `deferDigest`: the node is the datastore's working copy.
 */
export function recordNodeChange(
  node: Node | undefined,
  previousType: string | undefined,
  deferDigest = false,
) {
  if (node?.id && node.internal?.type) {
    deferredDigests.delete(node.id)
    if (deferDigest) {
      deferredDigests.set(node.id, node)
      if (deferredDigests.size > MAX_DEFERRED) resolveDeferredDigests(MAX_DEFERRED)
    } else {
      nodeChanges.set(node.id, [nodeDigest(node), node.internal.type])
    }
    changedTypes.add(node.internal.type)
    nodeChangeCount++
    bumpType(node.internal.type)
  } else bumpAllTypes()
  if (previousType !== undefined && previousType !== node?.internal?.type) {
    changedTypes.add(previousType)
    bumpType(previousType)
  }
}

/** A node was deleted. `storedType`: its type in the datastore (the payload may be a copy). */
export function recordNodeDelete(node: Node, storedType: string | undefined) {
  deferredDigests.delete(node.id)
  nodeChanges.set(node.id, null)
  nodeChangeCount++
  const type = node.internal?.type
  if (type) {
    changedTypes.add(type)
    bumpType(type)
  }
  if (storedType !== undefined && storedType !== type) {
    changedTypes.add(storedType)
    bumpType(storedType)
  } else if (!type) bumpAllTypes()
}

/** the store was reset: every node may have changed */
export function resetNodeChanges() {
  nodeChanges.clear()
  deferredDigests.clear()
  changedTypes.clear()
  typeTicks.clear()
  bumpAllTypes()
  storeEpoch++
}
