# Typed GraphQL

TypeScript can't type Gatsby's `graphql` tagged templates. In goatly, `graphql` is also a function,
as in [gql.tada](https://gql-tada.0no.co). TypeScript then infers the result of a query from the
query and the site's schema, without generated types that you have to import by name.

- [Queries with `graphql()`](#queries-with-graphql)
- [Types for existing tags](#types-for-existing-tags)
- [Fragments](#fragments)
- [Node APIs](#node-apis)
- [The generated file](#the-generated-file)
- [Custom scalars](#custom-scalars)
- [Good to know](#good-to-know)

## Queries with `graphql()`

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

| Type or function                              | What it gives                                                    |
| --------------------------------------------- | ---------------------------------------------------------------- |
| `ResultOf<typeof query>`                      | The data of a query, e.g. for `PageProps<…>` and `HeadProps<…>`. |
| `VariablesOf<typeof query>`                   | The variables of a query.                                        |
| `useStaticQuery(graphql(…))`, `<StaticQuery>` | Infer their data. Their documents are `StaticQueryDocument`s.    |

`graphql()` calls are compiled away like the tags, for page queries, static queries, and fragments,
with the same hashes. Two rules:

- The query must be a string literal, without `${...}`. Anything else is a build error.
- Only `graphql` imported from `"gatsby"` is compiled, not gql.tada's own `graphql`, e.g. for a
  client of another API.

Explicit types (`useStaticQuery<Data>(…)`, `PageProps<Data>`) still win.

## Types for existing tags

You don't have to rewrite your tags. Queries and fragments with a name have types:

```tsx
import { graphql, type PageProps, type QueryResult } from "gatsby"

export default function BlogPost({ data }: PageProps<QueryResult<"BlogPostBySlug">>) {
  // …
}

export const query = graphql`
  query BlogPostBySlug($slug: String!) {
    # …
  }
`
```

`QueryResult<"Name">`, `QueryVariables<"Name">`, and `FragmentResult<"Name">` are exported by
`"gatsby"`. The tags stay as they are, so the code still runs with Gatsby (whose types don't have
these names). A name that different queries use is left out, with a warning.

## Fragments

Fragments are global, as in Gatsby. Every fragment of the site, its plugins, and `.cache/fragments`
can be spread by its name. Fragments are not masked: results contain their fields, like the data.

You can also pass fragment documents as the second argument, as in gql.tada (`graphql(query,
[PostLink])`). This is only for the types. The build finds fragments by their names, which are
unique, in the files that it scans (`src/` of the site and its plugins).

## Node APIs

Once the types exist, the `graphql` helper of `createPages` and others infers `data` from a query
that is a string literal.

- The site's fragments aren't available there.
- As in Gatsby, `graphql<Data>(…)`, or the type that the result is assigned to, sets the type
  instead.
- Strings that aren't literals give `data: unknown`.
- The helper has two signatures, so a typed stand-in for it needs types for its parameters: `const
  fake: CreatePagesArgs["graphql"] = async (query: string, variables?: object) => …`.

## The generated file

The types come from `src/gatsby-graphql-env.d.ts`. goatly writes it in `build` and `develop`, after
it extracted the queries, and again in develop when the schema, the fragments, or the queries
change.

- **Commit it**, so that type checks work before the first build. Until it exists, documents are
  typed `any`, and the `data` of the Node API helper is `unknown`.
- It is generated for sites with a `tsconfig.json` that use `graphql()` calls or the types above.
  Sites with only tags get no new file.
- goatly never writes over a file that it did not write.
- Its header turns off ESLint, oxlint, Biome, Prettier, and oxfmt for it.
- A TypeScript program can only include the file of one site.

The `gqlTada` option in gatsby-config changes this:

| `gqlTada`                                              | Effect                                         |
| ------------------------------------------------------ | ---------------------------------------------- |
| not set                                                | Generates the file for sites that use it.      |
| `true`                                                 | Generates the file in any case.                |
| `false`                                                | Never generates the file.                      |
| `{ typesOutputPath: "types/gatsby-graphql-env.d.ts" }` | Moves the file. Your tsconfig must include it. |

## Custom scalars

| Scalar            | Type                                                                                                                    |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `Date`            | `string`                                                                                                                |
| `JSON`            | `any`                                                                                                                   |
| `GatsbyImageData` | `IGatsbyImageData` of gatsby-plugin-image or [`@goatly/image`](../packages/goatly-image), when one of them is installed |
| others            | `any`, as in Gatsby's typegen                                                                                           |

Declare or override types in the global `GatsbyGraphQLScalars` interface:

```ts
// src/graphql-scalars.d.ts
declare global {
  interface GatsbyGraphQLScalars {
    JSON: Record<string, unknown>
  }
}
export {}
```

## Good to know

- Fields that don't exist are typed `unknown`, and the build reports the invalid query. A document
  that gql.tada can't parse is a type error at the `graphql()` call.
- The types need TypeScript 5.0 or newer.
- gql.tada is not a dependency. Its type definitions are included (MIT, `types/vendor/`).
- `graphqlTypegen` and its `Queries.*` types are [not supported](compatibility.md#not-supported).
