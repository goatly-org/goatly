import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { graphql } from "../src/node/gql"
import { freshState, actionsFor } from "./helpers"
import { buildSchema, createGraphQLContext, getSchema } from "../src/node/schema"
import {
  getDataStore,
  getNode,
  LogFileDataStore,
  setDataStore,
  type DataStore,
} from "../src/node/datastore"
import { QueryDependencies } from "../src/node/query/dependencies"
import { createContentDigest } from "../src/node/utils/content-digest"
import { resetStore } from "../src/node/redux"
import {
  reattachQueryEngineListeners,
  compileFilter,
  fieldSelectorToPath,
  getValueAt,
  normalizeSort,
} from "../src/node/schema/query-engine"

const nodes = [
  {
    id: "1",
    title: "Alpha",
    n: 1,
    tags: ["a", "b"],
    meta: { draft: false },
    list: [{ k: "x" }, { k: "y" }],
  },
  { id: "2", title: "Beta", n: 5, tags: ["c"], meta: { draft: true }, list: [{ k: "z" }] },
  { id: "3", title: "Gamma", n: 10, tags: [], meta: {}, list: [] },
]
const run = (filter: any) => nodes.filter(compileFilter(filter)).map((n) => n.id)

describe("filters", () => {
  it("supports all Gatsby operators", () => {
    expect(run({ title: { eq: "Beta" } })).toEqual(["2"])
    expect(run({ title: { ne: "Beta" } })).toEqual(["1", "3"])
    expect(run({ n: { gt: 1, lte: 10 } })).toEqual(["2", "3"])
    expect(run({ n: { in: [1, 10] } })).toEqual(["1", "3"])
    expect(run({ n: { nin: [1, 10] } })).toEqual(["2"])
    expect(run({ title: { regex: "/^(a|g)/i" } })).toEqual(["1", "3"])
    expect(run({ title: { glob: "*ta" } })).toEqual(["2"])
  })
  it("matches array fields element-wise", () => {
    expect(run({ tags: { eq: "a" } })).toEqual(["1"])
    expect(run({ tags: { in: ["b", "c"] } })).toEqual(["1", "2"])
    expect(run({ tags: { nin: ["a"] } })).toEqual(["2", "3"])
  })
  it("handles nested objects, null checks and elemMatch", () => {
    expect(run({ meta: { draft: { eq: true } } })).toEqual(["2"])
    expect(run({ meta: { draft: { ne: true } } })).toEqual(["1", "3"])
    expect(run({ meta: { draft: { eq: null } } })).toEqual(["3"])
    expect(run({ list: { elemMatch: { k: { eq: "y" } } } })).toEqual(["1"])
  })
})

describe("sort & selectors", () => {
  it("normalizes Gatsby 5 and Gatsby 4 sort arguments", () => {
    expect(normalizeSort({ frontmatter: { date: "DESC" } })).toEqual([
      { path: ["frontmatter", "date"], order: "DESC" },
    ])
    expect(normalizeSort([{ a: "ASC" }, { b: { c: "DESC" } }])).toEqual([
      { path: ["a"], order: "ASC" },
      { path: ["b", "c"], order: "DESC" },
    ])
    expect(normalizeSort({ fields: ["frontmatter___date", "title"], order: ["DESC"] })).toEqual([
      { path: ["frontmatter", "date"], order: "DESC" },
      { path: ["title"], order: "DESC" },
    ])
  })
  it("converts field selectors", () => {
    expect(fieldSelectorToPath({ frontmatter: { tags: "SELECT" } })).toBe("frontmatter.tags")
    expect(fieldSelectorToPath("frontmatter___tags")).toBe("frontmatter.tags")
  })
  it("reads nested values through arrays", () => {
    expect(getValueAt(nodes[0], "list.k")).toEqual(["x", "y"])
  })
})

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lg-query-engine-"))
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

function node(
  type: string,
  id: string,
  data: Record<string, unknown>,
  parent: string | null = null,
) {
  return {
    id,
    parent,
    children: [],
    internal: { type, contentDigest: createContentDigest({ type, ...data }) },
    ...data,
  }
}

async function runGql(query: string, variables?: Record<string, unknown>) {
  const dependencies = new QueryDependencies()
  const result = await graphql({
    schema: getSchema(),
    source: query,
    variableValues: variables,
    contextValue: createGraphQLContext("/", dependencies),
  })
  if (result.errors) throw new Error(result.errors.map((e) => e.message).join("\n"))
  return {
    data: result.data as any,
    nodes: [...dependencies.nodes].sort(),
    connections: [...dependencies.connections].sort(),
  }
}

/** records the type scans of the current store */
function countScans() {
  const ds = getDataStore() as any
  const scans: string[] = []
  const iterate = ds.iterateNodesByType.bind(ds)
  ds.iterateNodesByType = (t: string) => (scans.push(t), iterate(t))
  return scans
}

const setupTypes = () =>
  actionsFor("src", "createSchemaCustomization").createTypes(
    `type A implements Node { author: Author @link(by: "name", from: "authorName") }`,
  )

describe("query caches per node type", () => {
  beforeEach(async () => {
    freshState()
    const { createNode } = actionsFor("src")
    await createNode(node("Author", "a1", { name: "Ada" }))
    await createNode(node("Author", "a2", { name: "Grace" }))
    for (let i = 0; i < 6; i++)
      await createNode(
        node("A", `a-${i}`, { cat: `c${i % 2}`, n: i, authorName: i % 3 ? "Ada" : "Grace" }),
      )
    await createNode(node("B", "b-0", { cat: "c0", n: 0 }))
    await createNode(node("C", "c-0", { cat: "c1", n: 9 }))
    setupTypes()
    await buildSchema()
  })
  const byCat = `{ allA(filter: { cat: { eq: "c1" } }, sort: { n: DESC }) { nodes { id } } }`
  const firstTwo = `{ allA(sort: { n: ASC }, limit: 2) { nodes { id } } }`
  const ids = async (query: string) => (await runGql(query)).data.allA.nodes.map((n: any) => n.id)

  it("keeps node lists and indexes of a type while other types change", async () => {
    expect(await ids(byCat)).toEqual(["a-5", "a-3", "a-1"])
    expect(await ids(firstTwo)).toEqual(["a-0", "a-1"])
    const scans = countScans()
    const { createNode, deleteNode } = actionsFor("src")
    await createNode(node("B", "b-1", { cat: "c1", n: 1 }))
    deleteNode(getNode("b-0"))
    expect(await ids(byCat)).toEqual(["a-5", "a-3", "a-1"])
    expect(await ids(firstTwo)).toEqual(["a-0", "a-1"])
    expect(scans).toEqual([])
  })

  /** the store seen as a store that is not lazy (the query engine's eager path) */
  const asEager = (target: DataStore): DataStore =>
    new Proxy(target, {
      get: (t, key) => {
        if (key === "lazy") return false
        if (key === "getNodeIdsByType" || key === "getNodesByIds") return undefined
        const value = Reflect.get(t, key, t)
        return typeof value === "function" ? value.bind(t) : value
      },
    })

  it.each([
    ["lazy", false],
    ["eager", true],
  ])("invalidates for another store and after a store reset (%s path)", async (_path, eager) => {
    const view = (target: DataStore) => (eager ? asEager(target) : target)
    setDataStore(view(getDataStore()))
    expect(await ids(byCat)).toEqual(["a-5", "a-3", "a-1"])
    // another store with other nodes (e.g. one filled by load())
    const other = new LogFileDataStore({ dir: fs.mkdtempSync(path.join(tmp, "other-")) })
    other.setNode(node("A", "x", { cat: "c1", n: 1 }) as any)
    setDataStore(view(other))
    expect(await ids(byCat)).toEqual(["x"])
    // nodes set without node actions: SET_SCHEMA (listening again after a reset) invalidates
    resetStore()
    reattachQueryEngineListeners()
    other.setNode(node("A", "y", { cat: "c1", n: 2 }) as any)
    other.setNode(node("Author", "a1", { name: "Ada" }) as any)
    setupTypes()
    await buildSchema()
    expect(await ids(byCat)).toEqual(["y", "x"])
  })

  it("re-runs filters on resolvers that read nodes without nodeModel", async () => {
    const fields = (getSchema().getType("A") as any).getFields()
    // (a resolver reading a node with a captured getNode: no dependency is recorded)
    fields.cat.resolve = (source: any) => (source.cat === "c1" ? getNode("a1")?.name : source.cat)
    const query = `{ allA(filter: { cat: { eq: "Ada" } }) { nodes { id } } }`
    expect(await ids(query)).toEqual(["a-1", "a-3", "a-5"])
    await actionsFor("src").createNode(node("Author", "a1", { name: "Renamed" }))
    expect(await ids(query)).toEqual([])
  })
})

describe("@link(by) lists", () => {
  it("keep the order of the values, with duplicates, array fields and missing values", async () => {
    freshState()
    const { createNode } = actionsFor("src")
    const tags = [
      ["t1", ["a", "b"]],
      ["t2", ["b"]],
      ["t3", ["c", "a", "a"]],
      ["t4", []],
      ["t5", ["d"]],
    ] as const
    for (const [id, slugs] of tags) await createNode(node("Tag", id, { slugs: [...slugs], n: 1 }))
    const values = ["b", "a", "b", "zzz", "c", "c"]
    await createNode(node("Hub", "hub", { tagSlugs: values }))
    actionsFor("src", "createSchemaCustomization").createTypes(
      `type Hub implements Node { tags: [Tag] @link(by: "slugs", from: "tagSlugs") }`,
    )
    await buildSchema()
    const result = await runGql(`{ hub { tags { id } } }`)
    // what comparing every node with every value gives
    const matching = tags.filter(([, slugs]) => slugs.some((s) => values.includes(s)))
    const expected = values.flatMap((v) =>
      matching.filter(([, slugs]) => (slugs as readonly string[]).includes(v)).map(([id]) => id),
    )
    expect(expected).toEqual(["t1", "t2", "t1", "t3", "t1", "t2", "t3", "t3"])
    expect(result.data.hub.tags.map((t: any) => t.id)).toEqual(expected)
    expect(result.connections).toEqual(["Tag"])
  })
})
