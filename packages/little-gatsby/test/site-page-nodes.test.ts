import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest"
import { actionsFor, freshState } from "./helpers"
import {
  countNodes,
  getDataStore,
  getNode,
  getNodes,
  getNodesByType,
  iterateNodesByType,
} from "../src/node/datastore"
import { getNodeChangeCount, store } from "../src/node/redux"
import { waitForCascade } from "../src/node/api-runner"
import { buildSchema, createGraphQLContext } from "../src/node/schema"
import { graphql } from "../src/node/gql"
import { compileFiles } from "../src/node/query/compile"
import { getNodeAndSavePathDependency } from "../src/node/node-helpers"
import { createDataBridgePlugin } from "../src/node/internal-plugins/data-bridge"
import { mergeRunResults, type QueryWorkersRunResult } from "../src/node/build/query-workers"
import {
  createSitePageDeferrals,
  LAZY_SITE_PAGE_NODES_ENV,
  materializedChanges,
  readSitePageNodes,
  readSitePageRecord,
  resetSitePageNodes,
  sitePageNodeMisses,
  sitePageNodesCreated,
  sitePageNodesDependedOn,
  sitePageNodesWereRead,
  startSitePageNodes,
  startWorkerSitePageNodes,
  withoutSitePageReads,
  writeSitePageRecord,
} from "../src/node/site-page-nodes"
import { createContentDigest } from "../src/node/utils/content-digest"
import type { FlattenedPlugin } from "../src/node/types"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-sitepage-"))
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))
const component = path.join(dir, "page.js")
fs.writeFileSync(component, "export default () => null\n")

const dataBridge = createDataBridgePlugin()
/** the SitePage nodes in the store (without reading them) */
const storedSitePages = () =>
  getDataStore().getNodeIdsByType!("SitePage").map((id) => id.slice("SitePage ".length))

function createPages(paths: string[], context: Record<string, unknown> = {}) {
  const { createPage } = actionsFor("pages", "createPages")
  for (const p of paths) createPage({ path: p, component, context: { p, ...context } })
}

const post = (id: string, data: Record<string, unknown> = {}) => ({
  id,
  slug: `/${id}/`,
  ...data,
  parent: null,
  children: [],
  internal: { type: "Post", contentDigest: createContentDigest({ id, ...data }) },
})

/** Post nodes, the SitePage type (like in a real build) and the given type definitions */
async function schemaWithPosts(typeDefs?: string) {
  const { createNode } = actionsFor("src")
  for (const id of ["a", "b"]) await createNode(post(id))
  dataBridge.module.createSchemaCustomization!({
    actions: actionsFor("internal-data-bridge", "createSchemaCustomization"),
  } as any)
  if (typeDefs) actionsFor("site", "createSchemaCustomization").createTypes(typeDefs)
  return buildSchema()
}

const run = (schema: any, source: string) =>
  graphql({ schema, source, contextValue: createGraphQLContext("/page") })

/** a page component file with a page query */
function pageFile(name: string, query: string) {
  const file = path.join(dir, `${name}.js`)
  fs.writeFileSync(
    file,
    `import { graphql } from "gatsby"\nexport default () => null\nexport const query = graphql\`${query}\`\n`,
  )
  return file
}

describe("SitePage nodes", () => {
  beforeEach(() => freshState())

  it("are created on the first read, for all pages in page order, and by createPage after that", () => {
    createPages(["/b/", "/a/", "/c/"])
    expect(storedSitePages()).toEqual([])
    expect(sitePageNodesCreated()).toBe(false)
    const changes = getNodeChangeCount()
    expect(getNodesByType("SitePage").map((n) => n.path)).toEqual(["/b/", "/a/", "/c/"])
    expect(materializedChanges()).toBe(3)
    expect(getNodeChangeCount() - changes).toBe(3)
    expect(sitePageNodesWereRead()).toBe(true)
    createPages(["/d/"])
    expect(storedSitePages()).toEqual(["/b/", "/a/", "/c/", "/d/"])
    // (createPage's own nodes are no materialized changes)
    expect(materializedChanges()).toBe(3)
    expect(getNode("SitePage /a/")).toMatchObject({
      path: "/a/",
      pageContext: { p: "/a/" },
      internal: { type: "SitePage", owner: "internal-data-bridge" },
    })
    expect(getNode("SitePage /a/")!.context).toBeUndefined()
    expect(getNode("SitePage /a/")!.updatedAt).toBeUndefined()
  })

  it("are the nodes createPage creates when they are read from the start", () => {
    readSitePageNodes("a test")
    createPages(["/a/"])
    const eager = getNode("SitePage /a/")!
    freshState()
    createPages(["/a/"])
    const lazy = getNode("SitePage /a/")!
    expect(lazy).toEqual(eager)
  })

  it("of unchanged pages are touched when created later (no change), changed ones replaced", () => {
    readSitePageNodes("a test")
    createPages(["/a/", "/b/"])
    // a later run that hasn't read them yet, with the nodes of the first one in the store
    resetSitePageNodes()
    createPages(["/a/"])
    createPages(["/b/"], { changed: true })
    const changes = getNodeChangeCount()
    expect(getNode("SitePage /b/")!.pageContext).toEqual({ p: "/b/", changed: true })
    expect(materializedChanges()).toBe(1)
    expect(getNodeChangeCount() - changes).toBe(1)
  })

  it.each<[string, () => unknown]>([
    ['getNode("SitePage …")', () => getNode("SitePage /a/")],
    ["getNodes()", () => getNodes()],
    ['getNodesByType("SitePage")', () => getNodesByType("SitePage")],
    ["countNodes()", () => countNodes()],
    ['countNodes("SitePage")', () => countNodes("SitePage")],
    ['iterateNodesByType("SitePage")', () => [...iterateNodesByType("SitePage")]],
    ["getNodeAndSavePathDependency", () => getNodeAndSavePathDependency("SitePage /a/", "/x/")],
  ])("are created for reads by plugins: %s", (_name, read) => {
    createPages(["/a/", "/b/"])
    expect(storedSitePages()).toEqual([])
    read()
    expect(storedSitePages()).toEqual(["/a/", "/b/"])
  })

  it("are not created by other reads, nor by little-gatsby's own SitePage code", async () => {
    createPages(["/a/", "/b/"])
    expect(getNode("post-1")).toBeUndefined()
    expect(getNode(undefined as any)).toBeUndefined()
    expect(getNodesByType("Post")).toEqual([])
    expect(countNodes("Post")).toBe(0)
    expect([...iterateNodesByType("Post")]).toEqual([])
    // createPage again, deletePage
    createPages(["/a/"])
    actionsFor("pages", "createPages").deletePage({ path: "/b/" })
    expect(withoutSitePageReads(() => getNodesByType("SitePage"))).toEqual([])
    await waitForCascade()
    expect(storedSitePages()).toEqual([])
    expect(sitePageNodesWereRead()).toBe(false)
  })

  it("are created for node actions on SitePage nodes", () => {
    createPages(["/a/", "/b/"])
    // (by id: the node exists first)
    actionsFor("pages").deleteNode("SitePage /a/")
    expect(storedSitePages()).toEqual(["/b/"])

    freshState()
    createPages(["/a/"])
    const { createNodeField } = actionsFor("fields", "createPages")
    createNodeField({
      node: { id: "SitePage /a/", internal: {} } as any,
      name: "lang",
      value: "en",
    })
    expect(getNode("SitePage /a/")!.fields).toEqual({ lang: "en" })

    freshState()
    createPages(["/a/"])
    const { createNode, createParentChildLink } = actionsFor("src")
    void createNode(post("child", { parent: "SitePage /a/" }))
    createParentChildLink({
      parent: { id: "SitePage /a/", children: [] } as any,
      child: getNode("child")!,
    })
    expect(getNode("SitePage /a/")!.children).toEqual(["child"])
  })

  it("exist for onCreatePage of their page", async () => {
    const seen: unknown[] = []
    freshState([
      {
        name: "reader",
        module: {
          onCreatePage: ({ page, getNode }: any) =>
            void seen.push(getNode(`SitePage ${page.path}`)?.path),
        },
      },
    ])
    createPages(["/a/", "/b/"])
    await waitForCascade()
    expect(seen).toEqual(["/a/", "/b/"])
  })

  it("are created for queries of SitePage nodes, not for queries of other types", async () => {
    createPages(["/a/", "/b/"])
    const schema = await schemaWithPosts()
    expect((await run(schema, `{ allPost { nodes { slug } } }`)).data).toEqual({
      allPost: { nodes: [{ slug: "/a/" }, { slug: "/b/" }] },
    })
    expect(storedSitePages()).toEqual([])
    // the type is listed without creating its nodes
    const nodeModel = createGraphQLContext("/page").nodeModel
    expect(nodeModel.getTypes()).toContain("SitePage")
    expect(storedSitePages()).toEqual([])
    expect((await run(schema, `{ allSitePage { totalCount nodes { path } } }`)).data).toEqual({
      allSitePage: { totalCount: 2, nodes: [{ path: "/a/" }, { path: "/b/" }] },
    })
  })

  it.each<[string, string, unknown]>([
    ["sitePage", `{ sitePage(path: { eq: "/b/" }) { path } }`, { sitePage: { path: "/b/" } }],
    [
      "a link to SitePage nodes",
      `{ post(id: { eq: "a" }) { page { path } } }`,
      { post: { page: { path: "/a/" } } },
    ],
    [
      "an interface SitePage implements",
      `{ allListed(filter: { path: { eq: "/a/" } }) { nodes { path } } }`,
      { allListed: { nodes: [{ path: "/a/" }] } },
    ],
  ])("are created for queries through %s", async (_name, query, data) => {
    createPages(["/a/", "/b/"])
    const schema = await schemaWithPosts(`
      interface Listed implements Node @nodeInterface { id: ID! path: String }
      type SitePage implements Node & Listed { path: String! }
      type Post implements Node { slug: String page: SitePage @link(by: "path", from: "slug") }
    `)
    expect(storedSitePages()).toEqual([])
    const result = await run(schema, query)
    expect(result.errors).toBeUndefined()
    expect(result.data).toEqual(data)
  })

  it.each<[string, (m: any) => unknown]>([
    ["findAll", (m) => m.findAll({ type: "SitePage" }).then((r: any) => [...r.entries])],
    ["findOne", (m) => m.findOne({ type: "SitePage" }).then((n: any) => [n])],
    ["runQuery", (m) => m.runQuery({ type: "SitePage", query: {} })],
    ["getAllNodes", (m) => m.getAllNodes({ type: "SitePage" })],
    ["getAllNodes()", (m) => m.getAllNodes().filter((n: any) => n.internal.type === "SitePage")],
    ["getNodeById", (m) => [m.getNodeById({ id: "SitePage /a/" })]],
    ["getNodesByIds", (m) => m.getNodesByIds({ ids: ["SitePage /a/"] })],
    [
      "the Node interface",
      (m) =>
        m
          .findAll({ type: "Node" })
          .then((r: any) => [...r.entries].filter((n: any) => n.internal.type === "SitePage")),
    ],
  ])("are created for nodeModel reads (%s)", async (_name, read) => {
    createPages(["/a/"])
    await schemaWithPosts()
    const nodes: any = await read(createGraphQLContext("/page").nodeModel)
    expect(nodes.map((n: any) => n.path)).toEqual(["/a/"])
  })

  it("are created for setFieldsOnGraphQLNodeType reading the nodes of SitePage", async () => {
    const seen: string[][] = []
    const reader: Partial<FlattenedPlugin> = {
      name: "reader",
      module: {
        setFieldsOnGraphQLNodeType: ({ type }: any) => {
          if (type.name === "SitePage") seen.push(type.nodes.map((n: any) => n.path))
          return {}
        },
      },
    }
    freshState([reader])
    createPages(["/a/"])
    await schemaWithPosts()
    expect(seen).toEqual([["/a/"]])
  })

  it("are created when a compiled page or static query selects them", async () => {
    const link = `type Post implements Node { page: SitePage @link(by: "path", from: "slug") }`
    createPages(["/a/"])
    await schemaWithPosts(link)
    const posts = pageFile("posts", `{ allPost { nodes { slug } } }`)
    await compileFiles([posts], [posts])
    expect(storedSitePages()).toEqual([])
    // a fragment on the connection, in another file
    const fragment = path.join(dir, "fragment.js")
    fs.writeFileSync(
      fragment,
      `import { graphql } from "gatsby"\nexport const f = graphql\`fragment PagePaths on SitePageConnection { nodes { path } }\`\n`,
    )
    const pages = pageFile("pages", `{ allSitePage { ...PagePaths } }`)
    await compileFiles([posts, pages, fragment], [posts, pages])
    expect(storedSitePages()).toEqual(["/a/"])

    for (const [name, query] of [
      ["count", `{ allSitePage { totalCount } }`],
      ["linked", `{ allPost { nodes { page { path } } } }`],
      ["fragment on SitePage", `{ allPost { nodes { parent { ... on SitePage { path } } } } }`],
    ]) {
      freshState()
      createPages(["/a/"])
      await schemaWithPosts(link)
      const file = pageFile(name!, query!)
      await compileFiles([file], [file])
      expect(storedSitePages(), name).toEqual(["/a/"])
    }

    freshState()
    createPages(["/a/"])
    await schemaWithPosts(link)
    const file = path.join(dir, "static.js")
    fs.writeFileSync(
      file,
      `import { graphql, useStaticQuery } from "gatsby"\nexport default () => useStaticQuery(graphql\`query Static { sitePage(path: { eq: "/a/" }) { path } }\`)\n`,
    )
    await compileFiles([file], [])
    expect(storedSitePages()).toEqual(["/a/"])
  })

  it("of deleted pages are deleted", () => {
    createPages(["/a/", "/b/"])
    getNodesByType("SitePage")
    actionsFor("pages", "createPages").deletePage({ path: "/a/" })
    expect(storedSitePages()).toEqual(["/b/"])
    expect([...store.getState().pages.keys()]).toEqual(["/b/"])
  })
})

describe("SitePage nodes in query workers", () => {
  beforeEach(() => freshState())
  afterEach(() => resetSitePageNodes())

  it("are not created: reads that find none are counted", async () => {
    createPages(["/a/"])
    const schema = await schemaWithPosts()
    startWorkerSitePageNodes({ available: false })
    expect(getNode("SitePage /a/")).toBeUndefined()
    expect(getNodesByType("SitePage")).toEqual([])
    expect(getNodes().filter((n) => n.internal.type === "SitePage")).toEqual([])
    expect((await run(schema, `{ allSitePage { totalCount } }`)).data).toEqual({
      allSitePage: { totalCount: 0 },
    })
    expect(sitePageNodeMisses()).toBe(4)
    expect(sitePageNodesWereRead()).toBe(true)
    expect(storedSitePages()).toEqual([])
    // other reads are no misses, and the type is listed
    getNodesByType("Post")
    expect(sitePageNodeMisses()).toBe(4)
    expect(createGraphQLContext("/page").nodeModel.getTypes()).toContain("SitePage")
    // (nothing to create in workers)
    readSitePageNodes("a test")
    expect(storedSitePages()).toEqual([])
  })

  it("only report reads when their nodes have them", () => {
    startWorkerSitePageNodes({ available: true })
    expect(sitePageNodesWereRead()).toBe(false)
    getNodesByType("SitePage")
    expect(sitePageNodesWereRead()).toBe(true)
    expect(sitePageNodeMisses()).toBe(0)
  })

  it("leave the pages whose queries read them (and of queries running meanwhile) to the main thread", () => {
    startWorkerSitePageNodes({ available: false })
    const deferrals = createSitePageDeferrals()
    expect(deferrals.skip(0)).toBe(false)
    // a query that read none
    let start = deferrals.start()
    expect(deferrals.missed(start, 0)).toBe(false)
    // two queries running at the same time, one of them reads SitePage nodes
    const first = deferrals.start()
    const second = deferrals.start()
    getNode("SitePage /a/")
    const later = deferrals.start()
    expect(deferrals.missed(first, 1)).toBe(true)
    expect(deferrals.missed(second, 2)).toBe(true)
    // (one that started after the read, and read none)
    expect(deferrals.missed(later, 3)).toBe(false)
    // later pages with these queries are left without running them, other queries run
    expect([0, 1, 2, 3].map((q) => deferrals.skip(q))).toEqual([false, true, true, false])
    start = deferrals.start()
    expect(deferrals.missed(start, 0)).toBe(false)
    // a query that ran without a read before: its page is left, its later pages still run
    const clean = deferrals.start()
    getNodesByType("SitePage")
    expect(deferrals.missed(clean, 3)).toBe(true)
    expect(deferrals.skip(3)).toBe(false)
  })

  it("leave every page when they were read while the worker started", () => {
    startWorkerSitePageNodes({ available: false })
    getNodesByType("SitePage")
    const deferrals = createSitePageDeferrals()
    expect(deferrals.skip(0)).toBe(true)
    expect(deferrals.skip(7)).toBe(true)
  })

  it("leave no page when their nodes have them", () => {
    startWorkerSitePageNodes({ available: true })
    getNodesByType("SitePage")
    const deferrals = createSitePageDeferrals()
    const start = deferrals.start()
    getNodesByType("SitePage")
    expect(deferrals.missed(start, 0)).toBe(false)
    expect(deferrals.skip(0)).toBe(false)
  })

  it("are built in a second run: the results of both runs", () => {
    const span = (ms: number, start: number, end: number) => ({ ms, start, end })
    const result = (o: Partial<QueryWorkersRunResult>): QueryWorkersRunResult => ({
      queryErrors: [],
      queries: [],
      render: { rendered: 0, skipped: 0, digests: {}, errors: [] },
      timings: { query: span(0, 0, 0), render: span(0, 0, 0), ready: 0, handled: 0, renderJob: 0 },
      unfinished: [],
      deferred: [],
      sitePagesRead: false,
      workers: { initial: 2, min: 2, peak: 2, added: 0, retired: 0, shed: 0 },
      recovered: 0,
      ...o,
    })
    const first = result({
      queries: [["/a/", "r1", [], []]],
      render: { rendered: 1, skipped: 2, digests: { "/a/": "d1" }, errors: [] },
      timings: {
        query: span(10, 100, 200),
        render: span(5, 150, 250),
        ready: 90,
        handled: 200,
        renderJob: 140,
      },
      deferred: [{ page: { path: "/b/" } as any }],
      sitePagesRead: true,
    })
    const second = result({
      queries: [["/b/", "r2", ["SitePage /a/"], ["SitePage"]]],
      render: { rendered: 1, skipped: 0, digests: { "/b/": "d2" }, errors: [] },
      timings: {
        query: span(3, 300, 320),
        render: span(2, 310, 330),
        ready: 290,
        handled: 320,
        renderJob: 295,
      },
      recovered: 1,
    })
    expect(mergeRunResults(first, second)).toEqual(
      result({
        queries: [...first.queries, ...second.queries],
        render: { rendered: 2, skipped: 2, digests: { "/a/": "d1", "/b/": "d2" }, errors: [] },
        timings: {
          query: span(13, 100, 320),
          render: span(7, 150, 330),
          ready: 90,
          handled: 320,
          renderJob: 140,
        },
        sitePagesRead: true,
        recovered: 1,
      }),
    )
  })
})

describe("SitePage nodes across builds", () => {
  const cacheDir = path.join(dir, "cache")
  const record = () =>
    JSON.parse(fs.readFileSync(path.join(cacheDir, "data", "site-page-nodes.json"), "utf8"))
  beforeEach(() => {
    freshState()
    fs.rmSync(cacheDir, { recursive: true, force: true })
  })
  afterEach(() => {
    delete process.env[LAZY_SITE_PAGE_NODES_ENV]
  })

  it("are created from the start after a build that read them, when its nodes were restored", () => {
    getNodesByType("SitePage")
    writeSitePageRecord(cacheDir)
    expect(record()).toEqual({ version: 1, wanted: true })

    resetSitePageNodes()
    startSitePageNodes({ cacheDir, restored: true })
    expect(sitePageNodesCreated()).toBe(true)
    createPages(["/a/"])
    expect(storedSitePages()).toEqual(["/a/"])
    // reads are still noticed (the next build wants them, too)
    expect(sitePageNodesWereRead()).toBe(false)
    getNodesByType("SitePage")
    expect(sitePageNodesWereRead()).toBe(true)

    // without the nodes (e.g. the cache key changed) they are created when read
    freshState()
    startSitePageNodes({ cacheDir, restored: false })
    createPages(["/a/"])
    expect(storedSitePages()).toEqual([])
  })

  it("are not created from the start after a build that didn't read them", () => {
    startSitePageNodes({ cacheDir, restored: true })
    writeSitePageRecord(cacheDir)
    expect(record()).toEqual({ version: 1, wanted: false })
    expect(readSitePageRecord(cacheDir)).toBe(false)
    resetSitePageNodes()
    startSitePageNodes({ cacheDir, restored: true })
    createPages(["/a/"])
    expect(storedSitePages()).toEqual([])
    // nor without a record (e.g. after upgrading), with another version or a broken one
    for (const content of [undefined, `{"version":2,"wanted":true}`, "{"]) {
      fs.rmSync(path.join(cacheDir, "data"), { recursive: true, force: true })
      if (content !== undefined) {
        fs.mkdirSync(path.join(cacheDir, "data"))
        fs.writeFileSync(path.join(cacheDir, "data", "site-page-nodes.json"), content)
      }
      expect(readSitePageRecord(cacheDir), content).toBe(false)
    }
  })

  it("are wanted by the next build when the page queries depend on them", () => {
    const pages = (n: string[], c: string[]) => ({ "/x/": { n, c }, "/y/": { n: [], c: [] } })
    expect(sitePageNodesDependedOn(pages(["post-1"], ["Post"]))).toBe(false)
    writeSitePageRecord(cacheDir)
    expect(record().wanted).toBe(false)
    for (const [n, c] of [
      [["SitePage /a/"], []],
      [[], ["SitePage"]],
      // (every node type)
      [[], ["*"]],
    ]) {
      resetSitePageNodes()
      expect(sitePageNodesDependedOn(pages(n!, c!)), `${n} ${c}`).toBe(true)
      writeSitePageRecord(cacheDir)
      expect(record().wanted).toBe(true)
    }
  })

  it("count reads before the start (e.g. in onPreInit)", () => {
    getNodes()
    startSitePageNodes({ cacheDir, restored: false })
    createPages(["/a/"])
    expect(storedSitePages()).toEqual(["/a/"])
  })

  it(`are created from the start with ${LAZY_SITE_PAGE_NODES_ENV}=false`, () => {
    process.env[LAZY_SITE_PAGE_NODES_ENV] = "false"
    startSitePageNodes({ cacheDir, restored: false })
    expect(sitePageNodesCreated()).toBe(true)
    createPages(["/a/", "/b/"])
    expect(storedSitePages()).toEqual(["/a/", "/b/"])
    // (only wanted by the next build when read)
    writeSitePageRecord(cacheDir)
    expect(record().wanted).toBe(false)
    // other values keep them lazy
    for (const value of ["true", "0", ""]) {
      freshState()
      process.env[LAZY_SITE_PAGE_NODES_ENV] = value
      startSitePageNodes({ cacheDir, restored: false })
      createPages(["/a/"])
      expect(storedSitePages(), value).toEqual([])
    }
  })
})
