import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { afterAll, afterEach, describe, expect, it, vi } from "vitest"
import {
  minifyIntrospection,
  preprocessIntrospection as gqlTadaPreprocess,
} from "@gql.tada/internal/introspection"
import {
  buildSchema,
  introspectionFromSchema,
  parse,
  type FragmentDefinitionNode,
} from "../src/node/gql"
import { normalizeConfig } from "../src/node/config"
import { reporter } from "../src/node/reporter"
import { preprocessIntrospection } from "../src/node/query/gql-tada-introspection"
import {
  customScalars,
  graphqlEnvFile,
  isGeneratedFile,
  renderGraphQLEnv,
  shouldGenerate,
  writeGraphQLEnv,
} from "../src/node/query/graphql-env"

const pkgDir = path.resolve(import.meta.dirname, "..")

const fragmentsOf = (text: string) =>
  new Map(
    (parse(text).definitions as FragmentDefinitionNode[]).map((def) => [def.name.value, { def }]),
  )

const schema = buildSchema(`
  scalar Date
  scalar JSON
  scalar GatsbyImageData
  interface Node { id: ID! }
  type Query {
    site: Site
    markdownRemark(id: StringQueryOperatorInput): MarkdownRemark
    allMarkdownRemark(limit: Int): MarkdownRemarkConnection!
    node(id: ID!): Node
  }
  input StringQueryOperatorInput { eq: String, ne: String }
  type Site implements Node { id: ID!, buildTime(formatString: String): Date, siteMetadata: SiteSiteMetadata }
  type SiteSiteMetadata { title: String, description: String! }
  type MarkdownRemarkConnection { nodes: [MarkdownRemark!]!, totalCount: Int! }
  type MarkdownRemark implements Node {
    id: ID!
    html: String
    fields: MarkdownRemarkFields
    frontmatter: MarkdownRemarkFrontmatter
    data: JSON
    image: GatsbyImageData
  }
  type MarkdownRemarkFields { slug: String! }
  type MarkdownRemarkFrontmatter { title: String!, date: Date, tags: [String!] }
`)

const siteFragments = fragmentsOf(`
  fragment PostLink on MarkdownRemark { fields { slug } ...PostTitle }
  fragment PostTitle on MarkdownRemark { frontmatter { title } }
  fragment CycleA on MarkdownRemark { ...CycleB }
  fragment CycleB on MarkdownRemark { ...CycleA }
  fragment Dangling on MarkdownRemark { ...DoesNotExist }
`)

afterEach(() => vi.restoreAllMocks())

describe("GraphQL types for graphql() (gql.tada)", () => {
  it("renders the schema and the fragments with their spreads, sorted", async () => {
    const out = await renderGraphQLEnv(schema, siteFragments)
    expect(out).toContain("interface GatsbyGraphQLTypes {")
    expect(out).toContain("'MarkdownRemark': { kind: 'OBJECT'; name: 'MarkdownRemark';")
    expect(out).toContain(
      `"PostLink": readonly ["fragment PostLink on MarkdownRemark {\\n  fields {\\n    slug\\n  }\\n  ...PostTitle\\n}", "PostTitle"];`,
    )
    expect(out.indexOf(`"PostLink"`)).toBeLessThan(out.indexOf(`"PostTitle"`))
    // cycles and spreads of missing fragments are validation errors: left out
    expect(out).not.toMatch(/Cycle|Dangling/)
    // a global script: no imports or exports, whatever name goatly is installed under
    expect(out).not.toMatch(/^\s*(import|export)\b/m)
    expect(out).toContain("  scalars: {};\n")
    expect(out).toContain("  queries: {};\n}")
    expect(await renderGraphQLEnv(schema, new Map())).toContain("fragments: {};")
    const withAll = await renderGraphQLEnv(
      schema,
      new Map(),
      { GatsbyImageData: "Img", Upload: "any" },
      new Map<string, string | null>([
        ["Seo", "query Seo {\n  site {\n    id\n  }\n}"],
        ["Dup", null],
        ["Index", "query Index {\n  site {\n    id\n  }\n}"],
      ]),
    )
    expect(withAll).toContain(`  scalars: {\n    "GatsbyImageData": Img;\n    "Upload": any;\n  };`)
    // sorted, printed; a name used by different queries is left out
    expect(withAll).toContain(
      `  queries: {\n    "Index": "query Index {\\n  site {\\n    id\\n  }\\n}";\n    "Seo": "query Seo {\\n  site {\\n    id\\n  }\\n}";\n  };\n}`,
    )
  })

  it("prints the schema exactly like gql.tada (the vendored types read that format)", () => {
    const rich = buildSchema(`
      directive @cached on FIELD
      scalar Upload @specifiedBy(url: "https://example.com")
      enum Color { RED GREEN @deprecated(reason: "no") }
      interface Named { name: String }
      interface Node implements Named { id: ID!, name: String }
      union Result = User | Team
      input Filter @oneOf { eq: String, in: [String!] }
      input Paging { first: Int = 10, after: String = "x", color: Color = RED, filter: Filter }
      type User implements Node & Named { id: ID!, name: String, color: Color, tags(first: Int = 1): [[String!]]! }
      type Team implements Named { name: String, members(paging: Paging): [User!] }
      type Query { node(id: ID!): Node, search(term: String!): [Result!]!, upload: Upload }
      type Mutation { rename(id: ID!, name: String!): User }
      type Subscription { renamed: User }
    `)
    const introspection = introspectionFromSchema(rich, { descriptions: false })
    expect(preprocessIntrospection(introspection)).toBe(
      gqlTadaPreprocess(minifyIntrospection(introspection as any)),
    )
  })

  it("escapes fragment sources as string literal types", async () => {
    const out = await renderGraphQLEnv(
      schema,
      fragmentsOf('fragment Q on Site { buildTime(formatString: "`${x}` \\"Ä\\"") }'),
    )
    expect(out).toContain(`buildTime(formatString: \\"\`\${x}\` \\\\\\"Ä\\\\\\"\\")`)
  })

  it("is generated for TypeScript sites, at src/gatsby-graphql-env.d.ts, not over other files", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-env-"))
    try {
      const file = path.join(dir, "src/gatsby-graphql-env.d.ts")
      expect(graphqlEnvFile(dir, undefined)).toBeUndefined()
      expect(graphqlEnvFile(dir, true)).toBe(file)
      fs.writeFileSync(path.join(dir, "tsconfig.json"), "{}")
      expect(graphqlEnvFile(dir, undefined)).toBe(file)
      expect(graphqlEnvFile(dir, false)).toBeUndefined()
      expect(graphqlEnvFile(dir, { typesOutputPath: "types/gql.d.ts" })).toBe(
        path.join(dir, "types/gql.d.ts"),
      )
      const generated = (n: number) =>
        `/* eslint-disable */\n// Generated by goatly from the site's GraphQL schema and fragments – do not edit.\n${n}`
      expect(isGeneratedFile(file)).toBe(true) // (missing)
      // by default only once the site uses graphql() calls (or the file exists): sites with
      // Gatsby's tags only get no new file
      expect(shouldGenerate(file, undefined, false)).toBe(false)
      expect(shouldGenerate(file, undefined, true)).toBe(true)
      expect(shouldGenerate(file, true, false)).toBe(true)
      expect(writeGraphQLEnv(file, generated(1))).toBe("written")
      expect(writeGraphQLEnv(file, generated(1))).toBe("unchanged")
      expect(writeGraphQLEnv(file, generated(2))).toBe("written")
      expect(fs.readFileSync(file, "utf8")).toBe(generated(2))
      expect(shouldGenerate(file, undefined, false)).toBe(true)
      // e.g. gql.tada's own graphql-env.d.ts of a client for another API
      const other = path.join(dir, "src/graphql-env.d.ts")
      fs.writeFileSync(other, "export type introspection = {}")
      expect(isGeneratedFile(other)).toBe(false)
      expect(writeGraphQLEnv(other, generated(1))).toBe("not-generated")
      expect(fs.readFileSync(other, "utf8")).toBe("export type introspection = {}")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("validates the gqlTada option", () => {
    const panic = vi.spyOn(reporter, "panic").mockImplementation(((message: string) => {
      throw new Error(message)
    }) as any)
    expect(normalizeConfig({}).gqlTada).toBeUndefined()
    expect(normalizeConfig({ gqlTada: null }).gqlTada).toBeUndefined()
    expect(normalizeConfig({ gqlTada: false }).gqlTada).toBe(false)
    expect(normalizeConfig({ gqlTada: { typesOutputPath: "types/env.d.ts" } }).gqlTada).toEqual({
      typesOutputPath: "types/env.d.ts",
    })
    for (const gqlTada of ["src/env.d.ts", { typesOutputPath: "src/env.ts" }, 1, ["x.d.ts"]])
      expect(() => normalizeConfig({ gqlTada })).toThrow(/"gqlTada" in gatsby-config must be/)
    expect(panic).toHaveBeenCalledTimes(4)
    // e.g. gql.tada's own option name
    const warn = vi.spyOn(reporter, "warn").mockImplementation(() => {})
    normalizeConfig({ gqlTada: { tadaOutputLocation: "src/graphql-env.d.ts" } })
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Unknown key "tadaOutputLocation"/))
  })

  describe("type checking", () => {
    // the package's bin script, run with node (on Windows node_modules/.bin only has .cmd/.ps1 shims)
    const tsrs = path.resolve(pkgDir, "../../node_modules/tsrs/bin/tsrs")
    const dirs: string[] = []
    afterAll(() => {
      for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
    })
    // inside the package (in its ignored .cache), so that react, @types/node etc. resolve
    const root = path.join(pkgDir, ".cache/type-tests")
    /** a site linking "gatsby" to this package, with the given files */
    function site(files: Record<string, string>, compilerOptions: Record<string, unknown> = {}) {
      fs.mkdirSync(root, { recursive: true })
      const dir = fs.mkdtempSync(path.join(root, "site-"))
      dirs.push(dir)
      fs.mkdirSync(path.join(dir, "node_modules"))
      fs.symlinkSync(pkgDir, path.join(dir, "node_modules/gatsby"))
      const tsconfig = {
        compilerOptions: {
          target: "ES2022",
          lib: ["ES2022", "DOM"],
          module: "preserve",
          moduleResolution: "bundler",
          jsx: "react-jsx",
          strict: true,
          noEmit: true,
          // also reports errors of our own declaration files (see typecheck)
          skipLibCheck: false,
          types: ["node"],
          ...compilerOptions,
        },
        include: ["src"],
      }
      fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify(tsconfig))
      for (const [name, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
        fs.writeFileSync(path.join(dir, name), content)
      }
      return dir
    }
    /**
     * tsrs' errors in the site and in types/graphql-tada.d.ts and the vendored gql.tada types (other
     * declaration files, including types/index.d.ts, have errors of their own with skipLibCheck: false)
     */
    /** `checker` is the bin script of tsrs or tsc, run with node */
    function typecheck(files: Record<string, string>, checker = tsrs, options = {}): string {
      const dir = site(files, options)
      try {
        execFileSync(process.execPath, [checker, "--noEmit", "-p", "."], {
          cwd: dir,
          encoding: "utf8",
          stdio: "pipe",
        })
        return ""
      } catch (e: any) {
        // the checker did not run (rather than reporting errors)
        if (typeof e.stdout !== "string" || e.status == null) throw e
        return (
          e.stdout
            .split("\n")
            // the file name before "(line,col)" with / (in case a checker prints \ on Windows)
            .map((l: string) => l.trim().replace(/^[^(]*/, (file) => file.replaceAll("\\", "/")))
            .filter((l: string) => /^(src\/|.*types\/(graphql-tada|vendor\/))/.test(l))
            .join("\n")
        )
      }
    }

    const common = `
import * as React from "react"
import { graphql, useStaticQuery, StaticQuery, type PageProps, type HeadProps, type HeadFC, type ResultOf, type VariablesOf, type GatsbyNode, type StaticQueryDocument } from "gatsby"
type IsAny<T> = 0 extends 1 & T ? true : false
export function expectType<T>(_value: T) {}
`
    const queries = new Map<string, string | null>([
      ["TaggedSeo", "query TaggedSeo { site { siteMetadata { title description } } }"],
      [
        "TaggedPost",
        "query TaggedPost($id: String) { markdownRemark(id: { eq: $id }) { ...PostLink } }",
      ],
      ["Duplicate", null],
    ])
    const env = () =>
      renderGraphQLEnv(schema, siteFragments, { GatsbyImageData: "{ images: 1 }" }, queries)

    it("types graphql() documents with the site's schema and fragments", async () => {
      const errors = typecheck({
        "src/gatsby-graphql-env.d.ts": await env(),
        "src/scalars.d.ts": `interface GatsbyGraphQLScalars { Date: number }`,
        "src/pages/index.tsx": `${common}
// static queries
const seo = graphql(\`query Seo { site { siteMetadata { title description } buildTime } }\`)
const data = useStaticQuery(seo)
expectType<string | null>(data.site!.siteMetadata!.title)
expectType<string>(data.site!.siteMetadata!.description)
expectType<number | null>(data.site!.buildTime) // Date: number (GatsbyGraphQLScalars)
// @ts-expect-error not a string
expectType<string | null>(data.site!.buildTime)
// @ts-expect-error description is a string
expectType<number>(data.site!.siteMetadata!.description)
const notAny: IsAny<typeof data> = false
expectType<number>(useStaticQuery(graphql(\`{ allMarkdownRemark { totalCount } }\`)).allMarkdownRemark.totalCount)

// page queries: site fragments by name (with their own spreads), variables
export const query = graphql(\`query Post($id: String) { markdownRemark(id: { eq: $id }) { ...PostLink data image } }\`)
type Data = ResultOf<typeof query>
declare const page: Data
expectType<string>(page.markdownRemark!.fields!.slug)
expectType<string>(page.markdownRemark!.frontmatter!.title)
const json: IsAny<typeof page.markdownRemark> = false
const jsonIsAny: IsAny<NonNullable<typeof page.markdownRemark>["data"]> = true // JSON: any
expectType<{ images: 1 } | null>(page.markdownRemark!.image) // scalars of the generated file
const variables: VariablesOf<typeof query> = { id: "1" }
// @ts-expect-error id is a string
const wrongVariables: VariablesOf<typeof query> = { id: 1 }

export default function Page({ data }: PageProps<Data>) {
  expectType<string>(data.markdownRemark!.fields!.slug)
  // @ts-expect-error unknown field
  data.markdownRemark!.nope
  return null
}
export function Head({ data }: HeadProps<ResultOf<typeof query>, { id: string }>) {
  expectType<string>(data.markdownRemark!.frontmatter!.title)
  const notAnyHead: IsAny<typeof data> = false
  return null
}

// fragment documents passed as the second argument (gql.tada's way) work too
const Tags = graphql(\`fragment Tags on MarkdownRemark { frontmatter { tags } }\`)
const withLocal = graphql(\`{ allMarkdownRemark { nodes { ...Tags ...PostTitle } } }\`, [Tags])
expectType<string[] | null>(useStaticQuery(withLocal).allMarkdownRemark.nodes[0]!.frontmatter!.tags)
expectType<string>(useStaticQuery(withLocal).allMarkdownRemark.nodes[0]!.frontmatter!.title)

// fragments defined in the document itself, before or after the operation
const after = useStaticQuery(graphql(\`query After { site { ...SiteFields } } fragment SiteFields on Site { id }\`))
expectType<string>(after.site!.id)
const before = useStaticQuery(graphql(\`fragment SiteFields2 on Site { id } query Before { site { ...SiteFields2 } }\`))
expectType<string>(before.site!.id)
const notAnyBefore: IsAny<typeof before> = false

// ReturnType and Parameters of graphql are those of Gatsby's tag
const tagDocument: ReturnType<typeof graphql> = graphql\`{ site { id } }\`
const tagParameters: Parameters<typeof graphql> = [Object.assign(["x"], { raw: ["x"] })]

// interfaces & inline fragments, aliases
const node = useStaticQuery(graphql(\`{ node(id: "1") { id ... on Site { siteTitle: siteMetadata { title } } } }\`))
expectType<string>(node.node!.id)

// documents are StaticQueryDocuments; <StaticQuery> infers the data of its query
const asDocument: StaticQueryDocument = seo
export const S = () => (
  <StaticQuery
    query={seo}
    render={(d) => {
      const notAnyRender: IsAny<typeof d> = false
      return d.site!.siteMetadata!.description
    }}
  />
)

// gql.tada types fields that don't exist as unknown (the build reports the invalid query)
expectType<{ doesNotExist: unknown } | null>(useStaticQuery(graphql(\`{ site { doesNotExist } }\`)).site)
// a document gql.tada can't type is an error at the call
// @ts-expect-error a syntax error
graphql(\`{ site { \`)
// an annotation doesn't override the query's data
// @ts-expect-error description is a string
const annotated: { site: { siteMetadata: { description: number } } } = useStaticQuery(seo)
`,
        "src/tagged.tsx": `${common}
import type { QueryResult, QueryVariables, FragmentResult } from "gatsby"
// Gatsby's tags get types by the names of their queries and fragments
export const query = graphql\`query TaggedPost($id: String) { markdownRemark(id: { eq: $id }) { ...PostLink } }\`
export default function Page({ data }: PageProps<QueryResult<"TaggedPost">>) {
  expectType<string>(data.markdownRemark!.fields!.slug)
  expectType<string>(data.markdownRemark!.frontmatter!.title)
  const notAny: IsAny<typeof data> = false
  return null
}
const seo = useStaticQuery<QueryResult<"TaggedSeo">>(graphql\`query TaggedSeo { site { siteMetadata { title description } } }\`)
expectType<string>(seo.site!.siteMetadata!.description)
const variables: QueryVariables<"TaggedPost"> = { id: "1" }
const link: FragmentResult<"PostLink"> = { fields: { slug: "/" }, frontmatter: { title: "t" } }
// @ts-expect-error a query that doesn't exist (or whose name is used by different queries)
type Missing = QueryResult<"Duplicate">
// @ts-expect-error a fragment that doesn't exist
type MissingFragment = FragmentResult<"Nope">
`,
        "src/gatsby-node.ts": `${common}
interface Variables { id: string }
export const createPages: GatsbyNode["createPages"] = async ({ graphql }) => {
  // the type of data follows from the query literal (variables of an interface type too)
  const vars: Variables = { id: "1" }
  const result = await graphql(\`query ($id: String) { allMarkdownRemark { nodes { id fields { slug } } } markdownRemark(id: { eq: $id }) { id } }\`, vars)
  expectType<string>(result.data!.allMarkdownRemark.nodes[0]!.id)
  expectType<string>(result.data!.allMarkdownRemark.nodes[0]!.fields!.slug)
  const notAnyNode: IsAny<typeof result.data> = false
  // fragments of the query string itself
  const own = await graphql(\`query { allMarkdownRemark { nodes { ...Own } } } fragment Own on MarkdownRemark { id }\`)
  expectType<string>(own.data!.allMarkdownRemark.nodes[0]!.id)
  // an annotated result sets the type of data, as in Gatsby
  const annotated: { errors?: any; data?: { custom: 1 } } = await graphql(\`{ whatever }\`)
  // site fragments aren't available in Node APIs (the query would fail): not in the type either
  const spread = await graphql(\`{ markdownRemark { ...PostTitle } }\`)
  // @ts-expect-error no fields of PostTitle
  spread.data!.markdownRemark!.frontmatter
  // explicit types still win
  const typed = await graphql<{ custom: number }>(\`{ whatever }\`)
  expectType<number>(typed.data!.custom)
  const anyData = await graphql<any>(\`{ whatever }\`)
  const isAny: IsAny<typeof anyData.data> = true
  const stringData = await graphql<string>(\`{ whatever }\`)
  expectType<string | undefined>(stringData.data)
  // a query that is not a literal: unknown, as before
  const text: string = "{ site { id } }"
  const dynamic = await graphql(text)
  expectType<unknown>(dynamic.data)
  // @ts-expect-error unknown
  dynamic.data!.site
}
`,
      })
      expect(errors).toBe("")
    })

    it("keeps Gatsby's tagged templates and explicit types unchanged", async () => {
      const errors = typecheck({
        "src/gatsby-graphql-env.d.ts": await env(),
        "src/pages/index.tsx": `${common}
const tagged = graphql\`query { site { siteMetadata { title } } }\`
const anything = useStaticQuery(tagged)
const isAny: IsAny<typeof anything> = true
expectType<{ x: number }>(useStaticQuery<{ x: number }>(tagged))
expectType<{ x: number }>(useStaticQuery<{ x: number }>(graphql(\`{ site { id } }\`)))
type Data = { site: { siteMetadata: { title: string } } }
export default function Page({ data }: PageProps<Data, { id: string }>) {
  expectType<string>(data.site.siteMetadata.title)
  return null
}
export function Head({ data }: HeadProps<Data>) {
  expectType<Data>(data)
  return null
}
// the defaults and loose types stay as they are
expectType<object>(({} as PageProps).data)
expectType<Record<string, unknown>>(({} as PageProps<Record<string, unknown>>).data)
const anyData: IsAny<PageProps<any>["data"]> = true
// generic page data, and PageProps of specific data assignable to PageProps (variance)
function pageData<T>(props: PageProps<T>): T {
  return props.data
}
function headData<T>(props: HeadProps<T>): { data: T } {
  return { data: props.data }
}
declare const props: PageProps<Data>
const loose: PageProps = props
const head: HeadFC<Data> = (p: HeadProps) => <title>{String(p.data)}</title>
export const T = () => <StaticQuery<Data> query={tagged} render={(d) => d.site.siteMetadata.title} />
`,
        "src/gatsby-node.ts": `${common}
export const createPages: GatsbyNode["createPages"] = async ({ graphql }) => {
  const result = await graphql<{ allX: { nodes: { id: string }[] } }, { id: string }>(\`{ allX { nodes { id } } }\`, { id: "1" })
  expectType<string>(result.data!.allX.nodes[0]!.id)
  // an annotated result sets the type of data, as in Gatsby
  const annotated: { errors?: any; data?: { custom: 1 } } = await graphql(\`{ whatever }\`)
  const { data }: { data?: { other: 2 } } = await graphql(\`{ site { id } }\`)
}
`,
      })
      expect(errors).toBe("")
    })

    it("types documents as any until the declaration file is generated", () => {
      const errors = typecheck({
        "src/pages/index.tsx": `${common}
const data = useStaticQuery(graphql(\`{ anything { goes } }\`))
const isAny: IsAny<typeof data> = true
export const query = graphql(\`{ x }\`)
export default function Page({ data }: PageProps<ResultOf<typeof query>>) {
  const isAnyToo: IsAny<typeof data> = true
  return null
}
export const createPages: GatsbyNode["createPages"] = async ({ graphql }) => {
  // as with Gatsby's types: unknown, or the type of an annotation
  const annotated: { errors?: any; data?: { custom: 1 } } = await graphql(\`{ x }\`)
  const result = await graphql(\`{ x }\`)
  expectType<unknown>(result.data)
  // @ts-expect-error unknown
  result.data!.x
}
`,
      })
      expect(errors).toBe("")
    })

    it("reports errors in the queries", async () => {
      const errors = typecheck({
        "src/gatsby-graphql-env.d.ts": await env(),
        "src/a.ts": `${common}\nconst n: number = useStaticQuery(graphql(\`{ site { siteMetadata { title } } }\`)).site!.siteMetadata!.title\n`,
      })
      expect(errors).toMatch(/src\/a\.ts\(\d+,\d+\): error TS2322/)
    })

    it("resolves its declaration files with moduleResolution node16 (tsc)", async () => {
      const tsc = path.join(pkgDir, "node_modules/typescript/bin/tsc")
      const errors = typecheck(
        {
          "src/gatsby-graphql-env.d.ts": await env(),
          "src/index.mts": `import { graphql, useStaticQuery, type PageProps, type GatsbyConfig } from "gatsby"
// an unresolved import of the declaration files makes types any (and \`0 extends 1 & T\` checks
// any too): any has every key
type Resolved<T> = "__notAKey" extends keyof T ? "unresolved" : "resolved"
const data = useStaticQuery(graphql(\`{ site { siteMetadata { title } } }\`))
export const document: Resolved<typeof data> = "resolved"
export const location: Resolved<PageProps["location"]> = "resolved"
export const reporter: Resolved<Exclude<GatsbyConfig["reporter"], unknown[] | undefined>> = "resolved"
`,
        },
        tsc,
        { module: "node16", moduleResolution: "node16", jsx: undefined, skipLibCheck: true },
      )
      expect(errors).toBe("")
    })
  })
})

describe("custom scalars", () => {
  const schema = buildSchema(`scalar GatsbyImageData\nscalar Upload\ntype Query { a: Int }`)
  const dirs: string[] = []
  afterAll(() => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })))
  /** a site with these packages installed (their package.json) */
  const site = (...packages: string[]) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-scalars-"))
    dirs.push(dir)
    for (const name of packages) {
      fs.mkdirSync(path.join(dir, "node_modules", name), { recursive: true })
      fs.writeFileSync(path.join(dir, "node_modules", name, "package.json"), "{}")
    }
    return path.join(dir, "site")
  }

  it("types GatsbyImageData with the installed image package's IGatsbyImageData", () => {
    expect(customScalars(schema, site())).toEqual({ GatsbyImageData: "any", Upload: "any" })
    expect(customScalars(schema, site("gatsby-plugin-image")).GatsbyImageData).toBe(
      `import("gatsby-plugin-image").IGatsbyImageData`,
    )
    // @goatly/image (its replacement), when gatsby-plugin-image isn't installed
    expect(customScalars(schema, site("@goatly/image")).GatsbyImageData).toBe(
      `import("@goatly/image").IGatsbyImageData`,
    )
    expect(
      customScalars(schema, site("@goatly/image", "gatsby-plugin-image")).GatsbyImageData,
    ).toBe(`import("gatsby-plugin-image").IGatsbyImageData`)
  })
})
