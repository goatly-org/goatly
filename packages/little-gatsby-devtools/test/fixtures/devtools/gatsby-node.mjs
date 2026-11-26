// Nodes for the Datastore panel: 1,234 `Thing`s (more with EXTRA_THINGS), a `Parent` with three
// `Child`ren, a node with a 5,000-character string and one with values JSON can't hold. Every
// sourceNodes run after the first (POST /__refresh) adds one more `Thing`. A restarted develop
// sources the count of a fresh one again (and deletes the extra `Thing`s as stale): set
// EXTRA_THINGS to the number of refreshes to restore the same nodes.
const THINGS = 1234 + Number(process.env.EXTRA_THINGS ?? 0)
const DAY = 24 * 60 * 60 * 1000
const START = Date.UTC(2026, 0, 1)

let runs = 0

export const sourceNodes = ({ actions, createNodeId, createContentDigest }) => {
  const { createNode, createParentChildLink } = actions
  const node = (type, key, data) => ({
    ...data,
    id: createNodeId(key),
    parent: null,
    children: [],
    internal: { type, contentDigest: createContentDigest({ type, key, ...data }) },
  })

  const count = THINGS + runs++
  for (let i = 1; i <= count; i++) {
    createNode(
      node("Thing", `thing-${i}`, {
        title: `Thing ${i}`,
        index: i,
        even: i % 2 === 0,
        createdAt: new Date(START + i * DAY),
        meta: { group: `group-${i % 10}`, size: { width: i % 100, height: (i * 7) % 100 } },
        tags: ["thing", `tag-${i % 5}`, `tag-${i % 7}`],
      }),
    )
  }

  const parent = node("Parent", "parent", { title: "Parent" })
  createNode(parent)
  for (let i = 1; i <= 3; i++) {
    const child = { ...node("Child", `child-${i}`, { title: `Child ${i}` }), parent: parent.id }
    createNode(child)
    createParentChildLink({ parent, child })
  }

  createNode(node("Long", "long", { text: "0123456789".repeat(500) }))

  // kept by the store's codec (msgpackr), shown tagged by the panel
  createNode({
    ...node("Values", "values", { label: "Values" }),
    bytes: new Uint8Array([1, 2, 3, 250]),
    buffer: Buffer.from("little-gatsby"),
    map: new Map([
      ["a", 1],
      ["b", { nested: true }],
    ]),
    set: new Set(["x", "y"]),
    big: 12345678901234567890n,
    notANumber: Number.NaN,
    infinity: Number.POSITIVE_INFINITY,
    missing: undefined,
  })
}

// the values above are not GraphQL values: no inferred fields for them
export const createSchemaCustomization = ({ actions }) => {
  actions.createTypes(`type Values implements Node @dontInfer { label: String }`)
}
