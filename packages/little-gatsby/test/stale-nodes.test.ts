import { beforeEach, describe, expect, it, vi } from "vitest"
import { actionsFor, freshState } from "./helpers"
import { deleteStaleNodes } from "../src/node/bootstrap"
import { getDataStore, getNode } from "../src/node/datastore"
import { store } from "../src/node/redux"
import { createContentDigest } from "../src/node/utils/content-digest"
import type { Node } from "../src/node/types"

function node(type: string, id: string, data: Record<string, unknown> = {}): Node {
  return {
    id,
    parent: null,
    children: [],
    internal: { type, contentDigest: createContentDigest({ id, ...data }) },
    ...data,
  } as Node
}

describe("stale nodes after sourcing", () => {
  beforeEach(async () => {
    freshState()
    const stateful = actionsFor("stateful-source") as any
    stateful.enableStatefulSourceNodes()
    for (const id of ["s1", "s2", "s3"]) await stateful.createNode(node("Entry", id))
    const plain = actionsFor("plain-source") as any
    for (const id of ["p1", "p2"]) await plain.createNode(node("Page", id))
    // a child of a stateful plugin's node, created by another plugin
    const transformer = actionsFor("transformer", "onCreateNode") as any
    await transformer.createNode({ ...node("Derived", "c1"), parent: "s1" })
    transformer.createParentChildLink({ parent: getNode("s1"), child: getNode("c1") })
    await getDataStore().ready()
  })

  it("deletes untouched nodes, keeps those of stateful plugins without reading them", async () => {
    // the next build: nothing was touched yet, only p1 is sourced again
    store.getState().nodesTouched.clear()
    ;(actionsFor("plain-source") as any).touchNode(getNode("p1"))
    const ds = getDataStore()
    const read = vi.spyOn(ds, "getNode")
    deleteStaleNodes()
    const ids = read.mock.calls.map(([id]) => id)
    read.mockRestore()
    expect(["s1", "s2", "s3", "c1", "p1"].map((id) => !!getNode(id))).toEqual([
      true,
      true,
      true,
      true,
      true,
    ])
    expect(getNode("p2")).toBeUndefined()
    // (only the stale node was read)
    expect([...new Set(ids)]).toEqual(["p2"])
  })

  it("deletes the nodes of a plugin that is not stateful in this build", async () => {
    store.getState().nodesTouched.clear()
    store.getState().statefulSourcePlugins.clear()
    deleteStaleNodes()
    expect(["s1", "s2", "s3", "c1", "p1", "p2"].filter((id) => getNode(id))).toEqual([])
  })
})
