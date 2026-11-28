import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { graphql } from "../src/node/gql"
import { freshState, actionsFor } from "./helpers"
import { buildSchema, createGraphQLContext } from "../src/node/schema"
import { createContentDigest } from "../src/node/utils/content-digest"
import { getNode } from "../src/node/datastore"
import { inlineObjectRoots, trackInlineObjects } from "../src/node/schema/inline-objects"
import { buildObjectType, buildUnionType } from "../src/node/schema/type-builders"
import { QueryDependencies } from "../src/node/query/dependencies"
import {
  applyNodeChanges,
  classifyPages,
  computeNodeStates,
  createQueryState,
  currentNodeStates,
  hashString,
  nodeDigest,
  pageQueryHash,
  readCachedResult,
  readQueryState,
  serializeDependencies,
  writeQueryState,
  type NodeChanges,
  type NodeStates,
  type QueryState,
} from "../src/node/build/incremental"
import { createRenderer } from "../src/node/build/render-worker"
import { generateHtmlPath, generatePageDataPath } from "../src/node/utils/paths"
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

  it("records the linked nodes of all candidates for every filter on a linked field", async () => {
    // (each filter value is another query on the same materialized views: each depends on what
    // the resolvers read for all of them, also after a change)
    const byAuthor = `query($name: String!) {
      allPost(filter: { author: { name: { eq: $name } } }) { nodes { title } }
    }`
    const ada = await deps(byAuthor, { name: "Ada" })
    expect(ada.data.allPost.nodes).toEqual([{ title: "Post 1" }, { title: "Post 2" }])
    const grace = await deps(byAuthor, { name: "Grace" })
    expect(grace.data.allPost.nodes).toEqual([{ title: "Post 3" }])
    for (const result of [ada, grace]) {
      expect(result.nodes).toEqual(["author-1", "author-2"])
      expect(result.connections).toEqual(["Post"])
    }
    const { createNode } = actionsFor()
    await createNode(node("Author", "author-3", { name: "Hedy" }))
    await createNode(node("Post", "post-4", { title: "Post 4", author___NODE: "author-3" }))
    const hedy = await deps(byAuthor, { name: "Hedy" })
    expect(hedy.data.allPost.nodes).toEqual([{ title: "Post 4" }])
    expect(hedy.nodes).toEqual(["author-1", "author-2", "author-3"])
    expect((await deps(byAuthor, { name: "Ada" })).nodes).toEqual([
      "author-1",
      "author-2",
      "author-3",
    ])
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

  it("tracks inline objects only when a resolver may look up root nodes", async () => {
    const tracked = () => {
      const doc = node("Doc", "doc-x", { meta: { title: "X" } }) as any
      trackInlineObjects(doc)
      return inlineObjectRoots.get(doc.meta)
    }
    freshState()
    // (until a schema is built)
    expect(tracked()).toBe("doc-x")
    actionsFor("site", "createSchemaCustomization").createTypes(`
      type Doc implements Node @dontInfer {
        meta: DocMeta
        author: Author @link
        date: Date @dateformat
      }
      type DocMeta { title: String }
      type Author implements Node @dontInfer { name: String }
    `)
    const { createNode } = actionsFor("site") as any
    await createNode(node("Author", "author-1", { name: "Ada" }))
    await createNode(node("Doc", "doc-1", { meta: { title: "A" }, author: "author-1" }))
    const plain = await deps(
      `{ allDoc(filter: { author: { name: { eq: "Ada" } } }) { nodes { meta { title } } } }`,
    )
    expect(plain.data.allDoc.nodes).toEqual([{ meta: { title: "A" } }])
    // built-in resolvers only (@link by id, @dateformat): nothing looks up the root of `meta`
    expect(tracked()).toBeUndefined()

    // a custom resolver may call findRootNodeAncestor
    freshState()
    actionsFor("site", "createSchemaCustomization").createTypes([
      `type Doc implements Node @dontInfer { meta: DocMeta }`,
      buildObjectType({
        name: "DocMeta",
        fields: {
          title: "String",
          root: {
            type: "String",
            resolve: (source: any, _args: any, context: any) =>
              context.nodeModel.findRootNodeAncestor(source)?.id,
          },
        },
      }),
    ] as any)
    await (actionsFor("site") as any).createNode(node("Doc", "doc-2", { meta: { title: "B" } }))
    const custom = await deps(`{ allDoc { nodes { meta { root } } } }`)
    expect(custom.data.allDoc.nodes).toEqual([{ meta: { root: "doc-2" } }])
    expect(tracked()).toBe("doc-x")

    // a custom resolveType gets the nodeModel too
    freshState()
    actionsFor("site", "createSchemaCustomization").createTypes([
      `type Doc implements Node @dontInfer { kind: String, block: Block }
       type BlockA { x: String }
       type BlockB { x: String }`,
      buildUnionType({
        name: "Block",
        types: ["BlockA", "BlockB"],
        resolveType: (value: any, context: any) =>
          context.nodeModel.findRootNodeAncestor(value)?.kind === "a" ? "BlockA" : "BlockB",
      }),
    ] as any)
    await (actionsFor("site") as any).createNode(
      node("Doc", "doc-4", { kind: "a", block: { x: "1" } }),
    )
    const union = await deps(`{ allDoc { nodes { block { __typename } } } }`)
    expect(union.data.allDoc.nodes).toEqual([{ block: { __typename: "BlockA" } }])
    expect(tracked()).toBe("doc-x")

    // and @proxy with fromNode (it reads a field of the root node)
    freshState()
    actionsFor("site", "createSchemaCustomization").createTypes(`
      type Doc implements Node @dontInfer { meta: DocMeta, slug: String }
      type DocMeta { slug: String @proxy(from: "slug", fromNode: true) }
    `)
    await (actionsFor("site") as any).createNode(
      node("Doc", "doc-3", { meta: { title: "C" }, slug: "/c/" }),
    )
    const proxied = await deps(`{ allDoc { nodes { meta { slug } } } }`)
    expect(proxied.data.allDoc.nodes).toEqual([{ meta: { slug: "/c/" } }])
    expect(tracked()).toBe("doc-x")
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

  const cachedPage = (p: string, extra: Partial<Page> = {}) =>
    ({ ...page(p), componentChunkName: "component---t", ...extra }) as Page

  it("reads cached results back byte for byte as the render worker wrote them", async () => {
    // (a renderer bundle that reports the static queries named in the page context)
    const ssrBundle = path.join(publicDir, "ssr.mjs")
    fs.writeFileSync(
      ssrBundle,
      "export const renderPage = async ({ pageData }) => ({ html: '', staticQueryHashes: pageData.result.pageContext.sq })\n",
    )
    const { renderBatch } = await createRenderer({
      ssrBundle,
      buildHash: "b",
      inlinePageData: false,
      inlineCss: false,
      publicDir,
      generator: "",
    })
    const around = '"result":{},"staticQueryHashes":["1"],"slicesMap":{}}'
    const cases: Array<[Page, unknown]> = [
      [
        cachedPage("/cached/plain/"),
        { data: { a: 1, b: [null, -0.5e-7] }, pageContext: { sq: [] } },
      ],
      [
        cachedPage("/cached/app/", { matchPath: "/cached/app/*" }),
        { pageContext: { sq: ["2961437231", "63159454"] } },
      ],
      // (keys and strings like the text around the result, characters JSON escapes and ones it doesn't)
      [
        cachedPage("/cached/ünïcode/"),
        {
          data: { staticQueryHashes: ["1"], [around]: around, s: "\u2028\ud800\n\\é😀", 2: 0 },
          pageContext: { sq: ["1"], id: "ü" },
        },
      ],
    ]
    const tasks = cases.map(([p, result]) => ({
      pagePath: p.path,
      componentChunkName: p.componentChunkName,
      matchPath: p.matchPath,
      resultJson: JSON.stringify(result),
      assets: { scripts: [], modulePreloads: [], stylesheets: [] },
      pageDataUrl: "",
      htmlFile: generateHtmlPath(publicDir, p.path),
      pageDataFile: generatePageDataPath(publicDir, p.path),
    }))
    expect((await renderBatch(tasks)).errors).toEqual([])
    for (const [i, [p]] of cases.entries()) {
      const cached = readCachedResult(publicDir, p)
      expect(cached?.resultJson).toBe(tasks[i]!.resultJson)
      // (the same as parsing the file)
      const file = JSON.parse(fs.readFileSync(generatePageDataPath(publicDir, p.path), "utf8"))
      expect(cached?.resultJson).toBe(JSON.stringify(file.result))
      expect(cached?.staticQueryHashes).toBe(JSON.stringify(file.staticQueryHashes))
    }
    // (taken out of the file as it is: parsing it would turn `1.0` into `1`)
    const verbatim = '{"data":{"a":1.0},"pageContext":{"sq":[]}}'
    expect((await renderBatch([{ ...tasks[0]!, resultJson: verbatim }])).errors).toEqual([])
    expect(readCachedResult(publicDir, cases[0]![0])?.resultJson).toBe(verbatim)

    // rendered again from its page-data.json: the file is written again only if it would change
    const task = tasks[1]!
    const written = fs.readFileSync(task.pageDataFile, "utf8")
    const rendersAgain = async () => {
      fs.utimesSync(task.pageDataFile, 946684800, 946684800)
      fs.utimesSync(task.htmlFile, 946684800, 946684800)
      const cached = readCachedResult(publicDir, cases[1]![0])!
      expect(cached.resultJson).toBe(task.resultJson)
      const again = { ...task, pageDataStaticQueryHashes: cached.staticQueryHashes }
      expect((await renderBatch([again])).errors).toEqual([])
      expect(fs.readFileSync(task.pageDataFile, "utf8")).toBe(written)
      expect(fs.statSync(task.htmlFile).mtimeMs).not.toBe(946684800000)
      return fs.statSync(task.pageDataFile).mtimeMs !== 946684800000
    }
    expect(await rendersAgain()).toBe(false)
    // (written with other static queries, e.g. before a template edit, or in another format)
    fs.writeFileSync(
      task.pageDataFile,
      written.replace('"staticQueryHashes":["2961437231","63159454"]', '"staticQueryHashes":[]'),
    )
    expect(await rendersAgain()).toBe(true)
    fs.writeFileSync(task.pageDataFile, JSON.stringify(JSON.parse(written), null, 2))
    expect(await rendersAgain()).toBe(true)
  })

  it("renders a task without a result from its page-data.json, or reports it missing", async () => {
    // (a renderer bundle that renders the result it got)
    const ssrBundle = path.join(publicDir, "ssr-echo.mjs")
    fs.writeFileSync(
      ssrBundle,
      "export const renderPage = async ({ pageData }) => ({ html: JSON.stringify(pageData.result), staticQueryHashes: [] })\n",
    )
    const { renderBatch } = await createRenderer({
      ssrBundle,
      buildHash: "b",
      inlinePageData: false,
      inlineCss: false,
      publicDir,
      generator: "",
    })
    const task = (p: Page, resultJson?: string) => ({
      pagePath: p.path,
      componentChunkName: p.componentChunkName,
      resultJson,
      assets: { scripts: [], modulePreloads: [], stylesheets: [] },
      pageDataUrl: "",
      htmlFile: generateHtmlPath(publicDir, p.path),
      pageDataFile: generatePageDataPath(publicDir, p.path),
    })
    const kept = cachedPage("/cached/read-by-renderer/")
    const gone = cachedPage("/cached/gone/")
    const result = '{"data":{"n":1.0},"pageContext":{}}'
    expect(await renderBatch([task(kept, result)])).toMatchObject({ rendered: 1, missing: [] })
    const pageData = fs.readFileSync(task(kept).pageDataFile, "utf8")
    fs.utimesSync(task(kept).pageDataFile, 946684800, 946684800)
    fs.rmSync(task(gone).pageDataFile, { force: true })
    const res = await renderBatch([task(kept), task(gone)])
    expect(res).toMatchObject({ rendered: 1, errors: [], missing: ["/cached/gone/"] })
    expect(fs.readFileSync(task(kept).htmlFile, "utf8")).toBe(JSON.stringify(JSON.parse(result)))
    // (the same page-data: not written again)
    expect(fs.readFileSync(task(kept).pageDataFile, "utf8")).toBe(pageData)
    expect(fs.statSync(task(kept).pageDataFile).mtimeMs).toBe(946684800000)
    expect(fs.existsSync(task(gone).htmlFile)).toBe(false)
  })

  it("lets the event loop run after every page (React's per-render callbacks hold the page)", async () => {
    // (like React's renderToPipeableStream: a callback per render that holds the request)
    const ssrBundle = path.join(publicDir, "ssr-scheduled.mjs")
    fs.writeFileSync(
      ssrBundle,
      [
        "export const ran = { n: 0 }",
        "export const renderPage = async ({ pageData }) => {",
        "  const held = JSON.stringify(pageData)",
        "  setImmediate(() => { if (held) ran.n++ })",
        "  return { html: '', staticQueryHashes: [] }",
        "}",
      ].join("\n"),
    )
    const { renderBatch } = await createRenderer({
      ssrBundle,
      buildHash: "b",
      inlinePageData: false,
      inlineCss: false,
      publicDir,
      generator: "",
    })
    const { ran } = await import(pathToFileURL(ssrBundle).href)
    const tasks = Array.from({ length: 20 }, (_, i) => {
      const p = cachedPage(`/cached/scheduled-${i}/`)
      return {
        pagePath: p.path,
        componentChunkName: p.componentChunkName,
        resultJson: '{"data":{},"pageContext":{}}',
        assets: { scripts: [], modulePreloads: [], stylesheets: [] },
        pageDataUrl: "",
        htmlFile: generateHtmlPath(publicDir, p.path),
        pageDataFile: generatePageDataPath(publicDir, p.path),
      }
    })
    // (also a task that fails, and one whose page has no page-data to read its result from)
    const gone = cachedPage("/cached/scheduled-gone/")
    tasks.push(
      { ...tasks[0]!, resultJson: "{" },
      {
        ...tasks[0]!,
        pagePath: gone.path,
        resultJson: undefined!,
        htmlFile: generateHtmlPath(publicDir, gone.path),
        pageDataFile: generatePageDataPath(publicDir, gone.path),
      },
    )
    const res = await renderBatch(tasks)
    expect(res).toMatchObject({ rendered: 20, missing: [gone.path] })
    expect(res.errors).toHaveLength(1)
    // every render's callback ran while the batch rendered, not after it
    expect(ran.n).toBe(20)
  })

  it("parses cached results of page-data.json in other formats, and ignores broken files", () => {
    const p = cachedPage("/cached/other/")
    const result = { data: { a: "b" }, pageContext: {} }
    const file = generatePageDataPath(publicDir, p.path)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const read = (text: string) => {
      fs.writeFileSync(file, text)
      return readCachedResult(publicDir, p)
    }
    const pageData = {
      componentChunkName: p.componentChunkName,
      path: p.path,
      result,
      staticQueryHashes: [],
      slicesMap: {},
    }
    const json = JSON.stringify(pageData)
    const cached = { resultJson: JSON.stringify(result) }
    expect(read(json)).toEqual({ ...cached, staticQueryHashes: "[]" })
    // rewritten by a plugin, or written before the page's fields changed (without static query
    // hashes: written again in any case)
    expect(read(JSON.stringify(pageData, null, 2))).toEqual(cached)
    expect(read(JSON.stringify({ ...pageData, extra: 1 }))).toEqual(cached)
    expect(read(JSON.stringify({ ...pageData, componentChunkName: "component---old" }))).toEqual(
      cached,
    )
    expect(read(JSON.stringify({ ...pageData, matchPath: "/cached/*" }))).toEqual(cached)
    // cut off, or without a result: its query runs again
    expect(read(json.slice(0, -1))).toBeUndefined()
    expect(read(json.replace(/"result":.*,"static/, '"static'))).toBeUndefined()
    expect(read("")).toBeUndefined()
    fs.rmSync(file)
    expect(readCachedResult(publicDir, p)).toBeUndefined()
  })

  it("applies the node changes of a run to the previous digests (in place)", () => {
    const states = computeNodeStates(nodesA)
    const changedA = node("Post", "a", { v: 2 })
    const changed: NodeChanges = { nodes: new Set(), types: new Set() }
    const count = applyNodeChanges(
      states,
      3,
      new Map<string, [string, string] | null>([
        ["a", [nodeDigest(changedA), "Post"]],
        ["b", null],
        ["new", ["d", "Tag"]],
        ["t", states.t!], // unchanged
        ["gone", null], // created and deleted by this run
      ]),
      changed,
    )
    expect(Object.keys(states).sort()).toEqual(["a", "new", "t"])
    expect(count).toBe(3)
    expect(states.a).toEqual([nodeDigest(changedA), "Post"])
    expect([...changed.nodes].sort()).toEqual(["a", "b", "new"])
    expect([...changed.types].sort()).toEqual(["Post", "Tag"])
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

describe("node state digests", () => {
  it("hashes exactly like createHash (persisted digests stay valid)", () => {
    const reference = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 16)
    let seed = 1
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647
    const inputs = ["", "a", "ä€😀", "\ud800 lone surrogate", "x".repeat(100_000)]
    for (let i = 0; i < 1000; i++) {
      const length = Math.floor(random() * 200)
      // ASCII, Latin-1, BMP and astral code points
      const max = [0x80, 0x100, 0xd800, 0x10ffff][i % 4]!
      let s = ""
      for (let k = 0; k < length; k++) s += String.fromCodePoint(Math.floor(random() * max))
      inputs.push(s)
    }
    for (const s of inputs) expect(hashString(s)).toBe(reference(s))
  })
})

describe("incremental node states", () => {
  const publicDir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-node-states-"))
  afterAll(() => fs.rmSync(publicDir, { recursive: true, force: true }))
  const query = "query { x }"
  const pages = Array.from({ length: 24 }, (_, i) => ({
    path: `/p${i}/`,
    componentPath: "/t.js",
    context: { i },
  })) as unknown as Page[]
  for (const page of pages) {
    const file = generatePageDataPath(publicDir, page.path)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, "{}")
  }
  const ids = [
    "__proto__",
    "constructor",
    "toString",
    ...Array.from({ length: 40 }, (_, i) => `n${i}`),
  ]
  const types = ["A", "B", "C"]
  // digests of nodes with these content digests (what reading all nodes computes)
  const contents = ["c0", "c1", "c2"]
  const digests = contents.map((c) =>
    nodeDigest({ parent: null, children: [], internal: { contentDigest: c } } as unknown as Node),
  )
  const copy = (states: NodeStates): NodeStates => Object.assign(Object.create(null), states)
  const entries = (states: NodeStates) =>
    Object.entries(states).sort(([a], [b]) => (a < b ? -1 : 1))
  const sorted = (changed: NodeChanges | undefined) => ({
    nodes: [...changed!.nodes].sort(),
    types: [...changed!.types].sort(),
  })
  const store = (states: NodeStates) => ({
    countNodes: () => Object.keys(states).length,
    iterateNodes: () =>
      Object.entries(states).map(
        ([id, [digest, type]]) =>
          ({
            id,
            parent: null,
            children: [],
            internal: { type, contentDigest: contents[digests.indexOf(digest)] },
          }) as Node,
      ),
  })

  // the previous algorithm: a copy with the changes applied, all nodes compared
  function reference(
    previous: QueryState,
    changes: Map<string, [string, string] | null>,
    actual: NodeStates,
  ) {
    let states = copy(previous.nodes)
    for (const [id, state] of changes) {
      if (state) states[id] = state
      else delete states[id]
    }
    if (Object.keys(states).length !== Object.keys(actual).length) states = copy(actual)
    const changed: NodeChanges = { nodes: new Set(), types: new Set() }
    for (const id in states) {
      const [digest, type] = states[id]!
      const before = previous.nodes[id]
      if (before && before[0] === digest && before[1] === type) continue
      changed.nodes.add(id)
      changed.types.add(type)
      if (before) changed.types.add(before[1])
    }
    for (const id in previous.nodes) {
      if (states[id]) continue
      changed.nodes.add(id)
      changed.types.add(previous.nodes[id]![1])
    }
    return { states, changed }
  }
  const classify = (previous: QueryState, nodes: NodeStates, changed: NodeChanges) =>
    classifyPages({
      pages,
      componentQueries: { "/t.js": query },
      previous,
      nodes,
      changed,
      schemaHash: "schema",
      publicDir,
    })
      .dirty.map((p) => p.path)
      .sort()

  it("classifies like comparing all nodes (seeded random changes)", () => {
    let seed = 42
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647
    const pick = <T>(list: T[]) => list[Math.floor(random() * list.length)]!
    const state = (): [string, string] => [pick(digests), pick(types)]
    let fallbacks = 0
    for (let round = 0; round < 300; round++) {
      const previous = createQueryState("schema", Object.create(null))
      for (const id of ids) if (random() < 0.6) previous.nodes[id] = state()
      if (random() < 0.5) previous.nodeCount = Object.keys(previous.nodes).length
      for (const page of pages) {
        const r = random()
        if (r < 0.1) continue // new page
        previous.pages[page.path] = {
          q: r < 0.15 ? "other" : pageQueryHash(page, query),
          r: "r",
          n: ids.filter(() => random() < 0.08),
          c: r > 0.9 ? ["*"] : types.filter(() => random() < 0.2),
        }
      }
      // this run: creates (also unchanged and retyped), deletes, delete + recreate
      const live = copy(previous.nodes)
      const changes = new Map<string, [string, string] | null>()
      const steps = Math.floor(random() * 12)
      for (let i = 0; i < steps; i++) {
        const id = pick(ids)
        const r = random()
        if (live[id] && r < 0.35) {
          delete live[id]
          changes.set(id, null)
        } else {
          live[id] = r < 0.5 && live[id] ? live[id]! : state()
          changes.set(id, live[id]!)
        }
      }
      // sometimes the store has changes that were not recorded (e.g. restored without actions)
      const actual = copy(live)
      if (random() < 0.3) {
        const id = pick(ids)
        if (actual[id] && random() < 0.5) delete actual[id]
        else actual[id] = state()
      }
      const expected = reference(previous, changes, actual)
      const base = { ...previous, nodes: copy(previous.nodes) }
      const current = currentNodeStates({ base, restored: true, changes, store: store(actual) })
      const counted = Object.keys(expected.states).length
      if (Object.keys(live).length === Object.keys(actual).length) {
        // consistent count: exactly the same result
        expect(entries(current.states)).toEqual(entries(expected.states))
        expect(current.count).toBe(counted)
        expect(sorted(current.changed)).toEqual(sorted(expected.changed))
        expect(classify(previous, current.states, current.changed!)).toEqual(
          classify(previous, expected.states, expected.changed),
        )
      } else {
        // all nodes read: at least the same changes and dirty pages
        fallbacks++
        expect(entries(current.states)).toEqual(entries(actual))
        expect(current.count).toBe(counted)
        for (const id of expected.changed.nodes) expect(current.changed!.nodes).toContain(id)
        for (const type of expected.changed.types) expect(current.changed!.types).toContain(type)
        const dirty = classify(previous, current.states, current.changed!)
        for (const p of classify(previous, expected.states, expected.changed))
          expect(dirty).toContain(p)
      }
    }
    expect(fallbacks).toBeGreaterThan(10)
  })

  it("starts cold builds from the recorded changes", () => {
    const changes = new Map<string, [string, string] | null>([
      ["a", ["d1", "A"]],
      ["b", null],
    ])
    const consistent = currentNodeStates({
      base: null,
      restored: false,
      changes,
      store: { countNodes: () => 1, iterateNodes: () => [] },
    })
    expect(consistent).toEqual({ states: { a: ["d1", "A"] }, count: 1 })
    const nodes = [node("A", "a", { v: 1 }), node("B", "x", { v: 1 })]
    const inconsistent = currentNodeStates({
      base: null,
      restored: false,
      changes,
      store: { countNodes: () => 2, iterateNodes: () => nodes },
    })
    expect(inconsistent.states).toEqual(computeNodeStates(nodes))
    expect(inconsistent.count).toBe(2)
    expect(inconsistent.changed).toBeUndefined()
  })

  it("reads node ids like __proto__ and constructor from the saved state", async () => {
    const file = path.join(publicDir, "query-state.json")
    const saved = createQueryState("schema", Object.create(null), 2)
    saved.nodes["__proto__"] = ["d1", "A"]
    saved.nodes["toString"] = ["d1", "B"]
    await writeQueryState(file, saved)
    const previous = readQueryState(file)!
    expect(Object.keys(previous.nodes).sort()).toEqual(["__proto__", "toString"])
    expect(previous.nodeCount).toBe(2)
    const changes = new Map<string, [string, string] | null>([
      ["__proto__", null],
      ["constructor", ["d1", "C"]],
    ])
    const current = currentNodeStates({
      base: previous,
      restored: true,
      changes,
      store: { countNodes: () => 2, iterateNodes: () => [] },
    })
    expect(current.count).toBe(2)
    expect(Object.keys(current.states).sort()).toEqual(["constructor", "toString"])
    expect(sorted(current.changed)).toEqual({
      nodes: ["__proto__", "constructor"],
      types: ["A", "C"],
    })
  })
})
