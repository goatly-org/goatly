import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { graphql } from "../src/node/gql"
import { isBun } from "../src/node/utils/runtime"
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
  compileFilter,
  fieldSelectorToPath,
  getValueAt,
  normalizeSort,
  clearQueryEngineCaches,
  setSlimNodesBudget,
} from "../src/node/schema/query-engine"
import { buildObjectType } from "../src/node/schema/type-builders"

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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-query-engine-"))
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
    // nodes set without node actions: SET_SCHEMA (still listened to after a reset) invalidates
    resetStore()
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

describe("slim nodes (one scan per type for all filter and sort shapes)", () => {
  const body = (i: number) => `<p>${"x".repeat(2000)} ${i}</p>`
  beforeEach(async () => {
    freshState()
    actionsFor("src", "createSchemaCustomization").createTypes([
      `type P implements Node @dontInfer {
        n: Int, tag: String, body: String, author: Author @link, date: Date @dateformat
      }
      type Author implements Node @dontInfer { name: String }`,
      buildObjectType({
        name: "Q",
        interfaces: ["Node"],
        extensions: { infer: false },
        fields: {
          body: "String",
          n: "Int",
          // (reads another field of the node: never given a slim node)
          bodyLength: { type: "Int", resolve: (source: any) => source.body.length },
          keys: { type: "[String]", resolve: (source: any) => Object.keys(source) },
          copy: {
            type: "String",
            // (a spread, JSON and a write: like a whole node)
            resolve: (source: any) => {
              const copy = JSON.parse(JSON.stringify({ ...source }))
              source.body = "changed"
              return `${copy.body.length} ${source.body}`
            },
          },
        },
      }),
    ] as any)
    const { createNode } = actionsFor("src")
    await createNode(node("Author", "a1", { name: "Ada" }))
    await createNode(node("Author", "a2", { name: "Grace" }))
    for (let i = 0; i < 6; i++) {
      const fields = { n: i, tag: `t${i % 2}`, body: body(i), author: i % 3 ? "a1" : "a2" }
      await createNode(node("P", `p-${i}`, { ...fields, date: `2020-01-0${i + 1}` }))
      await createNode(node("Q", `q-${i}`, { n: i, body: i === 2 ? "short" : body(i) }))
    }
    await buildSchema()
  })
  const ids = async (query: string, type = "allP") =>
    (await runGql(query)).data[type].nodes.map((n: any) => n.id)

  it("reads the nodes of a type once for several shapes, with the same results", async () => {
    const scans = countScans()
    expect(await ids(`{ allP(sort: { n: DESC }, limit: 2) { nodes { id } } }`)).toEqual([
      "p-5",
      "p-4",
    ])
    expect(
      await ids(`{ allP(filter: { tag: { in: ["t1"] } }, sort: { date: DESC }) { nodes { id } } }`),
    ).toEqual(["p-5", "p-3", "p-1"])
    expect(await ids(`{ allP(filter: { tag: { eq: "t0" } }) { nodes { id } } }`)).toEqual([
      "p-0",
      "p-2",
      "p-4",
    ])
    const grace = await runGql(
      `{ allP(filter: { author: { name: { eq: "Grace" } } }, sort: { n: DESC }) { nodes { id body } } }`,
    )
    expect(grace.data.allP.nodes).toEqual([
      { id: "p-3", body: body(3) },
      { id: "p-0", body: body(0) },
    ])
    expect(grace.nodes).toEqual(["a1", "a2"])
    expect(scans.filter((t) => t === "P")).toEqual(["P"])
  })

  it("reads whole nodes where a filter or sort needs a large field", async () => {
    expect(await ids(`{ allP(filter: { body: { regex: "/ 4</" } }) { nodes { id } } }`)).toEqual([
      "p-4",
    ])
    expect(
      await ids(`{ allQ(sort: [{ body: DESC }, { n: ASC }], limit: 2) { nodes { id } } }`, "allQ"),
    ).toEqual(["q-2", "q-5"])
    // a resolver that reads another field of the node gets the whole node
    expect(
      await ids(`{ allQ(filter: { bodyLength: { lt: 100 } }) { nodes { id } } }`, "allQ"),
    ).toEqual(["q-2"])
  })

  it("keeps ids and links of nodes, however long", async () => {
    const { createNode } = actionsFor("src")
    const long = (n: number) => `${"x".repeat(1100)}-${n}`
    await createNode(node("P", long(1), { n: 51, tag: "long", body: body(51), author: "a1" }))
    await createNode(node("P", long(2), { n: 50, tag: "long", body: body(50), author: "a1" }))
    expect(await ids(`{ allP(sort: { n: DESC }, limit: 3) { nodes { id } } }`)).toEqual([
      long(1),
      long(2),
      "p-5",
    ])
    expect(await ids(`{ allP(filter: { tag: { eq: "long" } }) { nodes { id } } }`)).toEqual([
      long(1),
      long(2),
    ])
  })

  it("keeps the slim nodes of unchanged types across a cache clear that asks for it", async () => {
    expect(await ids(`{ allP(sort: { n: DESC }, limit: 1) { nodes { id } } }`)).toEqual(["p-5"])
    clearQueryEngineCaches({ keepSlimNodes: true })
    const scans = countScans()
    expect(await ids(`{ allP(sort: { n: ASC }, limit: 1) { nodes { id } } }`)).toEqual(["p-0"])
    expect(scans).toEqual([])
    clearQueryEngineCaches()
    expect(await ids(`{ allP(sort: { n: ASC }, limit: 1) { nodes { id } } }`)).toEqual(["p-0"])
    expect(scans).toEqual(["P"])
  })

  it("frees the memory of changed types for others, and tries again", async () => {
    const shapes = (type: string) => [
      `{ ${type}(sort: { n: DESC }, limit: 1) { nodes { id } } }`,
      `{ ${type}(sort: { n: ASC }, limit: 1) { nodes { id } } }`,
    ]
    // (room for the slim nodes of one of the two types, about 3 KB each)
    setSlimNodesBudget(5_000)
    try {
      for (const query of shapes("allP")) await runGql(query)
      const { createNode } = actionsFor("src")
      await createNode(node("P", "p-9", { n: 9, tag: "t1", body: body(9), author: "a1" }))
      // P changed: its slim nodes no longer count, Q gets the memory
      const scans = countScans()
      for (const query of shapes("allQ")) await runGql(query)
      expect(scans.filter((t) => t === "Q")).toEqual(["Q"])
    } finally {
      setSlimNodesBudget(128 * 1024 * 1024)
    }
  })

  it("returns slim nodes to queries that read none of their left-out fields", async () => {
    // (the slim nodes of P and Q)
    await runGql(
      `{ allP(sort: { n: DESC }) { nodes { id } } allQ(sort: { n: DESC }) { nodes { id } } }`,
    )
    const ds = getDataStore()
    const reads = vi.spyOn(ds, "getNode")
    try {
      const list = await runGql(`{ allP(sort: { n: ASC }, limit: 2) { nodes { id n tag } } }`)
      expect(list.data.allP.nodes).toEqual([
        { id: "p-0", n: 0, tag: "t0" },
        { id: "p-1", n: 1, tag: "t1" },
      ])
      expect(reads).not.toHaveBeenCalled()
      const withBody = await runGql(`{ allP(sort: { n: ASC }, limit: 1) { nodes { id body } } }`)
      expect(withBody.data.allP.nodes).toEqual([{ id: "p-0", body: body(0) }])
      expect(reads.mock.calls.map(([id]) => id)).toEqual(["p-0"])
      reads.mockClear()
      const q = await runGql(
        `{ allQ(sort: { n: ASC }, limit: 3) { nodes { id bodyLength keys copy } } }`,
      )
      const stored = getNode("q-0")!
      expect(q.data.allQ.nodes[0]).toEqual({
        id: "q-0",
        bodyLength: body(0).length,
        keys: Object.keys(stored),
        copy: `${body(0).length} changed`,
      })
      expect(q.data.allQ.nodes[2]).toMatchObject({ id: "q-2", bodyLength: 5 })
    } finally {
      reads.mockRestore()
    }
    // aggregations, fragments, edges and variables
    reads.mockClear()
    const agg = await runGql(
      `query($f: PFieldSelector!) {
        allP(sort: { n: ASC }) {
          distinct(field: $f)
          group(field: { tag: SELECT }) { fieldValue nodes { ...P } }
          edges { node { id } next { n } }
        }
      }
      fragment P on P { id author { name } }`,
      { f: { tag: "SELECT" } },
    )
    expect(agg.data.allP.distinct).toEqual(["t0", "t1"])
    expect(agg.data.allP.group.map((g: any) => [g.fieldValue, g.nodes.length])).toEqual([
      ["t0", 3],
      ["t1", 3],
    ])
    expect(agg.data.allP.group[0].nodes[0]).toEqual({ id: "p-0", author: { name: "Grace" } })
    expect(agg.data.allP.edges[0]).toEqual({ node: { id: "p-0" }, next: { n: 1 } })
    expect(reads.mock.calls.filter(([id]) => String(id).startsWith("p-"))).toEqual([])
    // an aggregation of a left-out field: whole nodes
    const bodies = await runGql(`{ allP(sort: { n: ASC }) { distinct(field: { body: SELECT }) } }`)
    expect(bodies.data.allP.distinct).toEqual([0, 1, 2, 3, 4, 5].map(body).sort())
    // left-out fields read in nested selections, through an alias or a fragment
    const nested = await runGql(
      `{ allP(sort: { n: ASC }, limit: 2) {
          group(field: { tag: SELECT }) { nodes { id text: body } }
          edges { next { ...Body } }
        }
      }
      fragment Body on P { body }`,
    )
    expect(nested.data.allP.group[0].nodes[0]).toEqual({ id: "p-0", text: body(0) })
    expect(nested.data.allP.edges[0].next).toEqual({ body: body(1) })
    // an aggregation of a field whose resolver reads a left-out field
    const lengths = await runGql(
      `{ allQ(sort: { n: ASC }) { distinct(field: { bodyLength: SELECT }) max(field: { bodyLength: SELECT }) } }`,
    )
    // (whole nodes: q-0's body is the one the copy resolver above changed in the store's cache)
    expect(lengths.data.allQ.max).toBe(body(5).length)
    expect(lengths.data.allQ.distinct).toEqual([String(body(5).length), "7"])
    // (the changed node below: its tag, read from the store's node)
    const tags = `{ allP(sort: { n: ASC }, limit: 1) { nodes { id tag } } }`
    // a changed node: the slim nodes are not current, the store's nodes are returned
    await actionsFor("src").createNode(
      node("P", "p-0", { n: 0, tag: "new", body: body(10), author: "a1" }),
    )
    const changed = await runGql(`{ allP(sort: { n: ASC }, limit: 1) { nodes { tag body } } }`)
    expect(changed.data.allP.nodes).toEqual([{ tag: "new", body: body(10) }])
    expect((await runGql(tags)).data.allP.nodes).toEqual([{ id: "p-0", tag: "new" }])
  })

  it("gives a resolver that wraps a connection's resolver whole nodes", async () => {
    // (createResolvers: the wrapper reads a field the query does not select)
    freshState([
      {
        name: "site",
        module: {
          createResolvers: ({ createResolvers }: any) =>
            createResolvers({
              Query: {
                allP: {
                  resolve: async (source: any, args: any, context: any, info: any) => {
                    const result = await info.originalResolver(source, args, context, info)
                    return {
                      ...result,
                      nodes: [...result.nodes].filter((n: any) => n.body.endsWith(" 1</p>")),
                    }
                  },
                },
              },
            }),
        },
      },
    ])
    actionsFor("site", "createSchemaCustomization").createTypes(
      `type P implements Node @dontInfer { n: Int, body: String }`,
    )
    const { createNode } = actionsFor("site")
    for (let i = 0; i < 6; i++) await createNode(node("P", `p-${i}`, { n: i, body: body(i) }))
    await buildSchema()
    await runGql(`{ allP(sort: { n: DESC }) { nodes { id } } }`)
    expect(await ids(`{ allP(sort: { n: ASC }) { nodes { id } } }`)).toEqual(["p-1"])
  })

  it("follows node changes, and scans per shape when over the memory budget", async () => {
    const byN = `{ allP(sort: { n: DESC }, limit: 1) { nodes { id } } }`
    expect(await ids(byN)).toEqual(["p-5"])
    const { createNode } = actionsFor("src")
    await createNode(node("P", "p-9", { n: 9, tag: "t1", body: body(9), author: "a1" }))
    expect(await ids(byN)).toEqual(["p-9"])
    expect(await ids(`{ allP(filter: { tag: { eq: "t1" } }) { nodes { id } } }`)).toEqual([
      "p-1",
      "p-3",
      "p-5",
      "p-9",
    ])
    setSlimNodesBudget(100)
    try {
      const scans = countScans()
      // (shapes no query used before: their views are not cached)
      expect(await ids(`{ allP(sort: { date: ASC }, limit: 1) { nodes { id } } }`)).toEqual(["p-0"])
      expect(await ids(`{ allP(filter: { tag: { in: ["t0"] } }) { nodes { id } } }`)).toEqual([
        "p-0",
        "p-2",
        "p-4",
      ])
      // (the slim set given up after its first node: its scan goes on for that shape's view, then
      // one scan for the other shape)
      expect(scans.filter((t) => t === "P").length).toBe(2)
    } finally {
      setSlimNodesBudget(128 * 1024 * 1024)
    }
  })
})

describe("slim node estimates", () => {
  // (V8 keeps strings of Latin-1 characters at one byte per character; Bun's estimate stays at two)
  it.skipIf(isBun)("count V8's one-byte strings at about their size", async () => {
    freshState()
    actionsFor("src", "createSchemaCustomization").createTypes(`
      type Latin implements Node @dontInfer { n: Int, m: Int, text: String }
      type Wide implements Node @dontInfer { n: Int, m: Int, text: String }
    `)
    const { createNode } = actionsFor("src")
    for (let i = 0; i < 8; i++) {
      await createNode(node("Latin", `l-${i}`, { n: i, m: -i, text: "a".repeat(900) }))
      await createNode(node("Wide", `w-${i}`, { n: i, m: -i, text: "\u8a9e".repeat(900) }))
    }
    await buildSchema()
    // (room for 8 slim nodes with 900 one-byte characters each, not for 8 with two-byte ones)
    setSlimNodesBudget(14_000)
    try {
      for (const type of ["Latin", "Wide"]) {
        const scans = countScans()
        for (const field of ["n", "m"])
          await runGql(`{ all${type}(sort: { ${field}: DESC }, limit: 1) { nodes { id } } }`)
        // (one scan for the slim nodes of both shapes, else one per shape)
        const count = scans.filter((t) => t === type).length
        if (type === "Latin") expect(count).toBe(1)
        else expect(count).toBeGreaterThan(1)
      }
    } finally {
      setSlimNodesBudget(128 * 1024 * 1024)
    }
  })
})

describe("slim sets given up during their scan", () => {
  it("decode no node twice: the scan goes on for its view", async () => {
    // (Latin-1 texts first, then CJK ones: the sample of the first nodes fits the budget, the
    // whole set does not – it is given up close to the end of its scan)
    freshState()
    actionsFor("src", "createSchemaCustomization").createTypes(
      `type Mixed implements Node @dontInfer { n: Int, text: String }`,
    )
    const { createNode } = actionsFor("src")
    for (let i = 0; i < 600; i++)
      await createNode(
        node("Mixed", `m-${i}`, { n: i, text: (i < 300 ? "a" : "\u8a9e").repeat(900) }),
      )
    await buildSchema()
    setSlimNodesBudget(1_000_000)
    try {
      const ds = getDataStore() as any
      let decoded = 0
      const iterate = ds.iterateNodesByType.bind(ds)
      ds.iterateNodesByType = function* (t: string) {
        for (const n of iterate(t)) {
          decoded++
          yield n
        }
      }
      const desc = await runGql(`{ allMixed(sort: { n: DESC }, limit: 2) { nodes { id } } }`)
      expect(desc.data.allMixed.nodes).toEqual([{ id: "m-599" }, { id: "m-598" }])
      expect(decoded).toBe(600)
      // (the type's other shapes: a scan each)
      const byText = await runGql(
        `{ allMixed(filter: { text: { regex: "/^a/" } }, sort: { n: DESC }, limit: 1) { totalCount nodes { id } } }`,
      )
      expect(byText.data.allMixed).toEqual({ totalCount: 300, nodes: [{ id: "m-299" }] })
      expect(decoded).toBe(1200)
    } finally {
      setSlimNodesBudget(128 * 1024 * 1024)
    }
  })
})

describe("slim nodes leave out large nested values", () => {
  // (rich text as JSON: no long string at the top level, about 7 KB per node)
  const blocks = (i: number) =>
    Array.from({ length: 40 }, (_, k) => ({
      type: "p",
      text: `block ${k} of ${i} ${"y".repeat(40)}`,
    }))
  beforeEach(async () => {
    freshState()
    actionsFor("src", "createSchemaCustomization").createTypes(
      `type RichBlock { type: String, text: String }
      type R implements Node @dontInfer { n: Int, title: String, content: [RichBlock] }`,
    )
    const { createNode } = actionsFor("src")
    for (let i = 0; i < 4; i++)
      await createNode(node("R", `r-${i}`, { n: i, title: `R ${i}`, content: blocks(i) }))
    await buildSchema()
  })

  it("reads the whole node only for queries that read such a value", async () => {
    await runGql(`{ allR(sort: { n: DESC }) { nodes { id } } }`)
    const reads = vi.spyOn(getDataStore(), "getNode")
    try {
      const list = await runGql(`{ allR(sort: { n: ASC }, limit: 2) { nodes { id title } } }`)
      expect(list.data.allR.nodes).toEqual([
        { id: "r-0", title: "R 0" },
        { id: "r-1", title: "R 1" },
      ])
      expect(reads).not.toHaveBeenCalled()
      const whole = await runGql(
        `{ allR(sort: { n: ASC }, limit: 1) { nodes { id content { text } } } }`,
      )
      expect(whole.data.allR.nodes[0].content).toEqual(blocks(0).map(({ text }) => ({ text })))
      expect(reads.mock.calls.map(([id]) => id)).toEqual(["r-0"])
    } finally {
      reads.mockRestore()
    }
  })
})
