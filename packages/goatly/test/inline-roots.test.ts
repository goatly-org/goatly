import path from "node:path"
import { describe, expect, it } from "vitest"
import { graphql } from "../src/node/gql"
import { actionsFor, freshState } from "./helpers"
import { buildSchema, createGraphQLContext } from "../src/node/schema"
import { buildObjectType } from "../src/node/schema/type-builders"
import { inlineObjectStats } from "../src/node/schema/inline-objects"
import { executeStats } from "../src/node/query/execute"
import { runGraphQL } from "../src/node/query/graphql-runner"
import { createContentDigest } from "../src/node/utils/content-digest"
import type { Node } from "../src/node/types"

/**
 * Inline objects of nodes are tracked (`nodeModel.findRootNodeAncestor`) without walking every
 * node that is handed out: see the modes in schema/inline-objects.ts. A lookup finds what it found
 * when every node was walked – with goatly's executor and with graphql-js.
 */

function node(type: string, id: string, data: Record<string, unknown>): Node {
  return {
    id,
    parent: null,
    children: [],
    internal: { type, contentDigest: createContentDigest(data) },
    ...data,
  } as Node
}

const file = (id: string, absolutePath: string) =>
  node("File", id, {
    absolutePath,
    dir: path.dirname(absolutePath),
    name: path.basename(absolutePath, path.extname(absolutePath)),
    size: absolutePath.length,
  })

type Run = (query: string) => Promise<any>

/** goatly's executor (the query is planned: no fallback to graphql-js) */
const planned: Run = async (query) => {
  const { planned, fallbacks } = executeStats
  const result = await runGraphQL(query, {}, "/page")
  if (result.errors) throw new Error(result.errors.map((e) => e.message).join("\n"))
  expect(executeStats.planned).toBe(planned + 1)
  expect(executeStats.fallbacks).toBe(fallbacks)
  return result.data
}

const graphqlJs: Run = async (query) => {
  const result = await graphql({
    schema: await buildSchema(),
    source: query,
    contextValue: createGraphQLContext("/page"),
  })
  if (result.errors) throw new Error(result.errors.map((e) => e.message).join("\n"))
  // (prototype-less objects)
  return JSON.parse(JSON.stringify(result.data))
}

/** the nodes walked while `run` runs */
async function walkedBy<T>(run: () => Promise<T>): Promise<[T, number]> {
  const before = inlineObjectStats.walked
  const result = await run()
  return [result, inlineObjectStats.walked - before]
}

const executors: Array<[string, Run]> = [
  ["goatly's executor", planned],
  ["graphql-js", graphqlJs],
]

describe("inline object roots: goatly's own resolvers only", () => {
  async function site(docs = 3) {
    freshState()
    actionsFor("site", "createSchemaCustomization").createTypes(`
      type Doc implements Node @dontInfer {
        title: String
        frontmatter: DocFrontmatter
        author: Author @link
      }
      type DocFrontmatter { image: File @fileByRelativePath, caption: String }
      type Author implements Node @dontInfer { name: String, address: AuthorAddress }
      type AuthorAddress { city: String }
      type Post implements Node @dontInfer { doc: Doc @link, docs: [Doc] @link }
    `)
    const { createNode } = actionsFor("site") as any
    await createNode(file("file-md", "/content/doc.md"))
    await createNode(file("file-png", "/content/a.png"))
    await createNode(node("Author", "ada", { name: "Ada", address: { city: "London" } }))
    for (let i = 0; i < docs; i++)
      await createNode({
        ...node("Doc", `doc-${i}`, {
          title: `Doc ${i}`,
          frontmatter: { image: "./a.png", caption: `c${i}` },
          author: "ada",
        }),
        parent: "file-md",
      })
    for (let i = 0; i < docs; i++)
      await createNode(node("Post", `post-${i}`, { doc: `doc-${i}`, docs: [`doc-${i}`] }))
    await buildSchema()
  }

  for (const [name, run] of executors) {
    it(`finds the file of a relative path (${name})`, async () => {
      await site()
      const data = await run(
        `{ allDoc(sort: { title: ASC }) { nodes { frontmatter { image { name } } } } }`,
      )
      expect(data.allDoc.nodes).toEqual(
        Array.from({ length: 3 }, () => ({ frontmatter: { image: { name: "a" } } })),
      )
      expect(await run(`{ doc(id: { eq: "doc-1" }) { frontmatter { image { id } } } }`)).toEqual({
        doc: { frontmatter: { image: { id: "file-png" } } },
      })
    })

    it(`finds it for a filter and a sort (${name})`, async () => {
      await site()
      const data = await run(
        `{ allDoc(filter: { frontmatter: { image: { name: { eq: "a" } } } }, sort: { frontmatter: { image: { name: ASC } } }) { totalCount } }`,
      )
      expect(data.allDoc.totalCount).toBe(3)
    })
  }

  // (the query engine resolves the path itself, node by node: no executor completes the docs)
  for (const [name, run] of executors) {
    it(`finds it behind a link for distinct, group and max (${name})`, async () => {
      await site()
      for (const link of ["doc", "docs"]) {
        const image = (field: string) =>
          `{ ${link}: { frontmatter: { image: { ${field}: SELECT } } } }`
        const data = await run(
          `{ allPost { distinct(field: ${image("name")}) max(field: ${image("size")}) group(field: ${image("name")}) { fieldValue totalCount } } }`,
        )
        expect(data.allPost).toEqual({
          distinct: ["a"],
          max: "/content/a.png".length,
          group: [{ fieldValue: "a", totalCount: 3 }],
        })
      }
    })

    it(`finds it behind a link for a filter and a sort (${name})`, async () => {
      await site()
      const data = await run(
        `{ allPost(filter: { doc: { frontmatter: { image: { name: { eq: "a" } } } } }, sort: { docs: { frontmatter: { image: { name: ASC } } } }) { totalCount } }`,
      )
      expect(data.allPost.totalCount).toBe(3)
    })
  }

  it("walks only the nodes a lookup can concern", async () => {
    await site(40)
    // no field that looks up a root in the selection: no node is walked
    const [list, forList] = await walkedBy(() =>
      planned(
        `{ allDoc { nodes { id title frontmatter { caption } author { name address { city } } } } }`,
      ),
    )
    expect(list.allDoc.nodes).toHaveLength(40)
    expect(forList).toBe(0)
    // with one: the nodes whose objects are asked about – not the files, not the authors
    const [, forImages] = await walkedBy(() =>
      planned(`{ allDoc { nodes { author { name } frontmatter { image { name } } } } }`),
    )
    expect(forImages).toBe(40)
  })
})

describe("inline object roots: resolvers of plugins", () => {
  /** nodes that resolvers of the site keep from one query to another */
  let memo: Map<string, any>

  /**
   * A site like one sourced with gatsby-graphql-source-toolkit: references are resolved by
   * resolvers that read the node model. `Article.meta.root*` look up the root of their source.
   */
  async function site(
    options: { articles?: number; fileByRelativePath?: boolean; wrapper?: boolean } = {},
  ) {
    const { articles = 3 } = options
    memo = new Map()
    // (a resolver that wraps goatly's: it gets the nodes, not the executor)
    const wrapper = {
      name: "wrapper",
      module: {
        createResolvers: ({ createResolvers }: any) =>
          createResolvers({
            Query: {
              allArticle: {
                async resolve(source: any, args: any, context: any, info: any) {
                  const connection = await info.originalResolver(source, args, context, info)
                  for (const article of connection.nodes)
                    article.meta.seenBy = context.nodeModel.findRootNodeAncestor(article.meta)?.id
                  return connection
                },
              },
            },
          }),
      },
    }
    freshState(options.wrapper ? [wrapper] : [])
    const reference = (type: string) => ({
      type,
      resolve: (source: any, _args: any, context: any, info: any) =>
        context.nodeModel.getNodeById({ id: source[info.fieldName]?.remoteId, type }),
    })
    actionsFor("site", "createSchemaCustomization").createTypes([
      buildObjectType({
        name: "Article",
        interfaces: ["Node"],
        extensions: { infer: false },
        fields: {
          title: "String",
          author: reference("Author"),
          related: {
            type: "[Article]",
            resolve: (source: any, _args: any, context: any) =>
              context.nodeModel.getNodesByIds({ ids: source.related ?? [], type: "Article" }),
          },
          meta: "ArticleMeta",
          ...(options.fileByRelativePath
            ? {
                doc: { type: "Doc", extensions: { link: {} } },
                // (a path through the link, resolved by the node model)
                docImage: {
                  type: "String",
                  resolve: (source: any, _args: any, context: any) =>
                    context.nodeModel.getFieldValue(source, "doc.frontmatter.image.name"),
                },
                // (and one whose last resolver is the site's: it looks up its source's root)
                authorRoot: {
                  type: "String",
                  resolve: (source: any, _args: any, context: any) =>
                    context.nodeModel.getFieldValue(source, "memoized.address.root"),
                },
              }
            : {}),
          // an object of a node kept from an earlier query, without the node: the plugin tells
          // the node model about the node (Gatsby's API)
          keptAddress: {
            type: "String",
            resolve: (_source: any, _args: any, context: any) => {
              if (!memo.has("address")) {
                const author = context.nodeModel.getNodeById({ id: "ada" })
                context.nodeModel.trackInlineObjectsInRootNode(author)
                memo.set("address", author.address)
                return "kept"
              }
              return context.nodeModel.findRootNodeAncestor(memo.get("address"))?.id
            },
          },
          // a node kept from an earlier query
          memoized: {
            type: "Author",
            resolve: (_source: any, _args: any, context: any) => {
              if (!memo.has("author"))
                memo.set("author", context.nodeModel.getNodeById({ id: "ada" }))
              return memo.get("author")
            },
          },
        },
      }),
      buildObjectType({
        name: "ArticleMeta",
        fields: {
          kind: "String",
          seenBy: "String",
          root: {
            type: "String",
            resolve: (source: any, _args: any, context: any) =>
              context.nodeModel.findRootNodeAncestor(source)?.id,
          },
          // (the resolver keeps the object, not its node, while it waits)
          rootLater: {
            type: "String",
            resolve: async (source: any, _args: any, context: any) => {
              await new Promise((resolve) => setTimeout(resolve, 5))
              return context.nodeModel.findRootNodeAncestor(source)?.id
            },
          },
          // an object of a node the resolver read itself
          authorRoot: {
            type: "String",
            resolve: (_source: any, _args: any, context: any) =>
              context.nodeModel.findRootNodeAncestor(
                context.nodeModel.getNodeById({ id: "ada" }).address,
              )?.id,
          },
        },
      }),
      buildObjectType({
        name: "AuthorAddress",
        fields: {
          city: "String",
          root: {
            type: "String",
            resolve: (source: any, _args: any, context: any) =>
              context.nodeModel.findRootNodeAncestor(source)?.id,
          },
        },
      }),
      `type Author implements Node @dontInfer { name: String, address: AuthorAddress }`,
      ...(options.fileByRelativePath
        ? [
            `type Doc implements Node @dontInfer { frontmatter: DocFrontmatter }
             type DocFrontmatter { image: File @fileByRelativePath }
             type Note implements Node @dontInfer { writer: Author @link }`,
          ]
        : []),
    ] as any)
    const { createNode } = actionsFor("site") as any
    await createNode(node("Author", "ada", { name: "Ada", address: { city: "London" } }))
    for (let i = 0; i < articles; i++)
      await createNode(
        node("Article", `a${i}`, {
          title: `Article ${String(i).padStart(4, "0")}`,
          author: { remoteTypeName: "Author", remoteId: "ada" },
          related: i ? [`a${i - 1}`] : [],
          meta: { kind: i % 2 ? "odd" : "even" },
          ...(options.fileByRelativePath ? { doc: "doc-1" } : {}),
        }),
      )
    if (options.fileByRelativePath) {
      await createNode(file("file-md", "/content/doc.md"))
      await createNode(file("file-png", "/content/a.png"))
      await createNode({
        ...node("Doc", "doc-1", { frontmatter: { image: "./a.png" } }),
        parent: "file-md",
      })
      await createNode(node("Note", "note-1", { writer: "ada" }))
    }
    await buildSchema()
  }

  it("walks no node while no root is looked up", async () => {
    await site({ articles: 600 })
    const [data, walked] = await walkedBy(async () => {
      // (what createPages asks for, and a page: references resolved through the node model)
      const list = await planned(`{ allArticle { nodes { id title meta { kind } } } }`)
      const page = await planned(
        `{ article(id: { eq: "a7" }) { title author { name address { city } } related { title author { name } } } }`,
      )
      // (a filter and a sort on fields of resolvers: resolved for every article)
      const filtered = await planned(
        `{ allArticle(filter: { author: { name: { eq: "Ada" } } }, sort: [{ author: { name: ASC } }, { title: DESC }], limit: 1) { totalCount nodes { id } } }`,
      )
      return { list, page, filtered }
    })
    expect(data.list.allArticle.nodes).toHaveLength(600)
    expect(data.page.article).toEqual({
      title: "Article 0007",
      author: { name: "Ada", address: { city: "London" } },
      related: [{ title: "Article 0006", author: { name: "Ada" } }],
    })
    expect(data.filtered.allArticle).toEqual({ totalCount: 600, nodes: [{ id: "a599" }] })
    expect(walked).toBe(0)
  })

  for (const [name, run] of executors) {
    it(`finds the root of an object of the query's nodes (${name})`, async () => {
      await site()
      const data = await run(
        `{ allArticle(sort: { title: ASC }) { nodes { meta { root rootLater } related { meta { root } } author { address { root } } } } }`,
      )
      expect(data.allArticle.nodes).toEqual([
        {
          meta: { root: "a0", rootLater: "a0" },
          related: [],
          author: { address: { root: "ada" } },
        },
        {
          meta: { root: "a1", rootLater: "a1" },
          related: [{ meta: { root: "a0" } }],
          author: { address: { root: "ada" } },
        },
        {
          meta: { root: "a2", rootLater: "a2" },
          related: [{ meta: { root: "a1" } }],
          author: { address: { root: "ada" } },
        },
      ])
    })

    it(`finds the root of an object of a node the resolver read (${name})`, async () => {
      await site()
      expect(await run(`{ article(id: { eq: "a1" }) { meta { authorRoot } } }`)).toEqual({
        article: { meta: { authorRoot: "ada" } },
      })
    })

    it(`finds it for a filter and a sort on a resolver's field (${name})`, async () => {
      await site({ articles: 30 })
      const data = await run(
        `{ allArticle(filter: { meta: { root: { in: ["a3", "a4"] } } }, sort: { meta: { root: DESC } }) { nodes { id } } }`,
      )
      expect(data.allArticle.nodes).toEqual([{ id: "a4" }, { id: "a3" }])
    })

    it(`finds it for the nodes of a resolver that wraps goatly's (${name})`, async () => {
      await site({ wrapper: true })
      const data = await run(
        `{ allArticle(sort: { title: ASC }, limit: 2) { nodes { meta { seenBy } } } }`,
      )
      expect(data.allArticle.nodes).toEqual([
        { meta: { seenBy: "a0" } },
        { meta: { seenBy: "a1" } },
      ])
    })

    it(`finds it in a query that hands out more nodes than a node model remembers (${name})`, async () => {
      await site({ articles: 700 })
      const data = await run(
        `{ allArticle(sort: { title: ASC }) { nodes { related { title } meta { rootLater } } } }`,
      )
      expect(data.allArticle.nodes.map((article: any) => article.meta.rootLater)).toEqual(
        Array.from({ length: 700 }, (_, i) => `a${i}`),
      )
    })
  }

  for (const [name, run] of executors) {
    it(`finds the roots behind a link and a resolver in a path the node model resolves (${name})`, async () => {
      await site({ fileByRelativePath: true })
      // (the author is memoized by a query that looks up nothing)
      expect(await run(`{ article(id: { eq: "a0" }) { memoized { name } } }`)).toEqual({
        article: { memoized: { name: "Ada" } },
      })
      expect(await run(`{ article(id: { eq: "a1" }) { docImage authorRoot } }`)).toEqual({
        article: { docImage: "a", authorRoot: "ada" },
      })
      const field = `{ doc: { frontmatter: { image: { name: SELECT } } } }`
      expect(
        await run(
          `{ allArticle { distinct(field: ${field}) group(field: ${field}) { totalCount } } }`,
        ),
      ).toEqual({ allArticle: { distinct: ["a"], group: [{ totalCount: 3 }] } })
    })

    it(`finds the root a resolver of the site looks up behind a link (${name})`, async () => {
      await site({ fileByRelativePath: true })
      // (the first lookup of the process: the author is a node no executor completes)
      expect(
        await run(`{ allNote { distinct(field: { writer: { address: { root: SELECT } } }) } }`),
      ).toEqual({ allNote: { distinct: ["ada"] } })
    })
  }

  it("finds the root of an object of a memoized node a resolver returns", async () => {
    await site()
    // the node is read in a query that looks up nothing ...
    const [first, walked] = await walkedBy(() =>
      planned(`{ article(id: { eq: "a0" }) { memoized { name } } }`),
    )
    expect(first).toEqual({ article: { memoized: { name: "Ada" } } })
    expect(walked).toBe(0)
    expect(memo.get("author").id).toBe("ada")
    // ... and returned from the memo in a later one, which asks for the root of its object
    expect(
      await planned(`{ article(id: { eq: "a1" }) { memoized { address { root } } } }`),
    ).toEqual({
      article: { memoized: { address: { root: "ada" } } },
    })
  })

  it("knows the objects of a node a plugin told the node model to track", async () => {
    await site()
    const [first, walked] = await walkedBy(() =>
      planned(`{ article(id: { eq: "a0" }) { keptAddress } }`),
    )
    expect(first).toEqual({ article: { keptAddress: "kept" } })
    // (the author: walked when the plugin asked for it)
    expect(walked).toBe(1)
    expect(await planned(`{ article(id: { eq: "a1" }) { keptAddress } }`)).toEqual({
      article: { keptAddress: "ada" },
    })
  })

  it("walks every node from the first lookup on", async () => {
    await site({ articles: 20 })
    const list = `{ allArticle { nodes { title author { name } } } }`
    expect((await walkedBy(() => planned(list)))[1]).toBe(0)
    // the lookup walks the nodes of its query: the article, and the author its query read
    const [, forLookup] = await walkedBy(() =>
      planned(`{ article(id: { eq: "a3" }) { author { name } meta { root } } }`),
    )
    expect(forLookup).toBe(2)
    // from then on a node is walked when it is handed out, as Gatsby does: a plugin may keep an
    // object of it for a later query
    const [, afterwards] = await walkedBy(() => planned(list))
    expect(afterwards).toBeGreaterThanOrEqual(19)
  })

  it("walks the nodes goatly's own lookups concern when they are handed out", async () => {
    await site({ fileByRelativePath: true })
    // (kept by a plugin from one query ...)
    const context = createGraphQLContext("/a")
    const kept = context.nodeModel.getNodeById({ id: "doc-1" })!.frontmatter
    // ... to another: its root is known
    expect(createGraphQLContext("/b").nodeModel.findRootNodeAncestor(kept)?.id).toBe("file-md")
    expect(await planned(`{ doc(id: { eq: "doc-1" }) { frontmatter { image { id } } } }`)).toEqual({
      doc: { frontmatter: { image: { id: "file-png" } } },
    })
    // (the articles are still not walked)
    const [, walked] = await walkedBy(() => planned(`{ allArticle { nodes { author { name } } } }`))
    expect(walked).toBe(0)
  })
})
