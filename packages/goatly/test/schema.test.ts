import { describe, expect, it, beforeEach, vi } from "vitest"
import { graphql } from "../src/node/gql"
import { freshState, actionsFor } from "./helpers"
import {
  buildSchema,
  createGraphQLContext,
  getInferenceMetadata,
  setInferenceSnapshot,
} from "../src/node/schema"
import { createContentDigest } from "../src/node/utils/content-digest"
import { store } from "../src/node/redux"
import { reporter } from "../src/node/reporter"
import { getDataStore } from "../src/node/datastore"

async function q(query: string, variables?: Record<string, unknown>) {
  const schema = await buildSchema()
  const result = await graphql({
    schema,
    source: query,
    variableValues: variables,
    contextValue: createGraphQLContext("/"),
  })
  if (result.errors) throw new Error(result.errors.map((e) => e.message).join("\n"))
  return result.data as any
}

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
    internal: { type, contentDigest: createContentDigest(data) },
    ...data,
  }
}

describe("schema", () => {
  beforeEach(() => freshState())

  it("infers again only the node types that changed since the last schema build", async () => {
    const { createNode } = actionsFor()
    await createNode(node("A", "a1", { x: 1 }))
    await createNode(node("B", "b1", { y: "s" }))
    await buildSchema()
    const ds = getDataStore() as any
    const scanned: string[] = []
    const iterate = ds.iterateNodesByType.bind(ds)
    ds.iterateNodesByType = (t: string) => (scanned.push(t), iterate(t))
    await createNode(node("A", "a2", { x: 2, z: true }))
    const schema = await buildSchema()
    expect(scanned.filter((t) => t === "A" || t === "B")).toEqual(["A"])
    expect(Object.keys((schema.getType("A") as any).getFields())).toContain("z")
    expect(Object.keys((schema.getType("B") as any).getFields())).toContain("y")
    // nothing changed: nothing is scanned
    scanned.length = 0
    await buildSchema()
    expect(scanned.filter((t) => t === "A" || t === "B")).toEqual([])
  })

  it("sanitizes field names that start with __ (e.g. __typename), like Gatsby", async () => {
    const { createNode } = actionsFor("p")
    await createNode(
      node("Remote", "r1", {
        __typename: "RemotePost",
        __meta_info: "m",
        author: { __typename: "RemoteAuthor", name: "Ada" },
        "1st": 1,
      }),
    )
    const data = await q(`{
      remote(id: { eq: "r1" }) { _xtypename _xmetaxinfo _1st author { _xtypename name } }
      allRemote(filter: { _xtypename: { eq: "RemotePost" } }, sort: { author: { _xtypename: ASC } }) {
        nodes { id }
      }
    }`)
    expect(data.remote).toEqual({
      _xtypename: "RemotePost",
      _xmetaxinfo: "m",
      _1st: 1,
      author: { _xtypename: "RemoteAuthor", name: "Ada" },
    })
    expect(data.allRemote.nodes).toEqual([{ id: "r1" }])
  })

  it("picks one key for keys that become the same field, like Gatsby, and warns", async () => {
    const warn = vi.spyOn(reporter, "warn").mockImplementation(() => {})
    const { createNode } = actionsFor("p")
    await createNode(node("Writer", "w1", { name: "Ada" }))
    await createNode(
      node("Clash", "c1", {
        // the key that needs no sanitizing wins (whatever the order)
        __typename: "proxied",
        _xtypename: "canonical",
        // neither: the first in sorted order ("x-y" < "x.y")
        "x.y": "dot",
        "x-y": "dash",
        // a ___NODE link wins over a plain value
        author: "Ada",
        author___NODE: "w1",
        nested: { "a-b": 1, a_b: 2 },
      }),
    )
    const data = await q(
      `{ clash(id: { eq: "c1" }) { _xtypename x_y author { name } nested { a_b } } }`,
    )
    expect(data.clash).toEqual({
      _xtypename: "canonical",
      x_y: "dash",
      author: { name: "Ada" },
      nested: { a_b: 2 },
    })
    const messages = warn.mock.calls.map((c) => String(c[0]))
    expect(messages).toContain(
      "Multiple node fields resolve to the same GraphQL field `Clash._xtypename` - [`__typename`, `_xtypename`]. The field uses `_xtypename`.",
    )
    expect(messages).toContain(
      "Multiple node fields resolve to the same GraphQL field `Clash.x_y` - [`x.y`, `x-y`]. The field uses `x-y`.",
    )
    expect(messages).toContain(
      "Multiple node fields resolve to the same GraphQL field `Clash.author` - [`author___NODE`, `author`]. The field uses `author___NODE`.",
    )
    expect(messages).toContain(
      "Multiple node fields resolve to the same GraphQL field `Clash.nested.a_b` - [`a-b`, `a_b`]. The field uses `a_b`.",
    )
    // (no conflicting types warning for author: its value and its link are separate candidates)
    expect(messages.some((m) => m.includes("conflicting field types"))).toBe(false)
  })

  it("only lets keys with a value compete for a field, like Gatsby's example object", async () => {
    const warn = vi.spyOn(reporter, "warn").mockImplementation(() => {})
    const { createNode } = actionsFor("p")
    await createNode(
      node("Sparse", "s1", {
        // the canonical key is always null: the other key's values make the field
        foo_bar: null,
        "foo-bar": "x",
        // the first key in sorted order ("a b" < "a-b") has no value
        "a b": null,
        "a-b": "y",
        // an object with only null fields has no value either
        "my meta": { a: null },
        "my-meta": { b: 1 },
        // conflicting types: left out (and reported), the other key makes the field
        c_d: "s",
        "c-d": "z",
      }),
    )
    await createNode(node("Sparse", "s2", { c_d: 3, "c-d": "w" }))
    const data = await q(`{ sparse(id: { eq: "s1" }) { foo_bar a_b my_meta { b } c_d } }`)
    expect(data.sparse).toEqual({ foo_bar: "x", a_b: "y", my_meta: { b: 1 }, c_d: "z" })
    const messages = warn.mock.calls.map((c) => String(c[0]))
    // only one key had a value: no warning about multiple keys
    expect(messages.filter((m) => m.startsWith("Multiple node fields"))).toEqual([])
    expect(
      messages.some((m) => m.includes("conflicting field types") && m.includes("Sparse.c_d")),
    ).toBe(true)
  })

  it("looks up mapping by GraphQL field names, like Gatsby (and by data keys, as before)", async () => {
    store.dispatch({
      type: "SET_SITE_CONFIG",
      payload: {
        ...store.getState().config,
        mapping: {
          "Book.meta._xauthor": "Writer.name",
          "Book.co_editor": "Writer",
          // a selector of data keys still works (for a ___NODE link: the key without ___NODE)
          "Book.meta.re-viewer": "Writer.name",
          "Book.illus-trator": "Writer.name",
        },
      },
    })
    const { createNode } = actionsFor("p")
    await createNode(node("Writer", "w1", { name: "Ada" }))
    await createNode(node("Writer", "w2", { name: "Grace" }))
    await createNode(
      node("Book", "b1", {
        meta: { __author: "Ada", "re-viewer": "Grace" },
        "co-editor": "w2",
        "illus-trator___NODE": "Ada",
      }),
    )
    const data = await q(
      `{ book(id: { eq: "b1" }) { meta { _xauthor { id } re_viewer { id } } co_editor { name } illus_trator { id } } }`,
    )
    expect(data.book).toEqual({
      meta: { _xauthor: { id: "w1" }, re_viewer: { id: "w2" } },
      co_editor: { name: "Grace" },
      illus_trator: { id: "w1" },
    })
  })

  it("links ___NODE fields whose names are sanitized", async () => {
    const { createNode } = actionsFor("p")
    await createNode(node("Writer", "w1", { name: "Ada" }))
    await createNode(node("Writer", "w2", { name: "Grace" }))
    await createNode(
      node("Letter", "l1", { __writer___NODE: "w1", "co-writers___NODE": ["w1", "w2"] }),
    )
    const data = await q(`{ letter(id: { eq: "l1" }) { _xwriter { name } co_writers { name } } }`)
    expect(data.letter).toEqual({
      _xwriter: { name: "Ada" },
      co_writers: [{ name: "Ada" }, { name: "Grace" }],
    })
  })

  it("does not scan the nodes of @dontInfer types", async () => {
    const { createNode, createParentChildLink } = actionsFor("source")
    const parent = node("Folder", "f1", { name: "x" })
    await createNode(parent)
    const post = node("Post", "p1", { title: "Hi", extra: 1 }, "f1")
    await createNode(post)
    createParentChildLink({ parent: parent as any, child: post as any })
    const { createTypes } = actionsFor("source", "createSchemaCustomization")
    createTypes(`type Post implements Node @dontInfer { title: String! }`)
    const ds = getDataStore() as any
    const scanned: string[] = []
    const iterate = ds.iterateNodesByType.bind(ds)
    ds.iterateNodesByType = (t: string) => (scanned.push(t), iterate(t))
    const schema = await buildSchema()
    expect(scanned).not.toContain("Post")
    expect(Object.keys((schema.getType("Post") as any).getFields())).not.toContain("extra")
    // like Gatsby: no inferred childOf for a @dontInfer type (it needs @childOf)
    expect(Object.keys((schema.getType("Folder") as any).getFields())).not.toContain("childPost")
    const data = await q(`{ allPost { totalCount nodes { title } } }`)
    expect(data.allPost).toEqual({ totalCount: 1, nodes: [{ title: "Hi" }] })
  })

  it("scans a type again when it is inferred after a @dontInfer build", async () => {
    const { createNode } = actionsFor("source")
    await createNode(node("Post", "p1", { title: "Hi", extra: 1 }))
    const { createTypes } = actionsFor("source", "createSchemaCustomization")
    createTypes(`type Post implements Node @dontInfer { title: String! }`)
    await buildSchema()
    store.getState().schemaCustomization.types.length = 0
    const schema = await buildSchema()
    expect(Object.keys((schema.getType("Post") as any).getFields())).toContain("extra")
  })

  it("filters interface queries with the implementing types' resolvers (own cache entries)", async () => {
    const { createNode } = actionsFor("p")
    await createNode(node("Author", "a1", { name: "Ada" }))
    await createNode(node("Author", "a2", { name: "Grace" }))
    await createNode(node("MdPost", "p1", { title: "one", authorName: "Ada" }))
    await createNode(node("MdPost", "p2", { title: "two", authorName: "Grace" }))
    await createNode(node("MdPost", "p3", { title: "three", authorName: "Ada" }))
    const { createTypes } = actionsFor("p", "createSchemaCustomization")
    createTypes(`
      interface BlogPost implements Node { id: ID! title: String author: Author }
      type MdPost implements Node & BlogPost {
        title: String
        author: Author @link(by: "name", from: "authorName")
      }
    `)
    const schema = await buildSchema()
    const run = async (query: string) => {
      const result = await graphql({
        schema,
        source: query,
        contextValue: createGraphQLContext("/"),
      })
      if (result.errors) throw new Error(result.errors.map((e) => e.message).join("\n"))
      return result.data as any
    }
    for (const filter of [
      '{ author: { name: { eq: "Ada" } } }',
      '{ author: { name: { regex: "/Ada/" } } }',
    ]) {
      // the interface query first: its result must not become the concrete query's result
      const iface = await run(`{ allBlogPost(filter: ${filter}) { nodes { id } } }`)
      const concrete = await run(`{ allMdPost(filter: ${filter}) { nodes { id } } }`)
      expect(iface.allBlogPost.nodes.map((n: any) => n.id)).toEqual(["p1", "p3"])
      expect(concrete.allMdPost.nodes.map((n: any) => n.id)).toEqual(["p1", "p3"])
    }
  })

  it("concurrent single-node and list queries with the same filter get their own results", async () => {
    // both start before either has resolved the filter values: they must not share one result
    freshState([
      {
        name: "my-plugin",
        module: {
          setFieldsOnGraphQLNodeType: ({ type }: any) =>
            type.name === "Item"
              ? {
                  score: {
                    type: "Int",
                    resolve: async (s: any) => {
                      await new Promise((resolve) => setTimeout(resolve, 5))
                      return s.n
                    },
                  },
                }
              : {},
        },
      },
    ])
    const { createNode } = actionsFor("my-plugin")
    for (const n of [1, 2, 3]) await createNode(node("Item", `i${n}`, { n }))
    const data = await q(`{
      first: item(score: { gte: 0 }) { id }
      all: allItem(filter: { score: { gte: 0 } }) { nodes { id } }
      again: item(score: { gte: 0 }) { id }
    }`)
    expect(data.first.id).toBe("i1")
    expect(data.all.nodes.map((n: any) => n.id)).toEqual(["i1", "i2", "i3"])
    expect(data.again.id).toBe("i1")
  })

  it("filters `id` as String and other ID fields as ID, like Gatsby", async () => {
    const { createNode } = actionsFor("p")
    await createNode(node("Post", "p1", { remoteId: "r1" }))
    await createNode(node("Post", "p2", { remoteId: "r2" }))
    actionsFor("p", "createSchemaCustomization").createTypes(
      `type Post implements Node { remoteId: ID! }`,
    )
    const byId = await q(`query($id: String!) { post(id: { eq: $id }) { id } }`, { id: "p1" })
    expect(byId.post.id).toBe("p1")
    const byRemote = await q(`query($rid: ID!) { post(remoteId: { eq: $rid }) { id } }`, {
      rid: "r2",
    })
    expect(byRemote.post.id).toBe("p2")
    const some = await q(`{ allPost(filter: { remoteId: { in: ["r1", "r2"] } }) { totalCount } }`)
    expect(some.allPost.totalCount).toBe(2)
    // ID fields have eq/ne/in/nin only, and a String variable doesn't fit them (as in Gatsby)
    await expect(
      q(`{ allPost(filter: { remoteId: { regex: "/r/" } }) { totalCount } }`),
    ).rejects.toThrow(/regex/)
    await expect(
      q(`query($rid: String!) { post(remoteId: { eq: $rid }) { id } }`, { rid: "r1" }),
    ).rejects.toThrow(/"\$rid" of type "String!" used in position expecting type "ID"/)
  })

  it("merges interfaces and union members when a type is defined again", async () => {
    const { createNode } = actionsFor("p")
    await createNode(node("Doc", "d1", { title: "t" }))
    const { createTypes } = actionsFor("p", "createSchemaCustomization")
    createTypes(`
      type Doc implements Node { title: String things: [Thing] }
      type Extra { x: String }
      union Thing = Doc
    `)
    createTypes(`
      interface Titled { title: String }
      type Doc implements Node & Titled { title: String subtitle: String }
      union Thing = Extra
    `)
    // the site's gatsby-node extends the plugin's type
    actionsFor("default-site-plugin", "createSchemaCustomization").createTypes(
      `type Doc implements Node { fromSite: String }`,
    )
    const schema = await buildSchema()
    const doc: any = schema.getType("Doc")
    expect(
      doc
        .getInterfaces()
        .map((i: any) => i.name)
        .sort(),
    ).toEqual(["Node", "Titled"])
    expect(Object.keys(doc.getFields())).toEqual(
      expect.arrayContaining(["title", "things", "subtitle", "fromSite"]),
    )
    const thing: any = schema.getType("Thing")
    expect(
      thing
        .getTypes()
        .map((t: any) => t.name)
        .sort(),
    ).toEqual(["Doc", "Extra"])
    const data = await q(`{ doc { ... on Titled { title } } }`)
    expect(data).toEqual({ doc: { title: "t" } })
  })

  it("merges another plugin's definition of a type with a warning, like Gatsby", async () => {
    actionsFor("a", "createSchemaCustomization").createTypes(
      `type Owned implements Node { a: String }`,
    )
    actionsFor("b", "createSchemaCustomization").createTypes(
      `type Owned implements Node { b: String }`,
    )
    const warn = vi.spyOn(reporter, "warn").mockImplementation(() => {})
    try {
      const fields = Object.keys(((await buildSchema()).getType("Owned") as any).getFields())
      expect(fields).toEqual(expect.arrayContaining(["a", "b"]))
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("Plugin `b` has customized the GraphQL type `Owned`"),
      )
    } finally {
      warn.mockRestore()
    }
  })

  it("does not cache results of queries that ran while nodes changed", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    // (the query is resolving the field: a resolver waits at the gate)
    let waiting!: () => void
    const resolving = new Promise<void>((resolve) => (waiting = resolve))
    let waitForGate = true
    freshState([
      {
        name: "my-plugin",
        module: {
          setFieldsOnGraphQLNodeType: ({ type }: any) =>
            type.name === "Item"
              ? {
                  score: {
                    type: "Int",
                    resolve: async (s: any) => {
                      if (waitForGate) {
                        waiting()
                        await gate
                      }
                      return s.n
                    },
                  },
                }
              : {},
        },
      },
    ])
    const { createNode } = actionsFor("my-plugin")
    await createNode(node("Item", "i1", { n: 1 }))
    await createNode(node("Item", "i2", { n: 2 }))
    const schema = await buildSchema()
    const run = () =>
      graphql({
        schema,
        source: `{ allItem(filter: { score: { gte: 0 } }) { nodes { id } } }`,
        contextValue: createGraphQLContext("/"),
      }) as Promise<any>
    const first = run()
    const ended = first.then(() => "the query ended before a resolver reached the gate")
    expect(await Promise.race([resolving.then(() => "at the gate"), ended])).toBe("at the gate")
    // a node is created while the query waits for its resolvers
    await createNode(node("Item", "i3", { n: 3 }))
    waitForGate = false
    release()
    expect((await first).errors).toBeUndefined()
    const again = await run()
    expect(again.errors).toBeUndefined()
    expect(again.data.allItem.nodes.map((n: any) => n.id)).toEqual(["i1", "i2", "i3"])
  })

  it("re-infers child fields when a parent appears for an unchanged child type", async () => {
    const { createNode } = actionsFor()
    // the parent does not exist yet (e.g. a comment whose post arrives later)
    await createNode(node("Third", "c1", { title: "c" }, "p9"))
    await buildSchema()
    await createNode(node("Other", "p9", { x: 1 }))
    const schema = await buildSchema()
    expect(Object.keys((schema.getType("Other") as any).getFields())).toContain("childThird")
  })

  it("nodeModel.findAll returns arrays callers may change", async () => {
    const { createNode } = actionsFor()
    for (const id of ["i1", "i2", "i3"]) await createNode(node("Item", id, { n: 1 }))
    await buildSchema()
    const { nodeModel } = createGraphQLContext("/") as any
    const first = await nodeModel.findAll({ type: "Item" })
    first.entries.splice(0, 2)
    const again = await nodeModel.findAll({ type: "Item" })
    expect(again.entries.map((n: any) => n.id)).toEqual(["i1", "i2", "i3"])
  })

  it("infers File links for relative paths, but not for fields of File nodes", async () => {
    const { createNode } = actionsFor()
    const file = (id: string, base: string) =>
      node("File", id, {
        base,
        relativePath: base,
        dir: "/site/content",
        absolutePath: `/site/content/${base}`,
      })
    await createNode(file("f-md", "post.md"))
    await createNode(file("f-img", "img.png"))
    await createNode(node("Md", "md", { frontmatter: { image: "./img.png" } }, "f-md"))
    const schema = await buildSchema()
    // `base` of a File resolves to the File itself – Gatsby keeps it a String (its built-in
    // File type declares both)
    expect(String((schema.getType("File") as any).getFields().base.type)).toBe("String!")
    expect(String((schema.getType("File") as any).getFields().relativePath.type)).toBe("String!")
    const data = await q(`{ md { frontmatter { image { base } } } }`)
    expect(data.md.frontmatter.image.base).toBe("img.png")
  })

  it("has Gatsby's File and Directory types without File nodes", async () => {
    // (like gatsby-transformer-sharp on a site without gatsby-source-filesystem)
    freshState([
      {
        name: "sharp-like",
        module: {
          createResolvers: ({ createResolvers }: any) =>
            createResolvers({ File: { isImage: { type: "Boolean", resolve: () => false } } }),
        },
      },
    ])
    const warn = vi.spyOn(reporter, "warn")
    const schema = await buildSchema()
    expect(String((schema.getType("File") as any).getFields().absolutePath.type)).toBe("String!")
    expect(schema.getType("Directory")).toBeDefined()
    expect(Object.keys(schema.getQueryType()!.getFields())).toEqual(
      expect.arrayContaining(["file", "allFile", "directory", "allDirectory"]),
    )
    expect(await q(`{ allFile { totalCount } }`)).toEqual({ allFile: { totalCount: 0 } })
    expect(String((schema.getType("File") as any).getFields().isImage.type)).toBe("Boolean")
    expect(warn.mock.calls.flat().join("\n")).not.toContain("doesn't exist in the schema")
  })

  it("infers empty strings like Gatsby (hasOnlyEmptyStrings)", async () => {
    const warn = vi.spyOn(reporter, "warn").mockImplementation(() => {})
    const { createNode, createNodeField } = actionsFor()
    await createNode(
      node("File", "f-img", {
        base: "img.png",
        relativePath: "img.png",
        dir: "/site/content",
        absolutePath: "/site/content/img.png",
      }),
    )
    const values = [
      // only "": String
      { tags: [""], meta: { note: "" } },
      // "" and dates: Date; "" and strings: String; "" and numbers: a conflict, no field
      { date: "", label: "", count: "", image: "" },
      { date: "2024-01-02", label: "x", count: 3, image: "./img.png" },
    ]
    for (const [i, data] of values.entries()) {
      await createNode(node("Empty", `e${i}`, data, "f-img"))
      createNodeField({ node: getDataStore().getNode(`e${i}`)!, name: "author", value: "" })
    }
    await createNode(node("Rev", "r0", { image: "./img.png" }, "f-img"))
    await createNode(node("Rev", "r1", { image: "" }, "f-img"))
    const schema = await buildSchema()
    const fields = (schema.getType("Empty") as any).getFields()
    const typeOf = (name: string) => String(fields[name]?.type)
    expect(typeOf("tags")).toBe("[String]")
    expect(typeOf("date")).toBe("Date")
    expect(typeOf("label")).toBe("String")
    // (the first string is the example: "" is no File path)
    expect(typeOf("image")).toBe("String")
    expect(String((schema.getType("Rev") as any).getFields().image.type)).toBe("File")
    expect(fields.count).toBeUndefined()
    const data = await q(`{ empty(id: { eq: "e0" }) { fields { author } tags meta { note } } }`)
    expect(data.empty).toEqual({ fields: { author: "" }, tags: [""], meta: { note: "" } })
    const messages = warn.mock.calls.map((c) => String(c[0]))
    expect(
      messages.some((m) => m.includes("conflicting field types") && m.includes("Empty.count")),
    ).toBe(true)
  })

  it("infers types, filters, sorts and paginates", async () => {
    const { createNode } = actionsFor()
    for (let i = 0; i < 10; i++) {
      await createNode(
        node("Post", `post-${i}`, {
          title: `Post ${i}`,
          views: i * 10,
          rating: i + 0.5,
          published: i % 2 === 0,
          date: `2024-01-${String(i + 1).padStart(2, "0")}`,
          tags: i % 3 === 0 ? ["a", "b"] : ["c"],
          frontmatter: { slug: `/post-${i}/`, "weird-key": "x" },
        }),
      )
    }
    const data = await q(`{
      allPost(filter: { published: { eq: true } }, sort: { views: DESC }, limit: 2, skip: 1) {
        totalCount
        nodes { id title views rating date(formatString: "MMMM DD, YYYY") frontmatter { slug weird_key } }
        pageInfo { currentPage hasNextPage hasPreviousPage pageCount itemCount perPage }
        distinct(field: { tags: SELECT })
      }
      post(frontmatter: { slug: { eq: "/post-3/" } }) { title }
      tagged: allPost(filter: { tags: { in: ["a"] } }) { totalCount group(field: { tags: SELECT }) { fieldValue totalCount } }
      regex: allPost(filter: { title: { regex: "/Post [12]$/" } }) { nodes { title } }
      max: allPost { max(field: { views: SELECT }) sum(field: { views: SELECT }) }
    }`)
    expect(data.allPost.totalCount).toBe(5)
    expect(data.allPost.nodes.map((n: any) => n.views)).toEqual([60, 40])
    expect(data.allPost.nodes[0].date).toBe("January 07, 2024")
    expect(data.allPost.nodes[0].frontmatter).toEqual({ slug: "/post-6/", weird_key: "x" })
    expect(data.allPost.pageInfo).toEqual({
      currentPage: 2,
      hasNextPage: true,
      hasPreviousPage: true,
      pageCount: 3,
      itemCount: 2,
      perPage: 2,
    })
    expect(data.post.title).toBe("Post 3")
    expect(data.tagged.totalCount).toBe(4)
    expect(data.tagged.group).toEqual([
      { fieldValue: "a", totalCount: 4 },
      { fieldValue: "b", totalCount: 4 },
    ])
    expect(data.regex.nodes.map((n: any) => n.title)).toEqual(["Post 1", "Post 2"])
    expect(data.max.max).toBe(90)
    expect(data.max.sum).toBe(450)
  })

  it("supports createTypes with @link, @dateformat, @proxy, @dontInfer and children fields", async () => {
    const { createNode, createParentChildLink } = actionsFor("source")
    await createNode(node("Author", "a1", { name: "Jane", email: "jane@x.dev" }))
    await createNode(node("Author", "a2", { name: "John", email: "john@x.dev" }))
    const fileData = node("FileThing", "f1", { path: "/a.md" })
    await createNode(fileData)
    const { createNode: createNode2 } = actionsFor("transformer")
    const child = node(
      "Doc",
      "d1",
      {
        title: "Hello",
        authorEmail: "jane@x.dev",
        coAuthors___NODE: ["a2"],
        created: "2023-05-06T10:00:00Z",
        "my-field": 3,
      },
      "f1",
    )
    await createNode2(child)
    createParentChildLink({
      parent: store.getState().flattenedPlugins.length ? (fileData as any) : (fileData as any),
      child,
    })
    const { createTypes } = actionsFor("transformer", "createSchemaCustomization")
    createTypes(`
      type Doc implements Node {
        author: Author @link(by: "email", from: "authorEmail")
        created: Date @dateformat(formatString: "YYYY")
        myField: Int @proxy(from: "my-field")
      }
      type Author implements Node @dontInfer { name: String! }
    `)
    const data = await q(`{
      doc { title author { name } created coAuthors { name } myField parent { id } }
      fileThing { childDoc { title } childrenDoc { title } }
      allAuthor(sort: { name: DESC }) { nodes { name } }
      byAuthor: allDoc(filter: { author: { name: { eq: "Jane" } } }) { totalCount }
    }`)
    expect(data.doc).toEqual({
      title: "Hello",
      author: { name: "Jane" },
      created: "2023",
      coAuthors: [{ name: "John" }],
      myField: 3,
      parent: { id: "f1" },
    })
    expect(data.fileThing.childDoc.title).toBe("Hello")
    expect(data.fileThing.childrenDoc).toHaveLength(1)
    expect(data.allAuthor.nodes.map((n: any) => n.name)).toEqual(["John", "Jane"])
    expect(data.byAuthor.totalCount).toBe(1)
  })

  it("supports setFieldsOnGraphQLNodeType, createResolvers and createFieldExtension", async () => {
    freshState([
      {
        name: "my-plugin",
        module: {
          setFieldsOnGraphQLNodeType: ({ type }: any) =>
            type.name === "Item"
              ? { shout: { type: "String", resolve: (s: any) => String(s.name).toUpperCase() } }
              : {},
          createResolvers: ({ createResolvers }: any) =>
            createResolvers({
              Item: { double: { type: "Int", resolve: (s: any) => s.n * 2 } },
              Query: {
                itemCount: {
                  type: "Int",
                  resolve: (_s: any, _a: any, ctx: any) =>
                    ctx.nodeModel.findAll({ type: "Item" }).then((r: any) => r.totalCount()),
                },
              },
            }),
        },
      },
    ])
    const { createNode } = actionsFor("my-plugin")
    await createNode(node("Item", "i1", { name: "foo", n: 2 }))
    await createNode(node("Item", "i2", { name: "bar", n: 5 }))
    const { createFieldExtension, createTypes } = actionsFor(
      "my-plugin",
      "createSchemaCustomization",
    )
    createFieldExtension({
      name: "plus",
      args: { by: "Int" },
      extend(options: any, prev: any) {
        return {
          resolve: (s: any, a: any, c: any, i: any) =>
            (prev.resolve ? prev.resolve(s, a, c, i) : s[i.fieldName]) + options.by,
        }
      },
    })
    createTypes(`type Item implements Node { n: Int @plus(by: 100) }`)
    const data = await q(`{ allItem(sort: { shout: ASC }) { nodes { shout double n } } itemCount }`)
    expect(data.allItem.nodes).toEqual([
      { shout: "BAR", double: 10, n: 105 },
      { shout: "FOO", double: 4, n: 102 },
    ])
    expect(data.itemCount).toBe(2)
  })

  it("keeps createResolvers fields on a type that is not a node type", async () => {
    // (like gatsby-transformer-cloudinary's `gatsbyImageData`)
    freshState([
      {
        name: "my-plugin",
        module: {
          createResolvers: ({ createResolvers }: any) =>
            createResolvers({
              Img: {
                extra: { type: "String", resolve: () => "yes" },
                src: { resolve: (s: any) => s.src.toUpperCase() },
              },
            }),
        },
      },
    ])
    const { createTypes } = actionsFor("my-plugin", "createSchemaCustomization")
    createTypes(`
      type Img { src: String }
      type P implements Node @dontInfer { img: Img }
    `)
    await actionsFor("my-plugin").createNode(node("P", "p1", { img: { src: "a.png" } }))
    const query = `{ p(id: { eq: "p1" }) { img { src extra } } }`
    const expected = { p: { img: { src: "A.PNG", extra: "yes" } } }
    expect(await q(query)).toEqual(expected)
    // a query worker's schema (built from the main thread's inference results)
    setInferenceSnapshot(getInferenceMetadata())
    try {
      expect(await q(query)).toEqual(expected)
    } finally {
      setInferenceSnapshot(undefined)
    }
  })
})
