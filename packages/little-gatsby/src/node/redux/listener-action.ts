import { snapshotOf } from "../datastore/snapshot"
import type { Node } from "../types"
import type { ActionOf } from "./actions"

/**
 * The action listeners get for an action whose payload is the datastore's working copy
 * (`deferDigest`, from createParentChildLink): its payload is the node as of this action, a separate
 * object made when it is first read, never the working copy itself (that one changes with later
 * links, and changing it would change the stored node).
 */
export function listenerAction(
  action: ActionOf<"ADD_CHILD_NODE_TO_PARENT_NODE">,
): ActionOf<"ADD_CHILD_NODE_TO_PARENT_NODE"> {
  const { payload: work, deferDigest: _, ...rest } = action
  const linked = work.children.length
  let node: Node | undefined
  return Object.defineProperty(rest as typeof action, "payload", {
    enumerable: true,
    configurable: true,
    get: () => (node ??= snapshotOf(work, linked)),
    // (a listener may replace or delete it, like any action's payload)
    set: (value: unknown) => {
      Object.defineProperty(rest, "payload", {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      })
    },
  })
}
