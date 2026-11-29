import { beforeEach, describe, expect, it } from "vitest"
import { execute, parse, responsePathAsArray, validate, type GraphQLSchema } from "../src/node/gql"
import { actionsFor, freshState } from "./helpers"
import { buildSchema, createGraphQLContext } from "../src/node/schema"
import { buildObjectType, buildUnionType } from "../src/node/schema/type-builders"
import { executeQuery, executeStats } from "../src/node/query/execute"
import { QueryDependencies } from "../src/node/query/dependencies"
import { runGraphQL } from "../src/node/query/graphql-runner"
import { createContentDigest } from "../src/node/utils/content-digest"
import { getNode } from "../src/node/datastore"

/**
 * The query executor (query/execute.ts) gives exactly what graphql-js' execute gives: data (key
 * order included), errors, recorded dependencies, and the resolver calls – arguments, resolve
 * info paths and their order. Queries it does not plan, and queries with errors, run on graphql-js.
 */

/** what the custom resolvers of the schema were called with, in call order */
let calls: string[] = []
const record = (name: string, args: unknown, info: any) =>
  calls.push(`${name} ${JSON.stringify(args)} ${responsePathAsArray(info.path).join(".")}`)

function customize() {
  actionsFor("exec-site", "createSchemaCustomization").createTypes([
    `
        interface Entry implements Node { id: ID! title: String! }
        type Post implements Node & Entry @dontInfer {
          title: String!
          n: Int
          score: Float
          flag: Boolean
          date: Date @dateformat
          tags: [String!]
          meta: JSON
          author: Author @link
          related: [Post!] @link
          relatedBySlug: [Post] @link(by: "slug", from: "relatedSlugs")
          slug: String
          alias: String @proxy(from: "slug")
          kind: Kind
          sections: [[String]]
        }
        type Page implements Node & Entry @dontInfer { title: String! body: String }
        type Author implements Node @dontInfer { name: String! posts: [Post] @link(by: "author.id", from: "id") }
        enum Kind { ARTICLE NOTE }
        type Item { title: String! }
        type Thing { greet(who: String!): String }
        `,
    buildObjectType({
      name: "Extra",
      fields: {
        label: "String",
        greet: { type: "String", args: { who: "String" } },
        items: "[String]",
      },
    }),
    buildObjectType({
      name: "Typed",
      fields: { v: "String" },
      // (called as a method of its type, like graphql-js does)
      isTypeOf(this: any, value: any) {
        return value.kind === this.name
      },
    }),
    buildUnionType({
      name: "Anything",
      types: ["Post", "Page"],
      resolveType: (value: any) => value.internal.type,
    }),
    buildObjectType({
      name: "Probe",
      interfaces: ["Node"],
      extensions: { infer: false },
      fields: {
        plain: "String",
        ok: {
          type: "String!",
          args: { by: { type: "String", defaultValue: "x" }, list: "[Int]" },
          resolve: (s: any, args: any, _c: unknown, info: any) => {
            record("ok", args, info)
            // (a resolver that changes its arguments: the next call must not see it)
            args.by = "changed"
            return `${s.plain}:${args.list?.join(",") ?? ""}`
          },
        },
        later: {
          type: "Int",
          resolve: async (s: any, args: any, _c: unknown, info: any) => {
            record("later", args, info)
            await new Promise((r) => setTimeout(r, 1))
            return s.plain.length
          },
        },
        missing: { type: "String!", resolve: () => null },
        throws: {
          type: "String",
          resolve: () => {
            throw new Error("resolver failed")
          },
        },
        rejects: { type: "String", resolve: async () => Promise.reject(new Error("nope")) },
        extra: {
          type: "Extra",
          resolve: () => ({
            label: "L",
            greet: (args: any) => `hi ${args.who}`,
            items: new Set(["a", "b"]),
          }),
        },
        pulls: {
          type: "[Extra]",
          // (items are completed while the list is read, like graphql-js does)
          resolve: function* (_s: unknown, _a: unknown, _c: unknown, info: any) {
            for (let i = 0; i < 3; i++) {
              record(`pull${i}`, {}, info)
              yield {
                label: `L${i}`,
                greet: (args: any) => (calls.push(`greet${i} ${args.who}`), `hi ${i}`),
              }
            }
          },
        },
        thing: { type: "Thing", resolve: () => ({ greet: "static" }) },
        mixed: {
          type: "[Item]",
          // (an item that fails, then a promise that rejects: graphql-js handles both)
          resolve: () => [{ title: null }, Promise.reject(new Error("remote failed"))],
        },
        typed: { type: "Typed", resolve: () => ({ kind: "Typed", v: "ok" }) },
        gen: {
          type: "[Int]",
          resolve: function* () {
            yield 1
            yield Promise.resolve(2)
          },
        },
        anything: {
          type: "[Anything]",
          resolve: (_s: unknown, _a: unknown, context: any) =>
            context.nodeModel.getNodesByIds({ ids: ["p1", "page1", "p2"] }),
        },
      },
    }),
  ] as any)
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
    internal: { type, contentDigest: createContentDigest({ type, id, ...data }) },
    ...data,
  }
}

async function setup(): Promise<GraphQLSchema> {
  freshState()
  customize()
  const { createNode, createParentChildLink } = actionsFor("exec-site")
  await createNode(node("Author", "a1", { name: "Ada" }))
  await createNode(node("Author", "a2", { name: "Bob" }))
  for (let i = 1; i <= 6; i++) {
    await createNode(
      node("Post", `p${i}`, {
        title: `Post ${i}`,
        n: i % 3,
        score: i / 2,
        flag: i % 2 === 0,
        date: `2020-0${(i % 9) + 1}-1${i}T10:20:30.000Z`,
        tags: [`t${i % 2}`, "all"],
        meta: { nested: { i }, list: [i, "x"] },
        author: i % 2 ? "a1" : "a2",
        related: [`p${(i % 6) + 1}`],
        relatedSlugs: [`/s${(i % 6) + 1}/`, "/missing/"],
        slug: `/s${i}/`,
        kind: i % 2 ? "ARTICLE" : "NOTE",
        sections: [["a", "b"], [], null],
      }),
    )
  }
  await createNode(node("Page", "page1", { title: "Home", body: "B" }))
  await createNode(node("Probe", "probe1", { plain: "abc" }, "p1"))
  createParentChildLink({ parent: getNode("p1"), child: getNode("probe1") })
  return buildSchema()
}

interface Outcome {
  json: string
  deps: string
  calls: string[]
}

async function run(
  how: "plan" | "graphql-js",
  schema: GraphQLSchema,
  query: string,
  variables: Record<string, unknown> = {},
): Promise<Outcome> {
  const document = parse(query)
  const deps = new QueryDependencies()
  calls = []
  const args = {
    schema,
    document,
    variableValues: variables,
    contextValue: createGraphQLContext("/page/", deps),
  }
  const result = await (how === "plan" ? executeQuery(args) : execute(args))
  return {
    json: JSON.stringify(result),
    deps: JSON.stringify([[...deps.nodes].sort(), [...deps.connections].sort()]),
    calls,
  }
}

const PLANNED: Array<[string, Record<string, unknown>?]> = [
  [
    `query($id: String!) {
      post(id: { eq: $id }) {
        __typename id title n score flag tags meta kind sections slug alias
        date fmt: date(formatString: "MMMM DD, YYYY") rel: date(fromNow: false, formatString: "YYYY")
        author { name __typename posts { title } }
        related { id author { name } }
        relatedBySlug { id }
        parent { id }
        children { id ... on Probe { plain } }
        t: title
        t2: title
      }
    }`,
    { id: "p3" },
  ],
  [
    `{
      allPost(sort: { date: DESC }, skip: 1, limit: 3) {
        totalCount
        pageInfo { currentPage hasNextPage hasPreviousPage itemCount pageCount perPage totalCount }
        edges { node { id } next { id } previous { title } }
        nodes { ...Fields }
        distinct(field: { tags: SELECT })
        max(field: { n: SELECT })
        group(field: { kind: SELECT }) { fieldValue totalCount nodes { id } }
      }
    }
    fragment Fields on Post { id title author { ...Named } }
    fragment Named on Author { name }`,
  ],
  [
    `query($tag: String) {
      allEntry(filter: { title: { regex: "/o/" } }) {
        nodes { __typename id title ... on Post { n } ... on Page { body } ... on Entry { t: title } }
      }
      allPost(filter: { tags: { in: [$tag] } }, sort: [{ n: ASC }, { title: DESC }]) { nodes { id } }
    }`,
    { tag: "t1" },
  ],
  [
    `{
      probe(id: { eq: "probe1" }) {
        ok ok2: ok(by: "y", list: [1, 2]) later plain
        extra { label greet(who: "you") items }
        gen
        pulls { label greet(who: "me") }
        typed { v }
        anything { __typename ... on Post { title } ... on Page { body } }
        parent { __typename ... on Post { title } }
        skipped: plain @skip(if: true)
        included: plain @include(if: true)
        notIncluded: plain @include(if: false)
      }
      second: probe(id: { eq: "probe1" }) { ok }
    }`,
  ],
  [`{ nothing: post(id: { eq: "none" }) { id } allAuthor { nodes { name posts { id } } } }`],
]

/** documents graphql-js runs: unsupported by the plan or with errors */
const FALLBACKS: Array<[string, Record<string, unknown>?]> = [
  [`query($s: Boolean!) { post(id: { eq: "p1" }) { title @skip(if: $s) n } }`, { s: true }],
  [`{ __schema { queryType { name } } post(id: { eq: "p1" }) { id } }`],
  [`{ __type(name: "Post") { name } }`],
  [`{ probe(id: { eq: "probe1" }) { plain missing } }`],
  [`{ probe(id: { eq: "probe1" }) { plain throws ok } }`],
  [`{ probe(id: { eq: "probe1" }) { plain rejects later } }`],
  [`query($id: String!) { post(id: { eq: $id }) { id } }`, { id: 5 }],
  [`query A { post(id: { eq: "p1" }) { id } } query B { post(id: { eq: "p2" }) { id } }`],
  // (graphql-js coerces the arguments of fields without a resolver too)
  [
    `query($w: String = "x") { probe(id: { eq: "probe1" }) { thing { greet(who: $w) } } }`,
    { w: null },
  ],
  [`{ probe(id: { eq: "probe1" }) { plain mixed { title } } }`],
]

describe("query executor", () => {
  let schema: GraphQLSchema
  beforeEach(async () => {
    schema = await setup()
  })

  it("gives graphql-js' results, dependencies and resolver calls", async () => {
    for (const [query, variables] of PLANNED) {
      expect(validate(schema, parse(query)), query).toEqual([])
      const before = { ...executeStats }
      const planned = await run("plan", schema, query, variables)
      expect(executeStats.fallbacks, query).toBe(before.fallbacks)
      expect(executeStats.planned, query).toBe(before.planned + 1)
      const reference = await run("graphql-js", schema, query, variables)
      expect(planned.json, query).toBe(reference.json)
      expect(planned.json).not.toContain('"errors"')
      expect(planned.deps, query).toBe(reference.deps)
      expect(planned.calls, query).toEqual(reference.calls)
      if (query.includes("probe")) expect(reference.calls.length).toBeGreaterThan(3)
    }
  })

  it("leaves unsupported documents and queries with errors to graphql-js", async () => {
    for (const [query, variables] of FALLBACKS) {
      const before = executeStats.fallbacks
      const planned = await run("plan", schema, query, variables)
      expect(executeStats.fallbacks, query).toBe(before + 1)
      const reference = await run("graphql-js", schema, query, variables)
      expect(planned.json, query).toBe(reference.json)
      expect(planned.deps, query).toBe(reference.deps)
    }
  })

  it("is what runGraphQL executes", async () => {
    const before = executeStats.planned
    const deps = new QueryDependencies()
    const result = await runGraphQL(`{ post(id: { eq: "p2" }) { title } }`, {}, "/x/", deps)
    expect(result).toEqual({ data: { post: { title: "Post 2" } } })
    expect(executeStats.planned).toBe(before + 1)
    expect([...deps.nodes]).toEqual(["p2"])
  })

  it("gives resolvers the query's variables in their context (a page query's page), like Gatsby", async () => {
    // e.g. gatsby-transformer-sharp names the page's component (context.componentPath) in warnings
    actionsFor("exec-site", "createSchemaCustomization").createTypes(
      buildObjectType({
        name: "ContextProbe",
        interfaces: ["Node"],
        fields: {
          component: {
            type: "String",
            resolve: (_s: unknown, _a: unknown, c: any) => c.componentPath,
          },
          slug: { type: "String", resolve: (_s: unknown, _a: unknown, c: any) => c.slug },
          path: { type: "String", resolve: (_s: unknown, _a: unknown, c: any) => c.path },
        },
      }),
    )
    await actionsFor("exec-site").createNode(node("ContextProbe", "cp1", {}))
    await buildSchema()
    const page = { path: "/x/", componentPath: "/site/src/templates/x.js", context: { slug: "s" } }
    const result = await runGraphQL(
      `{ contextProbe { component slug path } }`,
      { ...page, ...page.context },
      page.path,
      new QueryDependencies(),
    )
    expect(result).toEqual({
      data: { contextProbe: { component: "/site/src/templates/x.js", slug: "s", path: "/x/" } },
    })
  })

  it("resolves lists of more than 1,000 nodes (read node by node) like graphql-js", async () => {
    const { createNode } = actionsFor("exec-site")
    for (let i = 0; i < 1100; i++)
      await createNode(node("Page", `bulk${i}`, { title: `Bulk ${i}` }))
    schema = await buildSchema()
    const query = `{ allPage { totalCount nodes { id } edges { node { title } previous { id } } } }`
    const planned = await run("plan", schema, query)
    const reference = await run("graphql-js", schema, query)
    expect(planned.json).toBe(reference.json)
    expect(JSON.parse(planned.json).data.allPage.totalCount).toBe(1101)
  })
})

describe("query executor: what plugins and callers see", () => {
  async function site(plugins: any[] = []) {
    freshState(plugins)
    actionsFor("contracts", "createSchemaCustomization").createFieldExtension({
      name: "chained",
      // (a plugin's extension that chains on the resolver it wraps, as on Gatsby's promises)
      extend: (_options: unknown, prev: any) => ({
        resolve: (s: any, a: any, c: any, i: any) => prev.resolve(s, a, c, i).then((v: any) => v),
      }),
    })
    actionsFor("contracts", "createSchemaCustomization").createTypes(`
      type P implements Node @dontInfer {
        author: A @link
        date: Date @dateformat
        wrappedAuthor: A @link(from: "author") @chained
        wrappedDate: Date @dateformat @chained @proxy(from: "date")
        required: A! @link(from: "missing")
        slow: String
        bad: String
      }
      type A implements Node @dontInfer { name: String }
    `)
    const { createNode } = actionsFor("contracts")
    await createNode(node("A", "a1", { name: "Ada" }))
    await createNode(node("P", "p1", { author: "a1", date: "2020-05-01", missing: "nope" }))
    return buildSchema()
  }

  it("keeps the promises of the built-in resolvers for createResolvers and field extensions", async () => {
    const chain = (s: any, a: any, c: any, info: any) =>
      info.originalResolver(s, a, c, info).then((v: any) => v)
    await site([
      {
        name: "contracts",
        module: {
          createResolvers: ({ createResolvers }: any) =>
            createResolvers({
              Query: { p: { resolve: chain } },
              P: { author: { resolve: chain }, date: { resolve: chain } },
            }),
        },
      },
    ])
    const result = await runGraphQL(
      `{ p(id: { eq: "p1" }) { author { name } date(formatString: "YYYY") wrappedAuthor { name }
         wrappedDate(formatString: "MMMM") } }`,
    )
    expect(result).toEqual({
      data: {
        p: {
          author: { name: "Ada" },
          date: "2020",
          wrappedAuthor: { name: "Ada" },
          wrappedDate: "May",
        },
      },
    })
  })

  it("reports the errors of sibling fields like graphql-js with Gatsby's async resolvers", async () => {
    await site([
      {
        name: "contracts",
        module: {
          createResolvers: ({ createResolvers }: any) =>
            createResolvers({
              P: {
                slow: { resolve: async () => Promise.reject(new Error("async sibling")) },
                bad: {
                  resolve: () => {
                    throw new Error("bad sibling")
                  },
                },
              },
            }),
        },
      },
    ])
    const result = await runGraphQL(`{ p(id: { eq: "p1" }) { slow required { name } bad } }`)
    expect(result.data).toEqual({ p: null })
    expect(result.errors!.map((e) => e.message).sort()).toEqual([
      "Cannot return null for non-nullable field P.required.",
      "async sibling",
      "bad sibling",
    ])
  })

  it("gives results without prototype like graphql-js, plain objects for serialized page queries", async () => {
    await site()
    const query = `{ p(id: { eq: "p1" }) { author { name } } }`
    const api = await runGraphQL(query)
    expect(Object.getPrototypeOf(api.data)).toBe(null)
    expect(Object.getPrototypeOf(api.data!.p.author)).toBe(null)
    const page = await runGraphQL(query, {}, "/p/", new QueryDependencies(), { plainObjects: true })
    expect(Object.getPrototypeOf(page.data!.p.author)).toBe(Object.prototype)
    expect(JSON.stringify(page)).toBe(JSON.stringify(api))
  })

  it("rejects what graphql-js rejects: variables that are not an object, malformed sorts", async () => {
    const schema = await site()
    const document = parse(`query($id: String) { p(id: { eq: $id }) { id } }`)
    const args = { schema, document, variableValues: '{"id":"p1"}' as any }
    expect(() => execute(args)).toThrow(/Variables must be provided as an Object/)
    expect(() => executeQuery(args)).toThrow(/Variables must be provided as an Object/)
    const nodeModel = createGraphQLContext("/").nodeModel
    const query = { filter: { id: { eq: "p1" } }, sort: { fields: [null] } }
    await expect(nodeModel.findOne({ type: "P", query })).rejects.toThrow(TypeError)
  })
})
