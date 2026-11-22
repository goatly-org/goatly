import type { Node } from "../types"
import { createSelfContainedNodeCodec } from "./codec"

const snapshotCodec = createSelfContainedNodeCodec()
/**
 * A copy of a working copy as of an action, decoded like a read. Its children are the first
 * `linked` ids of the working copy's (they only grow, by push), copied when they are read: listeners
 * that look at other fields (e.g. `internal.type`) don't copy a long array on every link.
 */
export function snapshotOf(work: Node, linked: number): Node {
  const node = snapshotCodec.unpack(snapshotCodec.pack({ ...work, children: null })) as Node
  let children: string[] | undefined
  Object.defineProperty(node, "children", {
    enumerable: true,
    configurable: true,
    get: () => (children ??= work.children.slice(0, linked)),
    set: (value: string[]) => {
      children = value
    },
  })
  return node
}
