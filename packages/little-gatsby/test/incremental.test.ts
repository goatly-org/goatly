import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { graphql } from "../src/node/gql"
import { freshState, actionsFor } from "./helpers"
import { buildSchema, createGraphQLContext } from "../src/node/schema"
import { createContentDigest } from "../src/node/utils/content-digest"
import { getNode } from "../src/node/datastore"
import { QueryDependencies } from "../src/node/query/dependencies"
import {
  classifyPages,
  computeNodeStates,
  createQueryState,
  nodeDigest,
  pageQueryHash,
  serializeDependencies,
  type QueryState,
} from "../src/node/build/incremental"
import { generatePageDataPath } from "../src/node/utils/paths"
import type { Node, Page } from "../src/node/types"

function node(type: string, id: string, data: Record<string, unknown>): Node {
  return {
    id,
    parent: null,
    children: [],
    internal: { type, contentDigest: createContentDigest(data) },
    ...data,
  } as Node
}

async function deps(query: string, variables: Record<string, unknown> = {}) {
  const schema = await buildSchema()
  const dependencies = new QueryDependencies()
  const result = await graphql({
    schema,
    source: query,
    variableValues: variables,
    contextValue: createGraphQLContext("/page", dependencies),
  })
  if (result.errors) throw new Error(result.errors.map((e) => e.message).join("\n"))
  return {
    data: result.data as any,
    nodes: [...dependencies.nodes].sort(),
    connections: [...dependencies.connections].sort(),
  }
}

describe("query dependency tracking", () => {
  beforeEach(async () => {
    freshState()
    const { createNode } = actionsFor()
    await createNode(node("Author", "author-1", { name: "Ada" }))
    await createNode(node("Author", "author-2", { name: "Grace" }))
    for (let i = 1; i <= 3; i++)
      await createNode(
        node("Post", `post-${i}`, {
          title: `Post ${i}`,
          slug: `/post-${i}/`,
          author___NODE: i === 3 ? "author-2" : "author-1",
        }),
      )
  })

  it("records the node found by single node queries", async () => {
    const result = await deps(`query($id: String!) { post(id: { eq: $id }) { title } }`, {
      id: "post-2",
    })
    expect(result.data.post.title).toBe("Post 2")
    expect(result.nodes).toEqual(["post-2"])
    expect(result.connections).toEqual([])
  })

  it("records the type when a single node query finds nothing", async () => {
    const result = await deps(`{ post(slug: { eq: "/nope/" }) { title } }`)
    expect(result.data.post).toBeNull()
    expect(result.connections).toEqual(["Post"])
  })

  it("records connection types and linked nodes", async () => {
    const result = await deps(`{ allPost { nodes { title author { name } } } }`)
    expect(result.connections).toEqual(["Post"])
    expect(result.nodes).toEqual(["author-1", "author-2"])
  })

  it("records nodes read to filter by linked fields – also from cached materialized values", async () => {
    const query = `{ allPost(filter: { author: { name: { eq: "Grace" } } }) { nodes { title } } }`
    const first = await deps(query)
    expect(first.data.allPost.nodes).toEqual([{ title: "Post 3" }])
    expect(first.nodes).toEqual(["author-1", "author-2"])
    // the second query is answered from the query engine's caches
    const second = await deps(query)
    expect(second.nodes).toEqual(["author-1", "author-2"])
    expect(second.connections).toEqual(["Post"])
    const single = await deps(`{ post(author: { name: { eq: "Grace" } }) { title } }`)
    expect(single.data.post.title).toBe("Post 3")
    expect(single.nodes).toEqual(["author-1", "author-2", "post-3"])
  })

  it("records nodeModel reads and trackPageDependencies", async () => {
    const dependencies = new QueryDependencies()
    const { nodeModel } = createGraphQLContext("/x", dependencies)
    nodeModel.getNodeById({ id: "missing" })
    nodeModel.getNodesByIds({ ids: ["post-1"] })
    nodeModel.getAllNodes({ type: "Author" })
    nodeModel.trackPageDependencies([getNode("post-2")])
    nodeModel.trackPageDependencies([], { connectionType: "Tag" })
    expect([...dependencies.nodes].sort()).toEqual(["missing", "post-1", "post-2"])
    expect([...dependencies.connections].sort()).toEqual(["Author", "Tag"])
  })
})

describe("incremental query running", () => {
  const publicDir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-incremental-"))
  afterAll(() => fs.rmSync(publicDir, { recursive: true, force: true }))

  const page = (p: string, context: Record<string, unknown> = {}): Page =>
    ({ path: p, componentPath: "/t.js", context }) as Page
  const pages = [page("/a/", { id: "a" }), page("/b/", { id: "b" }), page("/list/"), page("/all/")]
  for (const p of pages) {
    const file = generatePageDataPath(publicDir, p.path)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, "{}")
  }
  const query = "query { x }"
  const nodesA = [node("Post", "a", { v: 1 }), node("Post", "b", { v: 1 }), node("Tag", "t", {})]

  function previousState(): QueryState {
    const state = createQueryState("schema", computeNodeStates(nodesA))
    const q = (p: Page) => pageQueryHash(p, query)
    state.pages["/a/"] = { q: q(pages[0]!), r: "r", n: ["a"], c: [] }
    state.pages["/b/"] = { q: q(pages[1]!), r: "r", n: ["b"], c: [] }
    state.pages["/list/"] = { q: q(pages[2]!), r: "r", n: [], c: ["Tag"] }
    state.pages["/all/"] = { q: q(pages[3]!), r: "r", n: [], c: ["*"] }
    return state
  }
  const classify = (nodes: Node[], options: { schemaHash?: string; pages?: Page[] } = {}) => {
    const result = classifyPages({
      pages: options.pages ?? pages,
      componentQueries: { "/t.js": query },
      previous: previousState(),
      nodes: computeNodeStates(nodes),
      schemaHash: options.schemaHash ?? "schema",
      publicDir,
    })
    return result.dirty.map((p) => p.path).sort()
  }

  it("keeps all results when nothing changed", () => {
    expect(classify(nodesA)).toEqual([])
  })

  it("re-runs queries depending on changed, added or deleted nodes", () => {
    const changedA = [node("Post", "a", { v: 2 }), nodesA[1]!, nodesA[2]!]
    expect(classify(changedA)).toEqual(["/a/", "/all/"])
    expect(classify([...nodesA, node("Tag", "t2", {})])).toEqual(["/all/", "/list/"])
    expect(classify([nodesA[0]!, nodesA[2]!])).toEqual(["/all/", "/b/"])
  })

  it("re-runs everything when the schema changed or no state exists", () => {
    expect(classify(nodesA, { schemaHash: "other" })).toHaveLength(4)
    const result = classifyPages({
      pages,
      componentQueries: {},
      previous: null,
      nodes: computeNodeStates(nodesA),
      schemaHash: "schema",
      publicDir,
    })
    expect(result.dirty).toHaveLength(4)
    expect(result.reason).toBe("no cached query results")
  })

  it("re-runs a query when its context changed or its page-data is missing", () => {
    expect(classify(nodesA, { pages: [page("/a/", { id: "other" }), ...pages.slice(1)] })).toEqual([
      "/a/",
    ])
    fs.rmSync(generatePageDataPath(publicDir, "/b/"))
    expect(classify(nodesA)).toEqual(["/b/"])
  })

  it("sees createNodeField and parent/children changes", () => {
    const base = node("Post", "a", { v: 1 })
    const withField = { ...base, fields: { slug: "/a/" } }
    const withChild = { ...base, children: ["c"] }
    expect(nodeDigest(withField)).not.toBe(nodeDigest(base))
    expect(nodeDigest(withChild)).not.toBe(nodeDigest(base))
  })

  it("stores many node dependencies as types", () => {
    const dependencies = new QueryDependencies()
    for (let i = 0; i < 500; i++) dependencies.addNode(`n${i}`)
    dependencies.addConnection("Site")
    const types = (id: string) => (id === "n1" ? "Author" : id === "n2" ? undefined : "Post")
    expect(serializeDependencies(dependencies, types)).toEqual({
      n: [],
      c: ["*", "Author", "Post", "Site"],
    })
    const few = new QueryDependencies()
    few.addNode("b")
    few.addNode("a")
    expect(serializeDependencies(few, types)).toEqual({ n: ["a", "b"], c: [] })
  })
})
