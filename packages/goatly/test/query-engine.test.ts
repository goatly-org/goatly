import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest"
import { graphql } from "../src/node/gql"
import { freshState, actionsFor, onTypeScan } from "./helpers"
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
import { fieldSelectorToPath, getValueAt, normalizeSort } from "../src/node/engine/materialize"
import {
  clearEngineCaches,
  engineMemorySize,
  onEngineLoad,
  releaseEngine,
} from "../src/node/engine"
import { engineLoadAheadBytes } from "../src/node/utils/memory"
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
/**
 * The query engine (Rust, @goatly/wasm) with the semantics of goatly's former JS engine: filters,
 * sorts, caches per node type, and what resolvers and callers see.
 */

/** the ids of the nodes of `nodes` (type Q) a filter matches, by nodeModel.findAll */
const run = async (filter: any) =>
  (await createGraphQLContext("/").nodeModel.findAll({ type: "Q", query: { filter } })).entries.map(
    (n: any) => n.id,
  )

describe("filters", () => {
  beforeEach(async () => {
    freshState()
    const { createNode } = actionsFor("src")
    for (const { id, ...data } of nodes) await createNode(node("Q", id, data))
    await buildSchema()
  })
  it("supports all Gatsby operators", async () => {
    expect(await run({ title: { eq: "Beta" } })).toEqual(["2"])
    expect(await run({ title: { ne: "Beta" } })).toEqual(["1", "3"])
    expect(await run({ n: { gt: 1, lte: 10 } })).toEqual(["2", "3"])
    expect(await run({ n: { in: [1, 10] } })).toEqual(["1", "3"])
    expect(await run({ n: { nin: [1, 10] } })).toEqual(["2"])
    expect(await run({ title: { regex: "/^(a|g)/i" } })).toEqual(["1", "3"])
    expect(await run({ title: { glob: "*ta" } })).toEqual(["2"])
  })
  it("matches array fields element-wise", async () => {
    expect(await run({ tags: { eq: "a" } })).toEqual(["1"])
    expect(await run({ tags: { in: ["b", "c"] } })).toEqual(["1", "2"])
    expect(await run({ tags: { nin: ["a"] } })).toEqual(["2", "3"])
  })
  it("handles nested objects, null checks and elemMatch", async () => {
    expect(await run({ meta: { draft: { eq: true } } })).toEqual(["2"])
    expect(await run({ meta: { draft: { ne: true } } })).toEqual(["1", "3"])
    expect(await run({ meta: { draft: { eq: null } } })).toEqual(["3"])
    expect(await run({ list: { elemMatch: { k: { eq: "y" } } } })).toEqual(["1"])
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
  onTypeScan(ds, (t) => scans.push(t))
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

describe("reports while the engine loads a type (onEngineLoad)", () => {
  beforeEach(async () => {
    freshState()
    const { createNode } = actionsFor("src")
    for (let i = 0; i < 4500; i++) await createNode(node("Big", `big-${i}`, { n: i }))
    for (let i = 0; i < 1500; i++) await createNode(node("Small", `small-${i}`, { n: i }))
    await buildSchema()
  })
  afterEach(() => onEngineLoad(undefined))
  const last = (type: string) =>
    runGql(`{ all${type}(sort: { n: DESC }, limit: 1) { nodes { id } } }`).then(
      (r) => r.data[`all${type}`].nodes[0].id,
    )

  it("every 2000 nodes: what the load will still take, and 0 once it is done", async () => {
    const reports: number[] = []
    onEngineLoad((aheadBytes) => reports.push(aheadBytes))
    expect(await last("Big")).toBe("big-4499")
    // (after 2000 and 4000 of 4500 nodes, and at the end)
    expect(reports).toHaveLength(3)
    for (const aheadBytes of reports) expect(aheadBytes).toBeGreaterThanOrEqual(0)
    expect(reports[2]).toBe(0)
    // (a type that is loaded is not read again)
    expect(await last("Big")).toBe("big-4499")
    expect(reports).toHaveLength(3)
    // a type of fewer nodes than a report's distance: nothing to tell
    expect(await last("Small")).toBe("small-1499")
    expect(reports).toHaveLength(3)
    // no listener: the nodes are read as they are
    onEngineLoad(undefined)
    clearEngineCaches()
    expect(await last("Big")).toBe("big-4499")
    expect(reports).toHaveLength(3)
  })

  it("ends with 0 when the store fails while the type loads", async () => {
    const target = getDataStore()
    const failing = new Proxy(target, {
      get: (t, key) => {
        const value = Reflect.get(t, key, t)
        if (key !== "iterateNodesByType" && key !== "iterateRawNodesByType")
          return typeof value === "function" ? value.bind(t) : value
        if (typeof value !== "function") return value
        return function* (type: string) {
          let n = 0
          for (const item of value.call(t, type)) {
            if (type === "Big" && n++ === 2500) throw new Error("the store failed")
            yield item
          }
        }
      },
    })
    setDataStore(failing)
    const reports: number[] = []
    onEngineLoad((aheadBytes) => reports.push(aheadBytes))
    await expect(last("Big")).rejects.toThrow(/the store failed/)
    // (after 2000 nodes, and the end of the load)
    expect(reports).toHaveLength(2)
    expect(reports[1]).toBe(0)
    // the engine works on: with the store as it is, the type loads
    setDataStore(target)
    clearEngineCaches()
    expect(await last("Big")).toBe("big-4499")
    expect(reports.at(-1)).toBe(0)
  })
})

describe("what a load reports is the projection of what it will still take (onEngineLoad)", () => {
  beforeEach(async () => {
    freshState()
    // (a new engine: the memory of one that held these nodes before would not grow for them)
    releaseEngine()
    const { createNode } = actionsFor("src")
    for (let i = 0; i < 6000; i++) await createNode(node("First", `first-${i}`, { n: i }))
    // (nodes of 3.2 KB: their type takes more than the step the engine's memory grows by)
    for (let i = 0; i < 4500; i++) {
      const text = (k: number) => `${i}-${k}-`.padEnd(400, "abcdefghij")
      const fields = Object.fromEntries(Array.from({ length: 8 }, (_, k) => [`t${k}`, text(k)]))
      await createNode(node("Wide", `wide-${i}`, { n: i, ...fields }))
    }
    await buildSchema()
  })
  afterEach(() => onEngineLoad(undefined))
  const last = (type: string) =>
    runGql(`{ all${type}(sort: { n: DESC }, limit: 1) { nodes { id } } }`).then(
      (r) => r.data[`all${type}`].nodes[0].id,
    )
  /**
   * loads a second type into an engine that holds one already: the engine's memory before, and
   * with every report what it told and the memory then (the listener may read that, see
   * onEngineLoad)
   */
  const loadWide = async () => {
    expect(await last("First")).toBe("first-5999")
    const before = engineMemorySize()
    const reports: Array<{ aheadBytes: number; now: number }> = []
    onEngineLoad((aheadBytes) => reports.push({ aheadBytes, now: engineMemorySize() }))
    expect(await last("Wide")).toBe("wide-4499")
    return { before, reports }
  }
  /** what the reports have to be: the projection after 2000 and 4000 of 4500 nodes, then 0 */
  const projected = ({ before, reports }: Awaited<ReturnType<typeof loadWide>>) => [
    engineLoadAheadBytes({ before, now: reports[0]!.now, read: 2000, total: 4500 }),
    engineLoadAheadBytes({ before, now: reports[1]!.now, read: 4000, total: 4500 }),
    0,
  ]

  it("by the memory this type took so far and the nodes it has – not by what the engine held before", async () => {
    const load = await loadWide()
    expect(load.before).toBeGreaterThan(0)
    expect(load.reports).toHaveLength(3)
    expect(load.reports.map((r) => r.aheadBytes)).toEqual(projected(load))
    // (2500 of these nodes are still to come after the first report: megabytes)
    expect(load.reports[0]!.aheadBytes).toBeGreaterThan(1024 * 1024)
  })

  it("also when the store hands out decoded nodes only", async () => {
    const target = getDataStore()
    setDataStore(
      new Proxy(target, {
        get: (t, key) => {
          if (key === "iterateRawNodesByType") return undefined
          const value = Reflect.get(t, key, t)
          return typeof value === "function" ? value.bind(t) : value
        },
      }),
    )
    const load = await loadWide()
    expect(load.reports).toHaveLength(3)
    expect(load.reports.map((r) => r.aheadBytes)).toEqual(projected(load))
    expect(load.reports[0]!.aheadBytes).toBeGreaterThan(1024 * 1024)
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

describe("queries on large nodes (one load per type for all filter and sort shapes)", () => {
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
    // (the engine loads P once and resolves the link filter's values itself)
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

  it("loads a type once, and again after a cache clear", async () => {
    expect(await ids(`{ allP(sort: { n: DESC }, limit: 1) { nodes { id } } }`)).toEqual(["p-5"])
    const scans = countScans()
    expect(await ids(`{ allP(sort: { n: ASC }, limit: 1) { nodes { id } } }`)).toEqual(["p-0"])
    expect(scans).toEqual([])
    clearEngineCaches()
    expect(await ids(`{ allP(sort: { n: ASC }, limit: 1) { nodes { id } } }`)).toEqual(["p-0"])
    expect(scans).toEqual(["P"])
  })

  it("returns whole nodes, whatever fields a query reads", async () => {
    // (the slim nodes of P and Q)
    await runGql(
      `{ allP(sort: { n: DESC }) { nodes { id } } allQ(sort: { n: DESC }) { nodes { id } } }`,
    )
    {
      const list = await runGql(`{ allP(sort: { n: ASC }, limit: 2) { nodes { id n tag } } }`)
      expect(list.data.allP.nodes).toEqual([
        { id: "p-0", n: 0, tag: "t0" },
        { id: "p-1", n: 1, tag: "t1" },
      ])
      const withBody = await runGql(`{ allP(sort: { n: ASC }, limit: 1) { nodes { id body } } }`)
      expect(withBody.data.allP.nodes).toEqual([{ id: "p-0", body: body(0) }])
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
    }
    // aggregations, fragments, edges and variables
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

  it("follows node changes", async () => {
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
  })
})

describe("large nested values", () => {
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

  it("are returned whole", async () => {
    await runGql(`{ allR(sort: { n: DESC }) { nodes { id } } }`)
    const list = await runGql(`{ allR(sort: { n: ASC }, limit: 2) { nodes { id title } } }`)
    expect(list.data.allR.nodes).toEqual([
      { id: "r-0", title: "R 0" },
      { id: "r-1", title: "R 1" },
    ])
    const whole = await runGql(
      `{ allR(sort: { n: ASC }, limit: 1) { nodes { id content { text } } } }`,
    )
    expect(whole.data.allR.nodes[0].content).toEqual(blocks(0).map(({ text }) => ({ text })))
  })
})
