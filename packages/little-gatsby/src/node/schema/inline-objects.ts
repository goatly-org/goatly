import type { Node } from "../types"

/**
 * Inline objects of nodes (e.g. `frontmatter`) → id of the node they belong to, so resolvers
 * such as `@fileByRelativePath` can find the root node of a nested object
 * (`nodeModel.findRootNodeAncestor`).
 */
export const inlineObjectRoots = new WeakMap<object, string>()
const trackedNodes = new WeakSet<object>()

export function trackInlineObjects(node: Node) {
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
