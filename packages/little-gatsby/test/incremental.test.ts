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
  applyNodeChanges,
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

  it("records the type for sorted single node queries", async () => {
    await buildSchema()
    const dependencies = new QueryDependencies()
    const { nodeModel } = createGraphQLContext("/x", dependencies)
    const latest = await nodeModel.findOne({ type: "Post", query: { sort: { title: "DESC" } } })
    expect(latest?.id).toBe("post-3")
    expect([...dependencies.connections]).toEqual(["Post"])
  })

  it("keeps tracking in models derived with withContext", async () => {
    await buildSchema()
    const dependencies = new QueryDependencies()
    const { nodeModel } = createGraphQLContext("/x", dependencies)
    nodeModel.withContext({ path: "/x" }).getNodeById({ id: "author-2" })
    expect([...dependencies.nodes]).toEqual(["author-2"])
  })

  it("records getNodeAndSavePathDependency and createPageDependency of running queries", async () => {
    const { getNodeAndSavePathDependency } = await import("../src/node/node-helpers")
    const { publicActions: actions } = await import("../src/node/actions")
    const { runGraphQL } = await import("../src/node/query/graphql-runner")
    // a resolver reading data outside nodeModel (Gatsby's documented way)
    freshState([
      {
        name: "site",
        module: {
          createResolvers: ({ createResolvers }: any) =>
            createResolvers({
              Post: {
                viaHelper: {
                  type: "String",
                  resolve: (_source: unknown, _args: unknown, context: any) => {
                    actions.createPageDependency({ path: context.path, connection: "Tag" })
                    return getNodeAndSavePathDependency("author-2", context.path)?.name
                  },
                },
              },
            }),
        },
      },
    ])
    const { createNode } = actionsFor("site")
    await createNode(node("Author", "author-2", { name: "Grace" }))
    await createNode(node("Post", "post-1", { title: "Post 1" }))
    await buildSchema()
    const dependencies = new QueryDependencies()
    const result = await runGraphQL(
      `{ post(id: { eq: "post-1" }) { viaHelper } }`,
      {},
      "/page",
      dependencies,
    )
    expect(result.errors).toBeUndefined()
    expect(result.data?.post).toEqual({ viaHelper: "Grace" })
    expect([...dependencies.nodes].sort()).toEqual(["author-2", "post-1"])
    expect([...dependencies.connections]).toEqual(["Tag"])
    // outside of a running query nothing is recorded (and nothing breaks)
    expect(getNodeAndSavePathDependency("author-2", "/other")?.name).toBe("Grace")
  })

  it("finds root nodes of inline objects when filtering on @fileByRelativePath fields", async () => {
    freshState()
    actionsFor("site", "createSchemaCustomization").createTypes(`
      type Doc implements Node { frontmatter: DocFrontmatter }
      type DocFrontmatter { image: File @fileByRelativePath }
    `)
    const { createNode } = actionsFor("site") as any
    const file = (id: string, absolutePath: string) =>
      node("File", id, {
        absolutePath,
        dir: path.dirname(absolutePath),
        name: path.basename(absolutePath, path.extname(absolutePath)),
      })
    await createNode(file("file-md", "/content/doc.md"))
    await createNode(file("file-png", "/content/a.png"))
    const doc = {
      ...node("Doc", "doc-1", { frontmatter: { image: "./a.png" } }),
      parent: "file-md",
    }
    await createNode(doc)
    // a fresh query engine: no other query looked at the nodes before
    const result = await deps(
      `{ allDoc(filter: { frontmatter: { image: { name: { eq: "a" } } } }) { nodes { id } } }`,
    )
    expect(result.data.allDoc.nodes).toEqual([{ id: "doc-1" }])
    expect(result.nodes).toEqual(expect.arrayContaining(["file-md", "doc-1"]))
  })

  it("records nodeModel reads and trackPageDependencies", async () => {
    await buildSchema()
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

  it("hashes the contents of Sets and Maps in the page context", () => {
    const a = pageQueryHash(page("/s/", { tags: new Set(["a"]) }), query)
    const b = pageQueryHash(page("/s/", { tags: new Set(["b"]) }), query)
    const c = pageQueryHash(page("/s/", { m: new Map([["k", 1]]) }), query)
    const d = pageQueryHash(page("/s/", { m: new Map([["k", 2]]) }), query)
    expect(a).not.toBe(b)
    expect(c).not.toBe(d)
  })

  it("re-runs a query when its context changed or its page-data is missing", () => {
    expect(classify(nodesA, { pages: [page("/a/", { id: "other" }), ...pages.slice(1)] })).toEqual([
      "/a/",
    ])
    fs.rmSync(generatePageDataPath(publicDir, "/b/"))
    expect(classify(nodesA)).toEqual(["/b/"])
  })

  it("applies the node changes of a run to the previous digests", () => {
    const previous = computeNodeStates(nodesA)
    const changed = node("Post", "a", { v: 2 })
    const states = applyNodeChanges(
      previous,
      new Map<string, [string, string] | null>([
        ["a", [nodeDigest(changed), "Post"]],
        ["b", null],
        ["new", ["d", "Tag"]],
      ]),
    )
    expect(Object.keys(states).sort()).toEqual(["a", "new", "t"])
    expect(states.a).toEqual([nodeDigest(changed), "Post"])
    expect(previous.b).toBeDefined() // not mutated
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
    // the id of a node that does not exist stays a node dependency
    expect(serializeDependencies(dependencies, types)).toEqual({
      n: ["n2"],
      c: ["Author", "Post", "Site"],
    })
    const few = new QueryDependencies()
    few.addNode("b")
    few.addNode("a")
    expect(serializeDependencies(few, types)).toEqual({ n: ["a", "b"], c: [] })
  })
})
