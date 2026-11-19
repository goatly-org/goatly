import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { graphql } from "../src/node/gql"
import { freshState, actionsFor } from "./helpers"
import { buildSchema, createGraphQLContext } from "../src/node/schema"
import { setDataStore } from "../src/node/datastore"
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

/**
 * `eager`: the logfile store seen as a store that is not lazy (the query engine keeps node objects)
 */
async function setup(store: "eager" | LazyStore) {
  freshState()
  let ds: Store | undefined
  ds = createLazyStore(store === "eager" ? "logfile" : store)
  await ds.load()
  if (store === "eager") {
    const target = ds
    ds = new Proxy(target, {
      get: (t, key) => {
        if (key === "lazy") return false
        if (key === "getNodeIdsByType" || key === "getNodesByIds") return undefined
        const value = Reflect.get(t, key, t)
        return typeof value === "function" ? value.bind(t) : value
      },
    })
  }
  setDataStore(ds as any)
  clearQueryEngineCaches()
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
  },
)
