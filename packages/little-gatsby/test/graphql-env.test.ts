import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { afterAll, describe, expect, it } from "vitest"
import { buildSchema, parse, type FragmentDefinitionNode } from "../src/node/gql"
import { graphqlEnvFile, renderGraphQLEnv, writeGraphQLEnv } from "../src/node/query/graphql-env"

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
    // a global script: no imports or exports, whatever name little-gatsby is installed under
    expect(out).not.toMatch(/^\s*(import|export)\b/m)
    expect(await renderGraphQLEnv(schema, new Map())).toContain("fragments: {};")
  })

  it("escapes fragment sources as string literal types", async () => {
    const out = await renderGraphQLEnv(
      schema,
      fragmentsOf('fragment Q on Site { buildTime(formatString: "`${x}` \\"Ä\\"") }'),
    )
    expect(out).toContain(`buildTime(formatString: \\"\`\${x}\` \\\\\\"Ä\\\\\\"\\")`)
  })

  it("is generated for TypeScript sites by default, at src/graphql-env.d.ts", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-env-"))
    try {
      expect(graphqlEnvFile(dir, undefined)).toBeUndefined()
      expect(graphqlEnvFile(dir, true)).toBe(path.join(dir, "src/graphql-env.d.ts"))
      fs.writeFileSync(path.join(dir, "tsconfig.json"), "{}")
      expect(graphqlEnvFile(dir, undefined)).toBe(path.join(dir, "src/graphql-env.d.ts"))
      expect(graphqlEnvFile(dir, false)).toBeUndefined()
      expect(graphqlEnvFile(dir, { outputPath: "types/gql.d.ts" })).toBe(
        path.join(dir, "types/gql.d.ts"),
      )
      const file = path.join(dir, "src/graphql-env.d.ts")
      expect(writeGraphQLEnv(file, "a")).toBe(true)
      expect(writeGraphQLEnv(file, "a")).toBe(false)
      expect(writeGraphQLEnv(file, "b")).toBe(true)
      expect(fs.readFileSync(file, "utf8")).toBe("b")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  describe("type checking (tsrs)", () => {
    const tsrs = path.resolve(import.meta.dirname, "../../../node_modules/.bin/tsrs")
    const dirs: string[] = []
    afterAll(() => {
      for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
    })
    // inside the package (in its ignored .cache), so that react, @types/node etc. resolve
    const root = path.resolve(import.meta.dirname, "../.cache/type-tests")
    /** a site linking "gatsby" to this package, with the given files; returns tsrs' errors */
    function typecheck(files: Record<string, string>): string {
      fs.mkdirSync(root, { recursive: true })
      const dir = fs.mkdtempSync(path.join(root, "site-"))
      dirs.push(dir)
      fs.mkdirSync(path.join(dir, "node_modules"))
      fs.symlinkSync(path.resolve(import.meta.dirname, ".."), path.join(dir, "node_modules/gatsby"))
      const tsconfig = {
        compilerOptions: {
          target: "ES2023",
          lib: ["ES2024", "DOM"],
          module: "preserve",
          moduleResolution: "bundler",
          jsx: "react-jsx",
          strict: true,
          noEmit: true,
          // also reports errors of our own declaration files (see below)
          skipLibCheck: false,
          types: ["node"],
        },
        include: ["src"],
      }
      fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify(tsconfig))
      for (const [name, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
        fs.writeFileSync(path.join(dir, name), content)
      }
      try {
        execFileSync(tsrs, ["--noEmit", "-p", "."], { cwd: dir, encoding: "utf8", stdio: "pipe" })
        return ""
      } catch (e: any) {
        // the site's errors and those of types/graphql-tada.d.ts (other declaration files, including
        // types/index.d.ts, have errors of their own with skipLibCheck: false)
        return String(e.stdout)
          .split("\n")
          .filter((l) => /^(src\/|.*types\/graphql-tada\.d\.ts)/.test(l.trim()))
          .join("\n")
      }
    }

    const common = `
import * as React from "react"
import { graphql, useStaticQuery, StaticQuery, type PageProps, type HeadProps, type ResultOf, type VariablesOf, type GatsbyNode } from "gatsby"
type IsAny<T> = 0 extends 1 & T ? true : false
export function expectType<T>(_value: T) {}
`

    it("types graphql() documents with the site's schema and fragments", async () => {
      const errors = typecheck({
        "src/graphql-env.d.ts": await renderGraphQLEnv(schema, siteFragments),
        "src/scalars.d.ts": `interface GatsbyGraphQLScalars { GatsbyImageData: { images: unknown } }`,
        "src/pages/index.tsx": `${common}
// static queries
const seo = graphql(\`query Seo { site { siteMetadata { title description } buildTime } }\`)
const data = useStaticQuery(seo)
expectType<string | null>(data.site!.siteMetadata!.title)
expectType<string>(data.site!.siteMetadata!.description)
expectType<string | null>(data.site!.buildTime) // Date: string
// @ts-expect-error description is a string
expectType<number>(data.site!.siteMetadata!.description)
const notAny: IsAny<typeof data> = false
expectType<number>(useStaticQuery(graphql(\`{ allMarkdownRemark { totalCount } }\`)).allMarkdownRemark.totalCount)

// page queries: global fragments by name (with their own spreads), variables
export const query = graphql(\`query Post($id: String) { markdownRemark(id: { eq: $id }) { ...PostLink data image } }\`)
type Data = ResultOf<typeof query>
declare const page: Data
expectType<string>(page.markdownRemark!.fields!.slug)
expectType<string>(page.markdownRemark!.frontmatter!.title)
expectType<any>(page.markdownRemark!.data) // JSON: any
expectType<{ images: unknown } | null>(page.markdownRemark!.image) // GatsbyGraphQLScalars
const variables: VariablesOf<typeof query> = { id: "1" }
// @ts-expect-error id is a string
const wrongVariables: VariablesOf<typeof query> = { id: 1 }

// PageProps / HeadProps take the query's type
export default function Page({ data }: PageProps<typeof query>) {
  expectType<string>(data.markdownRemark!.fields!.slug)
  // @ts-expect-error unknown field
  data.markdownRemark!.nope
  return null
}
export function Head({ data }: HeadProps<typeof query, { id: string }>) {
  expectType<string>(data.markdownRemark!.frontmatter!.title)
  return null
}

// fragment documents passed as the second argument (gql.tada's way) work too
const Tags = graphql(\`fragment Tags on MarkdownRemark { frontmatter { tags } }\`)
const withLocal = graphql(\`{ allMarkdownRemark { nodes { ...Tags ...PostTitle } } }\`, [Tags])
expectType<readonly string[] | null>(useStaticQuery(withLocal).allMarkdownRemark.nodes[0]!.frontmatter!.tags)

// interfaces & inline fragments, aliases
const node = useStaticQuery(graphql(\`{ node(id: "1") { id ... on Site { siteTitle: siteMetadata { title } } } }\`))
expectType<string>(node.node!.id)

// <StaticQuery> infers the data of its query
export const S = () => (
  <StaticQuery query={seo} render={(d) => d.site!.siteMetadata!.description} />
)

// gql.tada types fields that don't exist as unknown (the build reports the invalid query)
expectType<{ doesNotExist: unknown } | null>(useStaticQuery(graphql(\`{ site { doesNotExist } }\`)).site)
`,
        "src/gatsby-node.ts": `${common}
export const createPages: GatsbyNode["createPages"] = async ({ graphql }) => {
  // the type of data follows from the query literal
  const result = await graphql(\`{ allMarkdownRemark { nodes { id ...PostLink } } }\`)
  expectType<string>(result.data!.allMarkdownRemark.nodes[0]!.id)
  expectType<string>(result.data!.allMarkdownRemark.nodes[0]!.fields!.slug)
  // explicit types still win
  const typed = await graphql<{ custom: number }>(\`{ whatever }\`)
  expectType<number>(typed.data!.custom)
  const anyData = await graphql<any>(\`{ whatever }\`)
  const isAny: IsAny<typeof anyData.data> = true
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
        "src/graphql-env.d.ts": await renderGraphQLEnv(schema, siteFragments),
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
export const T = () => <StaticQuery<Data> query={tagged} render={(d) => d.site.siteMetadata.title} />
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
export default function Page({ data }: PageProps<typeof query>) {
  const isAnyToo: IsAny<typeof data> = true
  return null
}
export const createPages: GatsbyNode["createPages"] = async ({ graphql }) => {
  const result = await graphql(\`{ x }\`)
  const isAnyAsWell: IsAny<typeof result.data> = true
}
`,
      })
      expect(errors).toBe("")
    })

    it("reports errors in the declaration file's queries with the line", async () => {
      const errors = typecheck({
        "src/graphql-env.d.ts": await renderGraphQLEnv(schema, siteFragments),
        "src/a.ts": `${common}\nconst n: number = useStaticQuery(graphql(\`{ site { siteMetadata { title } } }\`)).site!.siteMetadata!.title\n`,
      })
      expect(errors).toMatch(/src\/a\.ts\(\d+,\d+\): error TS2322/)
    })
  })
})
