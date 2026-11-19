import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { graphql } from "../src/node/gql"
import { freshState, actionsFor } from "./helpers"
import { buildSchema, createGraphQLContext } from "../src/node/schema"
import { getDataStore, setDataStore } from "../src/node/datastore"
import { clearQueryEngineCaches } from "../src/node/schema/query-engine"
import { QueryDependencies } from "../src/node/query/dependencies"
import { createContentDigest } from "../src/node/utils/content-digest"
import { SqliteDataStore } from "../../little-gatsby-datastore-sqlite/src/index"
import { LmdbDataStore } from "../../little-gatsby-datastore-lmdb/src/index"
import { LogFileDataStore } from "../src/node/datastore/logfile"

/**
 * The query engine's lazy path (node ids instead of node objects, used by the logfile store – the
 * default – and the sqlite and lmdb stores) has to return exactly what its eager path (node objects,
 * for custom stores that are not `lazy`) returns.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-lazy-"))
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

const POSTS = 1500
function node(type: string, id: string, data: Record<string, unknown>) {
  return {
    id,
    parent: null,
    children: [],
    internal: { type, contentDigest: createContentDigest(data) },
    ...data,
  }
}

type LazyStore = "sqlite" | "lmdb" | "logfile"
type Store = SqliteDataStore | LmdbDataStore | LogFileDataStore

function createLazyStore(store: LazyStore): Store {
  const name = `nodes-${Math.random()}`
  if (store === "lmdb")
    return new LmdbDataStore({ file: path.join(dir, `${name}.mdb`), cacheSize: 200 })
  if (store === "logfile")
    return new LogFileDataStore({ dir: path.join(dir, name), cacheSize: 200 })
  return new SqliteDataStore({ file: path.join(dir, `${name}.sqlite`), cacheSize: 200 })
}

/** the logfile store seen as a store that is not lazy (the query engine keeps node objects) */
function asEager(target: Store): Store {
  return new Proxy(target, {
    get: (t, key) => {
      if (key === "lazy") return false
      if (key === "getNodeIdsByType" || key === "getNodesByIds") return undefined
      const value = Reflect.get(t, key, t)
      return typeof value === "function" ? value.bind(t) : value
    },
  })
}

/** a fresh state with an empty store of this kind */
async function openStore(store: "eager" | LazyStore): Promise<Store> {
  freshState()
  let ds = createLazyStore(store === "eager" ? "logfile" : store)
  await ds.load()
  if (store === "eager") ds = asEager(ds)
  setDataStore(ds as any)
  clearQueryEngineCaches()
  return ds
}

async function setup(store: "eager" | LazyStore) {
  const ds: Store | undefined = await openStore(store)
  const { createNode } = actionsFor()
  await createNode(node("Author", "a1", { name: "Ada" }))
  await createNode(node("Author", "a2", { name: "Grace" }))
  for (let i = 0; i < POSTS; i++) {
    await createNode(
      node("Post", `p${i}`, {
        title: `Post ${i}`,
        slug: `/post-${i}/`,
        date: new Date(Date.UTC(2020, 0, 1) + ((i * 7919) % POSTS) * 86400000).toISOString(),
        tags: [`t${i % 5}`, `t${(i * 3) % 7}`],
        views: (i * 31) % 97,
        author___NODE: i % 3 === 0 ? "a2" : "a1",
      }),
    )
  }
  await ds?.ready()
  return { schema: await buildSchema(), ds }
}

const QUERIES: Array<[string, Record<string, unknown>?]> = [
  [
    `{ allPost(sort: { date: DESC }, skip: 20, limit: 20) { totalCount nodes { id title } pageInfo { currentPage pageCount hasNextPage hasPreviousPage itemCount perPage totalCount } } }`,
  ],
  [`{ allPost(sort: [{ views: ASC }, { title: DESC }], limit: 5) { nodes { id views } } }`],
  [
    `query($tag: String) { allPost(filter: { tags: { in: [$tag] } }, sort: { date: ASC }, limit: 10) { totalCount nodes { slug } } }`,
    { tag: "t3" },
  ],
  [
    `{ allPost(filter: { author: { name: { eq: "Grace" } } }, sort: { views: DESC }, limit: 7) { totalCount nodes { id author { name } } } }`,
  ],
  [
    `{ allPost(filter: { views: { gt: 90 }, title: { regex: "/1/" } }) { totalCount nodes { id } } }`,
  ],
  [`{ allPost { totalCount distinct(field: { tags: SELECT }) } }`],
  [`{ allPost(limit: 50) { group(field: { tags: SELECT }) { fieldValue totalCount } } }`],
  [`query($id: String!) { post(id: { eq: $id }) { title author { name } } }`, { id: "p777" }],
  [`{ post(slug: { eq: "/post-1234/" }) { id } }`],
  [`{ post(slug: { eq: "/nope/" }) { id } }`],
  // more than 1,000 nodes: resolved node by node
  [`{ allPost(sort: { date: ASC }) { nodes { id } edges { previous { id } next { id } } } }`],
  [`{ allAuthor { nodes { name } } }`],
]

async function runAll(schema: any) {
  const out: unknown[] = []
  for (const [query, variables] of QUERIES) {
    const dependencies = new QueryDependencies()
    const result = await graphql({
      schema,
      source: query,
      variableValues: variables,
      contextValue: createGraphQLContext("/page", dependencies),
    })
    if (result.errors) throw new Error(result.errors.map((e) => e.message).join("\n"))
    out.push({
      data: JSON.parse(JSON.stringify(result.data)),
      nodes: [...dependencies.nodes].sort(),
      connections: [...dependencies.connections].sort(),
    })
  }
  const { nodeModel } = createGraphQLContext("/x")
  const page = await nodeModel.findAll({
    type: "Post",
    query: { sort: { views: "DESC" }, skip: 3, limit: 4 },
  })
  out.push({ findAll: page.entries.map((n: any) => n.id), total: await page.totalCount() })
  out.push({
    findOne: (await nodeModel.findOne({ type: "Post", query: { filter: { views: { eq: 0 } } } }))
      ?.id,
  })
  return out
}

describe.each<LazyStore>(["logfile", "sqlite", "lmdb"])(
  "lazy datastore %s in the query engine",
  (lazyStore) => {
    it("returns the same results and dependencies as the eager path", async () => {
      const eager = await setup("eager")
      const expected = await runAll(eager.schema)
      await eager.ds!.close()
      const lazy = await setup(lazyStore)
      const calls = { ids: 0, batch: 0 }
      const ds = lazy.ds as any
      const idsByType = ds.getNodeIdsByType.bind(ds)
      const byIds = ds.getNodesByIds.bind(ds)
      ds.getNodeIdsByType = (t: string) => (calls.ids++, idsByType(t))
      ds.getNodesByIds = (ids: string[]) => (calls.batch++, byIds(ids))
      const actual = await runAll(lazy.schema)
      expect(actual).toEqual(expected)
      // the lazy path ran (ids, batched lookups)
      expect(calls.ids).toBeGreaterThan(0)
      expect(calls.batch).toBeGreaterThan(0)
      expect(ds.countNodes()).toBe(POSTS + 2)
      // ... with bounded memory: the store never cached more than its limit
      expect((lazy.ds as any).cache.size).toBeLessThanOrEqual(200)
      await lazy.ds!.close()
    })

    it("gives plugins in workers lazy node lists that load nodes only when read", async () => {
      const { ds } = await setup(lazyStore)
      const store = ds as any
      store.cache.clear()
      const datastore = await import("../src/node/datastore")
      // the main thread gets plain arrays (nodes are deleted there, lists end up in page context)
      const plain = datastore.getNodesByType("Post")
      expect(plain).toHaveLength(POSTS)
      expect(() => structuredClone(plain.slice(0, 1))).not.toThrow()
      store.cache.clear()
      // what query workers get
      const posts = datastore.lazyNodeList(store.getNodeIdsByType("Post"))
      expect(Array.isArray(posts)).toBe(true)
      expect(posts).toHaveLength(POSTS)
      // nothing loaded until an element is read, and reading does not fill the store's cache
      expect(posts[1234]!.title).toBe("Post 1234")
      expect(posts.find((p) => p.slug === "/post-7/")!.id).toBe("p7")
      expect(posts.filter((p) => (p.views as number) === 0).length).toBeGreaterThan(0)
      expect([...posts].map((p) => p.id).slice(0, 3)).toEqual(["p0", "p1", "p2"])
      expect(JSON.parse(JSON.stringify(posts.slice(0, 2))).map((p: any) => p.id)).toEqual([
        "p0",
        "p1",
      ])
      expect(store.cache.size).toBe(0)
      // console.log shows the nodes (not empty slots of the proxy's target)
      const { inspect } = await import("node:util")
      expect(inspect(datastore.lazyNodeList(["p0", "p1"]), { depth: 0 })).toMatch(
        /\[ \[Object\], \[Object\] \]/,
      )
      await ds!.close()
    })

    it("touches unchanged nodes and pages without loading them", async () => {
      const { ds } = await setup(lazyStore)
      const store = ds as any
      let loads = 0
      const getNode = store.getNode.bind(store)
      store.getNode = (id: string) => (loads++, getNode(id))
      const component = path.join(dir, "page.tsx")
      fs.writeFileSync(component, "export default () => null")
      const { createPage } = actionsFor("pages", "createPages")
      createPage({ path: "/a/", component, context: { x: 1 } })
      loads = 0
      // the same nodes and pages again (a warm build sourcing unchanged data)
      const { createNode } = actionsFor()
      await createNode(node("Author", "a1", { name: "Ada" }))
      for (let i = 0; i < 50; i++)
        await createNode(
          node("Author", `a${i % 2 ? 2 : 1}`, i % 2 ? { name: "Grace" } : { name: "Ada" }),
        )
      createPage({ path: "/a/", component, context: { x: 1 } })
      expect(loads).toBe(0)
      // changed: loaded and replaced
      await createNode(node("Author", "a1", { name: "Ada Lovelace" }))
      createPage({ path: "/a/", component, context: { x: 2 } })
      expect(loads).toBeGreaterThan(0)
      expect(getNode("a1").name).toBe("Ada Lovelace")
      expect(getNode("SitePage /a/").pageContext).toEqual({ x: 2 })
      await ds!.close()
    })

    it("keeps id lists, indexes and projections of a type while pages are created", async () => {
      const { ds, schema } = await setup(lazyStore)
      const store = ds as any
      const component = path.join(dir, "page.tsx")
      fs.writeFileSync(component, "export default () => null")
      const { createPage } = actionsFor("pages", "createPages")
      const queries = [
        `query($v: Int) { allPost(filter: { views: { gt: $v } }, sort: { date: DESC }, limit: 3) { totalCount nodes { id } } }`,
        `query($slug: String) { allPost(filter: { slug: { eq: $slug } }) { nodes { id } } }`,
      ]
      const runQueries = async (i: number) => {
        const out: unknown[] = []
        for (const source of queries) {
          const result = await graphql({
            schema,
            source,
            variableValues: { v: 50 + i, slug: `/post-${i}/` },
            contextValue: createGraphQLContext("/page"),
          })
          out.push(result.errors ?? result.data)
        }
        return out
      }
      await runQueries(0)
      const scans: string[] = []
      const iterate = store.iterateNodesByType.bind(store)
      store.iterateNodesByType = (t: string) => (scans.push(t), iterate(t))
      // createPages: a query (with other values) per page, each followed by createPage
      const results: unknown[] = []
      for (let i = 1; i < 20; i++) {
        results.push(await runQueries(i))
        createPage({ path: `/p${i}/`, component, context: { i } })
      }
      expect(scans).toEqual([])
      // the same results as a fresh engine
      clearQueryEngineCaches()
      for (let i = 1; i < 20; i++) {
        clearQueryEngineCaches()
        expect(await runQueries(i)).toEqual(results[i - 1])
      }
      await ds!.close()
    })

    it("lists the ids of a type once per change of the type", async () => {
      const { ds, schema } = await setup(lazyStore)
      const store = ds as any
      let lists = 0
      const idsByType = store.getNodeIdsByType.bind(store)
      store.getNodeIdsByType = (t: string) => (t === "Post" && lists++, idsByType(t))
      const count = async () => {
        const result = await graphql({
          schema,
          source: `{ allPost { totalCount } allAuthor { totalCount } }`,
          contextValue: createGraphQLContext("/page"),
        })
        return (result.data as any).allPost.totalCount
      }
      for (let i = 0; i < 5; i++) expect(await count()).toBe(POSTS)
      expect(lists).toBe(1)
      await actionsFor().createNode(node("Author", "a3", { name: "Lin" }))
      expect(await count()).toBe(POSTS)
      expect(lists).toBe(1)
      await actionsFor().createNode(node("Post", "p-new", { title: "new" }))
      for (let i = 0; i < 5; i++) expect(await count()).toBe(POSTS + 1)
      expect(lists).toBe(2)
      await ds!.close()
    })

    it("filters `in` lists from the projections of all nodes, without loading candidates", async () => {
      const { ds, schema } = await setup(lazyStore)
      const store = ds as any
      const loaded = new Set<string>()
      let scans = 0
      const byIds = store.getNodesByIds.bind(store)
      store.getNodesByIds = (ids: string[], o?: object) => (
        ids.forEach((id) => loaded.add(id)),
        byIds(ids, o)
      )
      const getNode = store.getNode.bind(store)
      store.getNode = (id: string) => (loaded.add(id), getNode(id))
      const iterate = store.iterateNodesByType.bind(store)
      store.iterateNodesByType = (t: string) => (t === "Post" && scans++, iterate(t))
      const source = `query($tags: [String]) { allPost(filter: { tags: { in: $tags } }, sort: { date: DESC }, limit: 2) { totalCount nodes { id } } }`
      const counts: number[] = []
      for (const tags of [["t0"], ["t1", "t6"], ["t2"], ["t3", "t4"]]) {
        const result = await graphql({
          schema,
          source,
          variableValues: { tags },
          contextValue: createGraphQLContext("/page"),
        })
        counts.push((result.data as any).allPost.totalCount)
      }
      // (a tag's posts used to be loaded one by one after a scan for the index, for every tag)
      expect(scans).toBe(1)
      // (only the returned nodes)
      expect(loaded.size).toBeLessThanOrEqual(4 * 2)
      expect(Math.min(...counts)).toBeGreaterThan(200)
      await ds!.close()
    })
  },
)

describe("indexed `in` filters", () => {
  async function setupIn(kind: "eager" | LazyStore) {
    const ds = await openStore(kind)
    const { createNode } = actionsFor()
    const { createNodeField } = actionsFor("fields", "onCreateNode")
    // (A5 has no Author node)
    for (let a = 0; a < 5; a++) await createNode(node("Author", `a${a}`, { name: `A${a}` }))
    for (let i = 0; i < 200; i++) {
      const data: Record<string, unknown> = {
        tags: [`t${i % 5}`, `t${(i * 3) % 7}`],
        n: i % 13,
        authorName: `A${i % 6}`,
      }
      if (i % 9) data.cat = `c${i % 4}`
      // interleaved with the other type of the interface: positions span both types
      await createNode(node(i % 4 === 3 ? "Note" : "Post", `p${i}`, data))
      createNodeField({ node: getDataStore().getNode(`p${i}`)!, name: "slug", value: `/p${i}/` })
    }
    await createNode(node("Hub", "hub", { slugs: ["/p5/", "/p5/", "/nope/", "/p1/", "/p150/"] }))
    actionsFor("default-site-plugin", "createSchemaCustomization").createTypes(`
      interface Entry implements Node { id: ID! tags: [String] n: Int cat: String }
      type Post implements Node & Entry {
        tags: [String]
        n: Int
        cat: String
        author: Author @link(by: "name", from: "authorName")
      }
      type Note implements Node & Entry { tags: [String] n: Int cat: String }
      type Hub implements Node { posts: [Post] @link(by: "fields.slug", from: "slugs") }
    `)
    return { schema: await buildSchema(), ds }
  }
  // [query, values]: also run with 1,000 more values that match nothing (not indexed)
  const QUERIES: Array<[string, unknown[]]> = [
    [
      `query($v: [String]) { allPost(filter: { tags: { in: $v } }) { nodes { id } } }`,
      ["t1", "t1", "t3"],
    ],
    [
      `query($v: [String]) { allPost(filter: { tags: { in: $v } }, sort: { n: ASC }) { nodes { id n } } }`,
      ["t1", "t2"],
    ],
    [`query($v: [String]) { allPost(filter: { cat: { in: $v } }) { nodes { id } } }`, ["c1", null]],
    [
      `query($v: [String]) { allPost(filter: { cat: { eq: "c2" }, tags: { in: $v } }) { nodes { id } } }`,
      ["t0", "t4"],
    ],
    [`query($v: [String]) { allPost(filter: { tags: { in: $v } }) { totalCount } }`, []],
    [
      `query($v: [Int]) { allPost(filter: { n: { in: $v } }, sort: { cat: DESC }) { nodes { id } } }`,
      [3, 12, 3],
    ],
    [
      `query($v: [String]) { allEntry(filter: { tags: { in: $v } }) { nodes { id } } }`,
      ["t2", "t5"],
    ],
    [
      `query($v: [String]) { allEntry(filter: { tags: { in: $v } }, limit: 3, skip: 2) { nodes { id } } }`,
      ["t2", "t5", "t6"],
    ],
    [
      `query($v: [String]) { allPost(filter: { fields: { slug: { in: $v } } }) { nodes { id } } }`,
      ["/p6/", "/p1/", "/p6/", "/x/"],
    ],
    [`query($v: [String]) { post(tags: { in: $v }) { id } }`, ["t4", "t6"]],
    // with resolvers (reading other nodes) to filter or sort: the dependencies of all nodes
    [
      `query($v: [String]) { allPost(filter: { fields: { slug: { in: $v } }, author: { name: { ne: "A1" } } }) { nodes { id } } }`,
      ["/p6/", "/p8/", "/p1/"],
    ],
    [
      `query($v: [String]) { allPost(filter: { fields: { slug: { in: $v } } }, sort: { author: { name: DESC } }) { nodes { id } } }`,
      ["/p2/", "/p9/"],
    ],
    [
      `query($v: [String]) { post(tags: { in: $v }, author: { name: { eq: "A2" } }) { id } }`,
      ["nope"],
    ],
  ]
  const pad = (values: unknown[]) => [
    ...values,
    ...Array.from({ length: 1000 }, (_, i) => (typeof values[0] === "number" ? -1 - i : `zz${i}`)),
  ]
  const plain = (value: unknown) => JSON.parse(JSON.stringify(value))

  async function runIn(schema: any) {
    const out: unknown[] = []
    for (const [query, values] of QUERIES) {
      const results = []
      for (const v of [values, pad(values)]) {
        const dependencies = new QueryDependencies()
        const result = await graphql({
          schema,
          source: query,
          variableValues: { v },
          contextValue: createGraphQLContext("/page", dependencies),
        })
        if (result.errors) throw new Error(result.errors.map((e) => e.message).join("\n"))
        results.push(
          plain({
            data: result.data,
            nodes: [...dependencies.nodes].sort(),
            connections: [...dependencies.connections].sort(),
          }),
        )
      }
      // indexed and scanned alike
      expect(results[0]).toEqual(results[1])
      out.push(results[0])
    }
    const linked = await graphql({
      schema,
      source: `{ hub { posts { id } } }`,
      contextValue: createGraphQLContext("/page"),
    })
    out.push(plain(linked.data))
    return out
  }

  it.each<LazyStore>(["logfile", "sqlite", "lmdb"])(
    "return what the eager path returns (%s)",
    async (lazyStore) => {
      const eager = await setupIn("eager")
      const expected = await runIn(eager.schema)
      await eager.ds.close()
      expect((expected[1] as any).data.allPost.nodes.length).toBeGreaterThan(50)
      expect((expected[4] as any).data.allPost.totalCount).toBe(0)
      expect(expected.at(-1)).toEqual({
        hub: { posts: [{ id: "p5" }, { id: "p5" }, { id: "p1" }, { id: "p150" }] },
      })
      const lazy = await setupIn(lazyStore)
      expect(await runIn(lazy.schema)).toEqual(expected)
      await lazy.ds.close()
    },
  )
})

describe("result cache keys", () => {
  for (const kind of ["eager", "logfile", "sqlite", "lmdb"] as const) {
    it(`tell apart filter values that JSON writes alike (${kind})`, async () => {
      const ds = await openStore(kind)
      const { createNode } = actionsFor()
      for (let i = 0; i < 100; i++) {
        const day = String(1 + (i % 28)).padStart(2, "0")
        const data: Record<string, unknown> = { cat: "c1", title: `${i % 2 ? "A" : "B"}${i}` }
        data.date = `2020-01-${day}`
        if (i % 4) data.n = i
        await createNode(node("Post", `p${i}`, data))
      }
      await buildSchema()
      const { nodeModel } = createGraphQLContext("/x")
      const ids = async (filter: Record<string, unknown>) => {
        const { entries } = await nodeModel.findAll({ type: "Post", query: { filter } })
        return Array.from(entries as Iterable<any>, (n) => n.id as string)
      }
      // (nodeModel callers may pass these; the `cat` bucket is large enough to cache results)
      const cat = { eq: "c1" }
      const PAIRS: Array<[Record<string, unknown>, Record<string, unknown>, number]> = [
        [{ cat, title: { regex: /^A/ } }, { cat, title: { regex: /^B/ } }, 50],
        [
          { cat, date: { gte: new Date("2020-01-05") } },
          { cat, date: { gte: "2020-01-05T00:00:00.000Z" } },
          80,
        ],
        [{ cat, n: { ne: NaN } }, { cat, n: { ne: null } }, 75],
        [{ cat, n: { lt: Infinity } }, { cat, n: { lt: null } }, 0],
        [{ cat, n: { in: [undefined] } }, { cat, n: { in: [null] } }, 25],
      ]
      for (const [first, second, count] of PAIRS) {
        await ids(first)
        const warm = await ids(second)
        expect(warm).toHaveLength(count)
        clearQueryEngineCaches()
        expect(warm).toEqual(await ids(second))
      }
      // (JSON cannot write a bigint at all)
      expect(await ids({ cat, n: { lt: 10n } })).toEqual(["p1", "p2", "p3", "p5", "p6", "p7", "p9"])
      await ds.close()
    })
  }
})
