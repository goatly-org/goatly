import { randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { graphql } from "../src/node/gql"
import { freshState, actionsFor, onTypeScan } from "./helpers"
import { buildSchema, createGraphQLContext } from "../src/node/schema"
import { getDataStore, getNode as readNode, setDataStore } from "../src/node/datastore"
import { clearEngineCaches } from "../src/node/engine"
import { emitter, getNodeChanges } from "../src/node/redux"
import { nodeDigest } from "../src/node/build/incremental"
import { runGraphQL } from "../src/node/query/graphql-runner"
import { QueryDependencies } from "../src/node/query/dependencies"
import { createContentDigest } from "../src/node/utils/content-digest"
import { SqliteDataStore } from "../../goatly-datastore-sqlite/src/index"
import { LogFileDataStore } from "../src/node/datastore/logfile"
import { readSitePageNodes } from "../src/node/site-page-nodes"

/**
 * The query engine's lazy path (node ids instead of node objects, used by the logfile store – the
 * default – and the sqlite store) has to return exactly what its eager path (node objects,
 * for custom stores that are not `lazy`) returns.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-lazy-"))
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

type LazyStore = "sqlite" | "logfile"
type Store = SqliteDataStore | LogFileDataStore

function createLazyStore(store: LazyStore): Store {
  const name = `nodes-${Math.random()}`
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
  clearEngineCaches()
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
        // (first: the first `eq` of a filter by it and a slug is the one with many matches)
        lang: i % 2 ? "en" : "de",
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
  // one value of a page in a filter of almost all nodes ("more posts"): in the sort's order
  [
    `query($id: String!) { allPost(filter: { id: { ne: $id } }, sort: { date: DESC }, limit: 3) { totalCount nodes { id } } }`,
    { id: "p3" },
  ],
  [
    `query($id: String!) { allPost(filter: { id: { ne: $id } }, sort: { date: DESC }, limit: 3) { totalCount nodes { id } } }`,
    { id: "p1000" },
  ],
  [
    `{ allPost(filter: { lang: { eq: "de" }, id: { ne: "p2" } }, sort: [{ views: ASC }, { title: DESC }], limit: 4) { totalCount nodes { id } } }`,
  ],
  // an `eq` with many matches, and one with few next to it (the slug)
  [
    `{ allPost(filter: { lang: { eq: "en" } }, sort: { date: DESC }, limit: 5) { totalCount nodes { id } } }`,
  ],
  [`{ post(lang: { eq: "en" }, slug: { eq: "/post-1235/" }) { id slug } }`],
  [`{ post(lang: { eq: "de" }, slug: { eq: "/post-1235/" }) { id } }`],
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

describe.each<LazyStore>(["logfile", "sqlite"])(
  "lazy datastore %s in the query engine",
  (lazyStore) => {
    it("returns the same results and dependencies as the eager path", async () => {
      const eager = await setup("eager")
      const expected = await runAll(eager.schema)
      await eager.ds!.close()
      const lazy = await setup(lazyStore)
      const calls = { loads: 0, batch: 0 }
      const ds = lazy.ds as any
      const byIds = ds.getNodesByIds.bind(ds)
      onTypeScan(ds, () => calls.loads++)
      ds.getNodesByIds = (ids: string[]) => (calls.batch++, byIds(ids))
      const actual = await runAll(lazy.schema)
      expect(actual).toEqual(expected)
      // the engine loaded the types from the store, results were looked up in batches
      expect(calls.loads).toBeGreaterThan(0)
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

    // SitePage nodes not read (createPage creates none), or read (createPage creates them)
    it.each(["lazy", "read"])(
      "touches unchanged nodes and pages without loading them (SitePage nodes %s)",
      async (sitePages) => {
        const { ds } = await setup(lazyStore)
        const store = ds as any
        if (sitePages === "read") readSitePageNodes("a test")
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
        expect(store.getNodeIdsByType("SitePage")).toEqual(
          sitePages === "read" ? ["SitePage /a/"] : [],
        )
        // (created when read, like a plugin reads them)
        expect(readNode("SitePage /a/")!.pageContext).toEqual({ x: 2 })
        await ds!.close()
      },
    )

    it.each(["lazy", "read"])(
      "keeps id lists, indexes and projections of a type while pages are created (SitePage nodes %s)",
      async (sitePages) => {
        const { ds, schema } = await setup(lazyStore)
        const store = ds as any
        if (sitePages === "read") readSitePageNodes("a test")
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
        onTypeScan(store, (t) => scans.push(t))
        // createPages: a query (with other values) per page, each followed by createPage
        const results: unknown[] = []
        for (let i = 1; i < 20; i++) {
          results.push(await runQueries(i))
          createPage({ path: `/p${i}/`, component, context: { i } })
        }
        expect(scans).toEqual([])
        // the same results as a fresh engine
        clearEngineCaches()
        for (let i = 1; i < 20; i++) {
          clearEngineCaches()
          expect(await runQueries(i)).toEqual(results[i - 1])
        }
        await ds!.close()
      },
    )

    it("gives the engine its encoded records: no node is decoded in JS", async () => {
      const { ds, schema } = await setup(lazyStore)
      const store = ds as any
      let decoded = 0
      for (const method of ["getNode", "getNodesByIds", "iterateNodesByType"]) {
        const original = store[method].bind(store)
        store[method] = (...args: unknown[]) => {
          if (method !== "getNodesByIds") decoded++
          return original(...args)
        }
      }
      const result = await runGraphQL(
        `{ allPost(sort: { views: DESC }, limit: 3) { totalCount nodes { id title } }
           post(id: { eq: "p-1" }) { title } }`,
        {},
        "/page",
        new QueryDependencies(),
        { json: true },
      )
      expect(result.errors).toBeUndefined()
      expect(JSON.parse(result.json!).allPost.totalCount).toBe(POSTS)
      expect(decoded).toBe(0)
      void schema
      await ds!.close()
    })

    it("loads the nodes of a type once per change of the type", async () => {
      const { ds, schema } = await setup(lazyStore)
      const store = ds as any
      let lists = 0
      onTypeScan(store, (t) => t === "Post" && lists++)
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

    it("fails the query when a node read fails, and keeps none of what it read", async () => {
      const { ds, schema } = await setup(lazyStore)
      const store = ds as any
      // (the read fails after 1000 posts, once)
      let failing = true
      for (const method of ["iterateNodesByType", "iterateRawNodesByType"]) {
        const original = store[method]?.bind(store)
        if (!original) continue
        store[method] = function* (t: string) {
          let n = 0
          for (const x of original(t)) {
            if (t === "Post" && failing && ++n > 1000) {
              failing = false
              throw new Error("disk read failed")
            }
            yield x
          }
        }
      }
      const count = () =>
        graphql({
          schema,
          source: `{ allPost { totalCount } }`,
          contextValue: createGraphQLContext("/page"),
        })
      const failed = await count()
      expect(failed.errors?.map((e) => e.message)).toEqual(["disk read failed"])
      expect((await count()).data).toEqual({ allPost: { totalCount: POSTS } })
      // (a regex that doesn't compile fails the query, as it did in JS)
      const bad = await graphql({
        schema,
        source: `{ allPost(filter: { title: { regex: "/(/" } }) { totalCount } }`,
        contextValue: createGraphQLContext("/page"),
      })
      expect(bad.errors?.[0]?.message).toMatch(/Invalid regular expression/)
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
      onTypeScan(store, (t) => t === "Post" && scans++)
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

    it("filters an `eq` with many matches like an `in`, without loading them", async () => {
      const { ds, schema } = await setup(lazyStore)
      const store = ds as any
      const loaded = new Set<string>()
      const byIds = store.getNodesByIds.bind(store)
      store.getNodesByIds = (ids: string[], o?: object) => (
        ids.forEach((id) => loaded.add(id)),
        byIds(ids, o)
      )
      const getNode = store.getNode.bind(store)
      store.getNode = (id: string) => (loaded.add(id), getNode(id))
      const run = async (lang: string, id: string) => {
        const result = await graphql({
          schema,
          source: `query($lang: String, $id: String) { allPost(filter: { lang: { eq: $lang }, id: { ne: $id } }, sort: { date: DESC }, limit: 2) { totalCount nodes { id } } }`,
          variableValues: { lang, id },
          contextValue: createGraphQLContext("/page"),
        })
        return (result.data as any).allPost.totalCount
      }
      // (750 posts per language: their nodes used to be loaded for every page)
      expect(await run("en", "p1")).toBe(POSTS / 2 - 1)
      expect(await run("de", "p1")).toBe(POSTS / 2)
      expect(await run("en", "p3")).toBe(POSTS / 2 - 1)
      expect(loaded.size).toBeLessThanOrEqual(3 * 2)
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

  it.each<LazyStore>(["logfile", "sqlite"])(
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
  for (const kind of ["eager", "logfile", "sqlite"] as const) {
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
        clearEngineCaches()
        expect(warm).toEqual(await ids(second))
      }
      // (JSON cannot write a bigint at all)
      expect(await ids({ cat, n: { lt: 10n } })).toEqual(["p1", "p2", "p3", "p5", "p6", "p7", "p9"])
      await ds.close()
    })
  }
})

describe.each<LazyStore>(["logfile", "sqlite"])("parents of many children (%s)", (kind) => {
  const storeIn = (name: string): Store =>
    kind === "logfile"
      ? new LogFileDataStore({ dir: path.join(dir, name), cacheSize: 50 })
      : new SqliteDataStore({ file: path.join(dir, `${name}.sqlite`), cacheSize: 50 })
  /** the store without working copies: every link writes a changed copy of the parent */
  const copyPerLink = (target: Store): Store =>
    new Proxy(target, {
      get: (t, key) => {
        if (key === "getNodeForUpdate" || key === "peekNode") return undefined
        const value = Reflect.get(t, key, t)
        return typeof value === "function" ? value.bind(t) : value
      },
    })

  /** links rows to two parents (like a transformer on data files), with reads and changes between */
  async function links(workingCopies: boolean) {
    freshState()
    const name = `links-${Math.random()}`
    const raw = storeIn(name)
    await raw.load()
    let updates = 0
    const forUpdate = (raw as any).getNodeForUpdate.bind(raw)
    ;(raw as any).getNodeForUpdate = (id: string) => (updates++, forUpdate(id))
    setDataStore((workingCopies ? raw : copyPerLink(raw)) as any)
    clearEngineCaches()
    const { createNode, createParentChildLink, deleteNode } = actionsFor("transformer")
    const ds = getDataStore()
    const file = (id: string, v = 1) => node("File", id, { v })
    const p = file("p")
    const q = file("q")
    await createNode(p)
    await createNode(q)
    const reads: unknown[] = []
    for (let i = 0; i < 400; i++) {
      // bursts of links to one parent, the plugin's parent object (like onCreateNode's node)
      const parent = Math.floor(i / 40) % 2 ? q : p
      const child = { ...node("Row", `r${i}`, { i }), parent: parent.id }
      await createNode(child)
      createParentChildLink({ parent, child })
      if (i % 25 === 0) createParentChildLink({ parent, child })
      // a read between links: later links write a copy of what was read, as before
      if (i % 60 === 30) reads.push(structuredClone(ds.getNode(parent.id)!.children))
      if (i % 90 === 45) deleteNode(ds.getNode(`r${i - 3}`))
    }
    // unchanged (touched), changed (its rows are deleted) and retyped parents
    await createNode(file("p"))
    await createNode(file("q", 2))
    for (let i = 0; i < 50; i++) {
      const child = { ...node("Row", `s${i}`, { i }), parent: "q" }
      await createNode(child)
      createParentChildLink({ parent: ds.getNode("q")!, child })
    }
    await createNode(node("Folder", "p", { v: 1 }))
    const ids = ["p", "q", ...Array.from({ length: 400 }, (_, i) => `r${i}`)]
    const state = (store: Store) =>
      JSON.parse(
        JSON.stringify({
          nodes: ids.map((id) => store.getNode(id) ?? null),
          types: store.getTypes().map((t) => [t, store.getNodeIdsByType!(t)]),
        }),
      )
    const changes = [...getNodeChanges()].sort(([a], [b]) => (a < b ? -1 : 1))
    const live = state(raw)
    await ds.persist!()
    await raw.close()
    const reloaded = storeIn(name)
    expect(await reloaded.load()).toBe(true)
    setDataStore(reloaded as any)
    const restored = state(reloaded)
    await reloaded.close()
    return { result: { reads, changes, live, restored }, updates }
  }

  it("stores the same nodes and node changes as writing a copy of the parent per link", async () => {
    const copies = await links(false)
    const working = await links(true)
    expect(copies.updates).toBe(0)
    // (the parents linked again took the working copy)
    expect(working.updates).toBeGreaterThan(300)
    expect(working.result).toEqual(copies.result)
    expect(copies.result.live.nodes[1].children).toHaveLength(50)
    expect(copies.result.restored).toEqual(copies.result.live)
  })

  it("links thousands of children to one parent in linear time", async () => {
    freshState()
    const ds = storeIn(`many-${Math.random()}`)
    await ds.load()
    setDataStore(ds as any)
    const { createNode, createParentChildLink } = actionsFor("transformer")
    const parent = node("File", "data.json", { rows: 40_000 })
    await createNode(parent)
    // (node ids like createNodeId's: includes() on every link takes 11-30 s for these)
    const ids = Array.from({ length: 40_000 }, () => randomUUID())
    const start = performance.now()
    for (const id of ids) {
      const child = { ...node("Row", id, { id }), parent: parent.id }
      await createNode(child)
      createParentChildLink({ parent, child })
    }
    // (a copy of the parent per link: minutes, quadratic)
    expect(performance.now() - start).toBeLessThan(5000)
    const stored = ds.getNode(parent.id)!
    expect(stored.children).toEqual(ids)
    expect(getNodeChanges().get(parent.id)).toEqual([nodeDigest(stored), "File"])
    await ds.close()
  })

  /** a store whose working copies are counted, with a File node "p" to link rows to */
  async function linking(name: string) {
    freshState()
    const raw = storeIn(`${name}-${Math.random()}`)
    await raw.load()
    const counted = { updates: 0 }
    const forUpdate = (raw as any).getNodeForUpdate.bind(raw)
    ;(raw as any).getNodeForUpdate = (id: string) => (counted.updates++, forUpdate(id))
    setDataStore(raw as any)
    const { createNode, createParentChildLink } = actionsFor("transformer")
    const parent = node("File", "p", { v: 1 })
    await createNode(parent)
    const link = async (id: string) => {
      const child = { ...node("Row", id, { id }), parent: "p" }
      await createNode(child)
      createParentChildLink({ parent, child })
    }
    return { raw, counted, parent, link, createParentChildLink }
  }

  it("gives listeners the parent as of each link, never the store's working copy", async () => {
    const actions: any[] = []
    const listener = (action: any) => actions.push(action)
    const { raw, counted, link } = await linking("emit")
    emitter.on("ADD_CHILD_NODE_TO_PARENT_NODE", listener)
    const ids = Array.from({ length: 40 }, (_, i) => `c${i}`)
    try {
      for (const id of ids) await link(id)
    } finally {
      emitter.off("ADD_CHILD_NODE_TO_PARENT_NODE", listener)
    }
    expect(counted.updates).toBeGreaterThanOrEqual(ids.length - 1)
    const payloads = actions.map((a) => a.payload)
    expect(new Set(payloads).size).toBe(ids.length)
    expect(payloads.map((p) => p.children.length)).toEqual(ids.map((_, i) => i + 1))
    expect(payloads.every((p) => p.internal.type === "File" && p.v === 1)).toBe(true)
    expect(actions.some((a) => "deferDigest" in a)).toBe(false)
    // changing what a listener got changes nothing stored
    const last = payloads.at(-1)
    last.children.push("from-listener")
    last.internal.type = "Changed"
    last.extra = "from-listener"
    expect(JSON.parse(JSON.stringify(last)).children).toHaveLength(ids.length + 1)
    const stored = raw.getNode("p")! as any
    expect([stored.children, stored.internal.type, stored.extra]).toEqual([ids, "File", undefined])
    await raw.close()
  })

  it("lets listeners replace or delete the payload, like any action's", async () => {
    const type = "ADD_CHILD_NODE_TO_PARENT_NODE"
    const seen: unknown[] = []
    const replace = (a: any) => {
      a.payload = { ...a.payload, seen: true }
    }
    const remove = (a: any) => {
      seen.push(a.payload.seen)
      delete a.payload
      seen.push("payload" in a)
    }
    const { raw, link } = await linking("assign")
    emitter.on(type, replace)
    emitter.on(type, remove)
    const ids = Array.from({ length: 5 }, (_, i) => `c${i}`)
    try {
      for (const id of ids) await link(id)
    } finally {
      emitter.off(type, replace)
      emitter.off(type, remove)
    }
    expect(seen).toEqual(ids.flatMap(() => [true, false]))
    expect(raw.getNode("p")!.children).toEqual(ids)
    await raw.close()
  })

  it("throws at the link when the store can't encode it, and stores nothing", async () => {
    const { raw, parent, link, createParentChildLink } = await linking("bad")
    await link("r1")
    await link("r2")
    const bad = { id: Symbol("bad") as unknown as string }
    expect(() => createParentChildLink({ parent, child: bad })).toThrow()
    await raw.persist()
    await link("r3")
    await raw.persist()
    expect(raw.getNode("p")!.children).toEqual(["r1", "r2", "r3"])
    await raw.close()
  })

  it("checks the plugin's own children array like includes() after the plugin changed it", async () => {
    const { raw, parent, link } = await linking("own")
    const ids = Array.from({ length: 40 }, (_, i) => `c${i}`)
    for (const id of ids) await link(id)
    const own = parent.children as string[]
    // replaced in place (the length and the last id unchanged): linked again, it is pushed again
    own[5] = "x"
    await link("c5")
    expect([own.filter((id) => id === "c5").length, own.at(-1)]).toEqual([1, "c5"])
    // moved: still found
    ;[own[1], own[2]] = [own[2]!, own[1]!]
    await link("c1")
    expect(own.filter((id) => id === "c1")).toHaveLength(1)
    // the newest id moved to the front, and to the middle
    await link("c40")
    ;[own[0], own[own.length - 1]] = [own.at(-1)!, own[0]!]
    await link("c40")
    await link("c41")
    own.splice(3, 1, own.pop()!)
    await link("c41")
    expect([
      own.filter((id) => id === "c40").length,
      own.filter((id) => id === "c41").length,
    ]).toEqual([1, 1])
    // emptied and filled again up to the same length and last id
    const last = own[31]!
    own.length = 0
    for (let i = 0; i < 31; i++) await link(`d${i}`)
    await link(last)
    await link("d0")
    expect(own.filter((id) => id === "d0")).toHaveLength(1)
    expect(raw.getNode("p")!.children).toEqual([
      ...ids,
      "c40",
      "c41",
      ...Array.from({ length: 31 }, (_, i) => `d${i}`),
    ])
    await raw.close()
  })

  it("changes the plugin's own children array like includes() (random changes between links)", async () => {
    freshState()
    const raw = storeIn(`random-${Math.random()}`)
    await raw.load()
    setDataStore(raw as any)
    const { createNode, createParentChildLink } = actionsFor("transformer")
    let seed = 7
    const random = (n: number) => {
      // (mulberry32)
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n)
    }
    let fresh = 0
    // (the plugin's array: about 50 ids, sometimes shrunk below the indexed length and grown again)
    for (let run = 0; run < 20; run++) {
      const parent = node("File", `p${run}`, { run })
      await createNode(parent)
      const own = parent.children as string[]
      // what includes() would make of the plugin's array, and the stored children
      const expected: string[] = []
      const stored: string[] = []
      for (let step = 0; step < 600; step++) {
        const op = random(100)
        const at = random(own.length || 1)
        if (op < 50 || op >= 85 || !own.length) {
          const id = !own.length
            ? `c${fresh++}`
            : op < 20
              ? own[at]!
              : op < 50
                ? `c${fresh++}`
                : own[Math.max(0, own.length - 1 - random(3))]!
          if (!expected.includes(id)) expected.push(id)
          if (!stored.includes(id)) stored.push(id)
          createParentChildLink({ parent, child: { id } })
        } else if (op < 60) {
          // one of two ids the plugin swapped (often with the newest), linked again
          const to = random(3) ? own.length - 1 : random(own.length)
          ;[own[at], own[to]] = [own[to]!, own[at]!]
          ;[expected[at], expected[to]] = [expected[to]!, expected[at]!]
          const id = own[random(2) ? at : to]!
          if (!stored.includes(id)) stored.push(id)
          createParentChildLink({ parent, child: { id } })
        } else if (op < 65) {
          own.splice(at, 1, own.pop()!)
          expected.splice(at, 1, expected.pop()!)
        } else if (op < 70) {
          own.splice(at, 1)
          expected.splice(at, 1)
        } else if (op < 75) {
          // the plugin adds an id itself, then links a child (an id it added and wrote over
          // another before a link is not seen: see hasChild)
          own.push(`c${fresh}`)
          expected.push(`c${fresh++}`)
          const id = own[random(own.length)]!
          if (!stored.includes(id)) stored.push(id)
          createParentChildLink({ parent, child: { id } })
        } else if (op < 80) {
          own[at] = own[random(own.length)]!
          expected.splice(0, expected.length, ...own)
        } else if (op < 81) {
          own.length = expected.length = random(own.length)
        } else {
          own.reverse()
          expected.reverse()
        }
        if (!own.every((id, i) => id === expected[i]) || own.length !== expected.length)
          expect({ run, step, own }).toEqual({ run, step, own: expected })
      }
      expect(raw.getNode(parent.id)!.children).toEqual(stored)
    }
    await raw.close()
  })
})
