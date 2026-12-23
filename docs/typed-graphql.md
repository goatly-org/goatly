# Typed GraphQL (gql.tada)

TypeScript can't type Gatsby's `graphql` tagged templates. In goatly, `graphql` is also a
function, in [gql.tada](https://gql-tada.0no.co)'s form, and TypeScript infers the result of a
query from the query and the site's schema:

```tsx
import { graphql, useStaticQuery, type PageProps, type ResultOf } from "gatsby"

export default function BlogPost({ data }: PageProps<ResultOf<typeof query>>) {
  return <h1>{data.markdownRemark?.frontmatter?.title}</h1> // string (`title: String!`)
}

export const query = graphql(`
  query BlogPost($id: String!) {
    markdownRemark(id: { eq: $id }) {
      frontmatter {
        title
      }
      ...PostLink
    }
  }
`)

function Seo() {
  const { site } = useStaticQuery(
    graphql(`
      {
        site {
          siteMetadata {
            title
          }
        }
      }
    `),
  )
  // site: { siteMetadata: { title: string | null } | null } | null
}
```

- `graphql()` calls are extracted and compiled away like the tags: page queries, static queries
  (`useStaticQuery`, `<StaticQuery>`) and fragments, with the same hashes. Only `graphql` imported
  from `"gatsby"` is compiled – not gql.tada's own `graphql`, e.g. for a client of another API. The
  query must be a string literal (no `${...}`); anything else is a build error.
- Fragments are global, as in Gatsby: every fragment of the site, its plugins and `.cache/fragments`
  can be spread by name. Fragment documents can also be passed as the second argument, as in gql.tada
  (`graphql(query, [PostLink])`), for the types: the build finds fragments by their names, which are
  global and unique, in the files it scans (`src/` of the site and its plugins). Fragments are not
  masked: results contain their fields, like the data.
- `ResultOf<typeof query>` and `VariablesOf<typeof query>` (exported by `"gatsby"`) give the types of
  a query's data and variables: `PageProps<ResultOf<typeof query>>`,
  `HeadProps<ResultOf<typeof query>>`. `useStaticQuery` and `<StaticQuery>` infer their data, and
  documents are `StaticQueryDocument`s. Explicit types (`useStaticQuery<Data>(…)`, `PageProps<Data>`)
  still win, and tagged templates keep their untyped results.
- Gatsby's tags get types by the names of their queries and fragments: `QueryResult<"Name">`,
  `QueryVariables<"Name">` and `FragmentResult<"Name">` (exported by `"gatsby"`), e.g.
  `PageProps<QueryResult<"BlogPostBySlug">>` for `graphql\`query BlogPostBySlug { ... }\``. The tags stay
  as they are, so the code still runs with Gatsby (whose types don't have these names). A name used by
  different queries is left out, with a warning.
- In Node APIs, the `graphql` helper (`createPages`, …) infers `data` from a query string literal once
  the types exist (without the site's fragments, which aren't available there). As in Gatsby,
  `graphql<Data>(…)` or the type the result is assigned to set the type instead, and strings that aren't
  literals give `data: unknown`. Since the helper has two signatures, a typed stand-in for it
  (`const fake: CreatePagesArgs["graphql"] = async (query: string, variables?: object) => …`) needs
  types for its parameters.
- The types come from `src/gatsby-graphql-env.d.ts`, which goatly writes after extracting the
  queries in `build` and `develop` (and again in develop when the schema, the fragments or the queries
  change). It is generated for sites with a `tsconfig.json` once they use `graphql()` calls or the types
  above (sites with only tags get no new file), and never over a file goatly did not write.
  Commit it, so that type checks work before the first build: until it exists, documents are typed
  `any` (and the Node API helper's `data` is `unknown`). `gqlTada: false` in gatsby-config turns it
  off, `gqlTada: { typesOutputPath: "types/gatsby-graphql-env.d.ts" }` moves it (your tsconfig must
  include it), and `gqlTada: true` generates it in any case. Its header turns off ESLint, oxlint,
  Biome, Prettier and oxfmt for it. A TypeScript program can only include the file of one site.
- Custom scalars: `Date` is a `string`, `JSON` is `any`, `GatsbyImageData` is gatsby-plugin-image's
  `IGatsbyImageData` when the plugin is installed (or [`@goatly/image`](../packages/goatly-image)'s), and others are `any` (as in Gatsby's typegen). Declare or override types
  in the global `GatsbyGraphQLScalars` interface:

  ```ts
  // src/graphql-scalars.d.ts
  declare global {
    interface GatsbyGraphQLScalars {
      JSON: Record<string, unknown>
    }
  }
  export {}
  ```

- gql.tada types fields that don't exist as `unknown` (the build reports the invalid query); a
  document it can't parse is a type error at the `graphql()` call.
- The types need TypeScript ≥ 5.0. gql.tada is not a dependency: its type definitions are included
  (MIT, `types/vendor/`).
- Gatsby's `graphqlTypegen` (`Queries.*` types) is not generated.
