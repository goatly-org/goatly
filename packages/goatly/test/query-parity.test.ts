import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { graphql } from "../src/node/gql"
import { freshState, actionsFor } from "./helpers"
import { buildSchema, createGraphQLContext } from "../src/node/schema"
import {
  getDataStore,
  getNode,
  getNodesByType,
  setDataStore,
  type DataStore,
} from "../src/node/datastore"
import { clearQueryEngineCaches } from "../src/node/schema/query-engine"
import { QueryDependencies } from "../src/node/query/dependencies"
import { createContentDigest } from "../src/node/utils/content-digest"
import { SqliteDataStore } from "../../goatly-datastore-sqlite/src/index"
import { readSitePageNodes } from "../src/node/site-page-nodes"

/**
 * The query engine's caches (per-type stamps, value indexes, result caches, materialized views)
 * must never change what a query returns or records: a seeded random sequence of node writes and
 * queries, run with warm caches, gives exactly what a fresh engine gives (caches cleared before
 * every query) – data, order and dependencies, on the lazy path (the logfile store, the default,
 * and the sqlite store) and on the eager path (stores that are not lazy).
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-parity-"))
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))
const component = path.join(dir, "page.js")
fs.writeFileSync(component, "export default () => null\n")

type Rng = () => number
function rng(seed: number): Rng {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 2 ** 32
  }
}
const int = (r: Rng, n: number) => Math.floor(r() * n)
const pick = <T>(r: Rng, list: readonly T[]): T => list[int(r, list.length)]!

const CATS = ["c0", "c1", "c2", "c3"]
const TAGS = Array.from({ length: 8 }, (_, i) => `t${i}`)
const AUTHORS = 6

function node(type: string, id: string, data: Record<string, unknown>, parent: string | null) {
  return {
    id,
    parent,
    children: [],
    internal: { type, contentDigest: createContentDigest({ type, id, parent, ...data }) },
    ...data,
  }
}

function entryData(r: Rng, posts: number) {
  const data: Record<string, unknown> = {
    title: `T${int(r, 40)}`,
    n: int(r, 20),
    tags: r() < 0.1 ? [] : [pick(r, TAGS), pick(r, TAGS)],
    slug: `/s${int(r, posts)}/`,
    published: r() < 0.8,
    // (A6 has no Author node)
    authorName: `A${int(r, AUTHORS + 1)}`,
    authorId: `author-${int(r, AUTHORS + 1)}`,
    relatedSlugs: Array.from({ length: int(r, 4) }, () => `/s${int(r, posts)}/`),
    items: [{ k: pick(r, ["x", "y", "z"]), v: int(r, 3) }],
    // (sorted by compareAscending: numbers, strings and booleans mixed)
    mixed: pick(r, [1, "1", "a", true, false, null, 2.5, [3], "b", 0, "", [], ["c"]]),
  }
  // missing values (not in any index bucket)
  if (r() >= 0.1) data.cat = pick(r, CATS)
  return data
}

const tagList = (r: Rng) => {
  const list: Array<string | null> = Array.from({ length: int(r, 4) }, () => pick(r, TAGS))
  if (r() < 0.15) list.push(null)
  if (r() < 0.2 && list.length) list.push(list[0]!)
  return list
}

/** [query, variables for this step] */
const QUERIES: Array<[string, (r: Rng, posts: number) => Record<string, unknown>]> = [
  [`{ allPost(sort: { n: DESC }) { nodes { id } } }`, () => ({})],
  [
    `query($cat: String, $skip: Int, $limit: Int) { allPost(filter: { cat: { eq: $cat } }, sort: { n: ASC }, skip: $skip, limit: $limit) { totalCount nodes { id } pageInfo { hasNextPage pageCount } } }`,
    (r) => ({ cat: pick(r, CATS), skip: int(r, 4), limit: 1 + int(r, 6) }),
  ],
  [
    `query($skip: Int) { allPost(filter: { published: { eq: true } }, sort: [{ n: DESC }, { title: ASC }], skip: $skip, limit: 7) { totalCount nodes { id } } }`,
    (r) => ({ skip: int(r, 30) }),
  ],
  [
    `query($tags: [String]) { allPost(filter: { tags: { in: $tags } }) { nodes { id } } }`,
    (r) => ({ tags: tagList(r) }),
  ],
  [
    `query($tags: [String]) { allPost(filter: { tags: { in: $tags } }, sort: { title: DESC }, limit: 9) { totalCount nodes { id } } }`,
    (r) => ({ tags: tagList(r) }),
  ],
  [
    `query($cat: String, $tags: [String]) { allPost(filter: { cat: { eq: $cat }, tags: { in: $tags } }) { nodes { id } } }`,
    (r) => ({ cat: pick(r, CATS), tags: tagList(r) }),
  ],
  [
    `query($ns: [Int]) { allPost(filter: { n: { in: $ns } }, sort: { title: ASC }) { nodes { id } } }`,
    (r) => ({ ns: [int(r, 20), int(r, 20), int(r, 20)] }),
  ],
  [
    `query($slugs: [String]) { allPost(filter: { slug: { in: $slugs } }) { nodes { id slug } } }`,
    (r, posts) => ({ slugs: Array.from({ length: 1 + int(r, 4) }, () => `/s${int(r, posts)}/`) }),
  ],
  [
    `query($name: String) { allPost(filter: { author: { name: { eq: $name } } }) { totalCount nodes { id } } }`,
    (r) => ({ name: `A${int(r, AUTHORS + 1)}` }),
  ],
  [`{ allPost(sort: { author: { name: DESC } }, limit: 5) { nodes { id } } }`, () => ({})],
  [
    `{ allPost(filter: { tags: { in: ["t1", "t2"] }, author: { name: { ne: "A3" } } }, sort: { n: ASC }) { nodes { id } } }`,
    () => ({}),
  ],
  [
    `query($n: Int) { allPost(filter: { slowN: { gte: $n } }, sort: [{ slowN: DESC }, { title: ASC }], limit: 6) { totalCount nodes { id } } }`,
    (r) => ({ n: int(r, 20) }),
  ],
  [
    `query($cat: String) { allPost(filter: { cat: { eq: $cat }, slowN: { lt: 10 } }) { nodes { id } } }`,
    (r) => ({ cat: pick(r, CATS) }),
  ],
  [
    `query($born: Int) { allPost(filter: { authorById: { born: { gt: $born } } }, sort: { n: ASC }) { nodes { id } } }`,
    (r) => ({ born: 1900 + int(r, 100) }),
  ],
  [`{ allPost(filter: { fields: { flag: { eq: true } } }) { nodes { id } } }`, () => ({})],
  [
    `query($k: String) { allPost(filter: { items: { elemMatch: { k: { eq: $k }, v: { gte: 1 } } } }) { nodes { id } } }`,
    (r) => ({ k: pick(r, ["x", "y", "z"]) }),
  ],
  [
    `query($n: Int) { allEntry(filter: { n: { gt: $n } }, sort: { title: ASC }) { nodes { id } } }`,
    (r) => ({ n: int(r, 20) }),
  ],
  [
    `query($cats: [String]) { allEntry(filter: { cat: { in: $cats } }) { nodes { id } } }`,
    (r) => ({ cats: [pick(r, CATS), pick(r, CATS)] }),
  ],
  [
    `query($cat: String) { allEntry(filter: { cat: { eq: $cat } }, sort: { n: DESC }, limit: 4) { nodes { id } } }`,
    (r) => ({ cat: pick(r, CATS) }),
  ],
  [`{ allEntry { totalCount nodes { id } } }`, () => ({})],
  [
    `query($cat: String) { post(cat: { eq: $cat }) { id } note(cat: { eq: $cat }) { id } }`,
    (r) => ({ cat: pick(r, CATS) }),
  ],
  [
    `query($slug: String) { allPost(filter: { slug: { eq: $slug } }) { nodes { id related { id } authorById { name } author { name } } } }`,
    (r, posts) => ({ slug: `/s${int(r, posts)}/` }),
  ],
  [`{ allPost { totalCount } allNote { totalCount } }`, () => ({})],
  [`{ allPost { distinct(field: { tags: SELECT }) } }`, () => ({})],
  [`{ allPost { group(field: { cat: SELECT }) { fieldValue totalCount } } }`, () => ({})],
  [`{ allAuthor(sort: { name: ASC }) { nodes { id name born } } }`, () => ({})],
  [`{ allSrc { nodes { id childrenPost { id } } } }`, () => ({})],
  [
    `query($path: String) { allSitePage(filter: { path: { ne: $path } }, sort: { path: DESC }, limit: 5) { nodes { path pageContext { k } } } }`,
    (r) => ({ path: `/p${int(r, 40)}/` }),
  ],
  [
    `query($tag: String) { allSitePage(filter: { pageContext: { tag: { eq: $tag } } }) { nodes { path } } }`,
    (r) => ({ tag: pick(r, TAGS) }),
  ],
  [
    `query($title: String) { allNote(filter: { title: { ne: $title } }, sort: { n: ASC }, limit: 6) { nodes { id } } }`,
    (r) => ({ title: `T${int(r, 40)}` }),
  ],
  // filters through resolvers: candidates from an index of the views (eq, in, elemMatch)
  [
    `query($id: String) { allPost(filter: { authorById: { id: { eq: $id } } }, sort: { n: DESC }) { totalCount nodes { id } } }`,
    (r) => ({ id: `author-${int(r, AUTHORS + 1)}` }),
  ],
  [
    `query($ids: [String]) { allPost(filter: { authorById: { id: { in: $ids } } }, sort: [{ authorById: { born: DESC } }, { n: ASC }], limit: 8) { totalCount nodes { id } } }`,
    (r) => ({ ids: [`author-${int(r, AUTHORS + 1)}`, `author-${int(r, AUTHORS + 1)}`] }),
  ],
  [
    `query($id: String) { allPost(filter: { related: { elemMatch: { id: { eq: $id } } } }, sort: { title: ASC }) { nodes { id } } }`,
    (r) => ({ id: `e${int(r, 200)}` }),
  ],
  [
    `query($name: String, $tags: [String]) { allPost(filter: { author: { name: { ne: $name } }, tags: { in: $tags } }, sort: { slowN: ASC }) { nodes { id } } }`,
    (r) => ({ name: `A${int(r, AUTHORS + 1)}`, tags: [pick(r, TAGS)] }),
  ],
  [`{ allPost(filter: { authorById: { id: { eq: null } } }) { nodes { id } } }`, () => ({})],
  // sorts of mixed values, booleans, missing values
  [`{ allPost(sort: [{ mixed: ASC }, { n: DESC }], limit: 12) { nodes { id } } }`, () => ({})],
  [
    `query($cat: String) { allPost(filter: { cat: { ne: $cat } }, sort: { mixed: DESC }) { nodes { id } } }`,
    (r) => ({ cat: pick(r, CATS) }),
  ],
  [
    `{ allPost(sort: [{ published: DESC }, { cat: DESC }, { title: ASC }], limit: 10) { nodes { id } } }`,
    () => ({}),
  ],
]

/** an async resolver field: queries filtering on it run while nodes change */
const site = {
  name: "site",
  module: {
    setFieldsOnGraphQLNodeType: ({ type }: any) =>
      type.name === "Post"
        ? {
            slowN: {
              type: "Int",
              resolve: async (source: any) => {
                await new Promise((resolve) => setImmediate(resolve))
                return source.n
              },
            },
          }
        : {},
  },
}

/** the store seen as a store that is not lazy (the query engine keeps node objects) */
function asEager(target: DataStore): DataStore {
  return new Proxy(target, {
    get: (t, key) => {
      if (key === "lazy") return false
      if (key === "getNodeIdsByType" || key === "getNodesByIds") return undefined
      const value = Reflect.get(t, key, t)
      return typeof value === "function" ? value.bind(t) : value
    },
  })
}

/**
 * when the SitePage nodes the queries read are created: by createPage from the start, or in one
 * batch for the pages created so far by a read before the schema is built (the schema infers their
 * fields: there is no data bridge here)
 */
type SitePages = "up front" | "before the schema"

async function scenario(
  storeKind: "eager" | "logfile" | "sqlite",
  seed: number,
  fresh: boolean,
  sitePages: SitePages,
) {
  // (a logfile store of its own)
  freshState([site])
  let sqlite: SqliteDataStore | undefined
  if (storeKind === "sqlite") {
    sqlite = new SqliteDataStore({
      file: path.join(dir, `nodes-${Math.random()}.sqlite`),
      cacheSize: 50,
    })
    await sqlite.load()
    setDataStore(sqlite as any)
  } else if (storeKind === "eager") setDataStore(asEager(getDataStore()))
  clearQueryEngineCaches()
  if (sitePages === "up front") readSitePageNodes("the queries")
  const r = rng(seed)
  const { createNode, deleteNode, createParentChildLink } = actionsFor("src")
  const { createNodeField } = actionsFor("fields", "onCreateNode")
  const { createPage } = actionsFor("pages", "createPages")
  const { createTypes } = actionsFor("src", "createSchemaCustomization")
  const POSTS = 160
  let nextId = 0
  const ids = { Post: [] as string[], Note: [] as string[] }
  const author = async (k: number) =>
    createNode(
      node(
        "Author",
        `author-${k}`,
        { name: `A${int(r, AUTHORS + 1)}`, born: 1900 + int(r, 100) },
        null,
      ),
    )
  const entry = async (type: "Post" | "Note", id = `e${nextId++}`) => {
    const src = r() < 0.3 ? `src-${int(r, 5)}` : null
    await createNode(node(type, id, entryData(r, POSTS), src))
    if (!ids[type].includes(id)) ids[type].push(id)
    const stored = getNode(id)
    if (src && type === "Post" && getNode(src))
      createParentChildLink({ parent: getNode(src)!, child: stored! })
  }
  const page = () =>
    createPage({
      path: `/p${int(r, 40)}/`,
      component,
      context: { tag: pick(r, TAGS), k: int(r, 9) },
    })
  const existing = (type: "Post" | "Note") => {
    const id = pick(r, ids[type])
    const n = getNode(id)
    return n?.internal.type === type ? n : undefined
  }

  for (let k = 0; k < 5; k++) await createNode(node("Src", `src-${k}`, { name: `src ${k}` }, null))
  for (let k = 0; k < AUTHORS; k++) await author(k)
  for (let i = 0; i < POSTS; i++) await entry("Post")
  for (let i = 0; i < 40; i++) await entry("Note")
  for (let i = 0; i < 10; i++) page()
  createNodeField({ node: existing("Post") ?? getNode(ids.Post[0]!)!, name: "flag", value: true })
  createTypes(`
    interface Entry implements Node { id: ID! title: String n: Int cat: String tags: [String] }
    type Post implements Node & Entry {
      title: String
      n: Int
      cat: String
      tags: [String]
      author: Author @link(by: "name", from: "authorName")
      authorById: Author @link(from: "authorId")
      related: [Post] @link(by: "slug", from: "relatedSlugs")
      mixed: JSON
    }
    type Note implements Node & Entry { title: String n: Int cat: String tags: [String] }
  `)
  if (sitePages === "before the schema") {
    expect(getDataStore().countNodes("SitePage")).toBe(0)
    expect(getNodesByType("SitePage").length).toBeGreaterThan(0)
  }
  let schema = await buildSchema()

  const exec = (query: string, vars: Record<string, unknown>, dependencies?: QueryDependencies) =>
    graphql({
      schema,
      source: query,
      variableValues: vars,
      contextValue: createGraphQLContext("/page", dependencies),
    })
  const out: unknown[] = []
  for (let step = 0; step < 24; step++) {
    const stepVars = QUERIES.map(([, variables]) => variables(r, POSTS))
    // the same queries running while the nodes change: their results must not be cached as fresh
    const racing = step % 4 === 1 ? QUERIES.map(([query], q) => exec(query, stepVars[q]!)) : []
    const writes = 1 + int(r, 7)
    for (let w = 0; w < writes; w++) {
      const op = int(r, 12)
      if (op === 0) await entry("Post")
      else if (op === 1) await entry("Note")
      else if (op === 2) {
        // changed content of an existing node
        const n = existing(r() < 0.7 ? "Post" : "Note")
        if (n) await entry(n.internal.type as "Post" | "Note", n.id)
      } else if (op === 3) {
        const n = existing(r() < 0.7 ? "Post" : "Note")
        if (n) deleteNode(n)
      } else if (op === 4) {
        const n = existing("Post")
        if (n) createNodeField({ node: n, name: "flag", value: r() < 0.5 })
      } else if (op === 5) {
        // retyped: Post <-> Note
        const from = r() < 0.5 ? "Post" : "Note"
        const n = existing(from)
        if (n) await entry(from === "Post" ? "Note" : "Post", n.id)
      } else if (op === 6) await author(int(r, AUTHORS))
      else if (op === 7) {
        const k = int(r, AUTHORS)
        if (getNode(`author-${k}`)) deleteNode(getNode(`author-${k}`))
      } else if (op === 8) {
        const n = existing("Post")
        const src = getNode(`src-${int(r, 5)}`)
        if (n && src) createParentChildLink({ parent: src, child: n })
      } else if (op === 9 && r() < 0.2) {
        // a parent with its children
        const src = getNode(`src-${int(r, 5)}`)
        if (src) deleteNode(src)
      } else page()
    }
    for (const result of await Promise.all(racing))
      if (result.errors) throw new Error(result.errors.map((e) => e.message).join("\n"))
    // (SET_SCHEMA invalidates everything)
    if (step === 12) schema = await buildSchema()
    for (const [q, [query]] of QUERIES.entries()) {
      const vars = stepVars[q]!
      if (fresh) clearQueryEngineCaches()
      const dependencies = new QueryDependencies()
      const result = await exec(query, vars, dependencies)
      if (result.errors) throw new Error(result.errors.map((e) => e.message).join("\n"))
      out.push({
        step,
        query,
        vars,
        data: JSON.parse(JSON.stringify(result.data)),
        nodes: [...dependencies.nodes].sort(),
        connections: [...dependencies.connections].sort(),
      })
    }
  }
  sqlite?.close()
  return out
}

describe("query engine caches", () => {
  for (const [seed, sitePages] of [
    [1, "up front"],
    [7, "before the schema"],
  ] as const) {
    it(`give the results and dependencies of a fresh engine (seed ${seed}, SitePage nodes ${sitePages})`, async () => {
      const eager = await scenario("eager", seed, false, sitePages)
      expect(eager).toEqual(await scenario("eager", seed, true, sitePages))
      for (const store of ["logfile", "sqlite"] as const) {
        const lazy = await scenario(store, seed, false, sitePages)
        expect(lazy).toEqual(await scenario(store, seed, true, sitePages))
        // the lazy path returns what the eager path returns
        expect(lazy).toEqual(eager)
      }
      // (six engines over the same random writes: over 10 seconds on a loaded machine)
    }, 60_000)
  }
})
