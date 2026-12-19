export interface GraphQLErrorInfo {
  message: string
  locations?: ReadonlyArray<{ line: number; column: number }>
  path?: ReadonlyArray<string | number>
}

/** A query failed: `errors` are the GraphQL errors, `query` its text. */
export declare class GraphQLQueryError extends Error {
  readonly errors: GraphQLErrorInfo[]
  readonly query: string
  constructor(query: string, errors: GraphQLErrorInfo[])
}

/**
 * Runs a query against the Gatsby site's GraphQL schema (its source and transformer plugins,
 * gatsby-node's schema customization) and resolves to its `data`. Rejects with a
 * `GraphQLQueryError` when the query has errors.
 *
 * ```astro
 * ---
 * import { graphql } from "@goatly/astro/data"
 * const { site } = await graphql(`{ site { siteMetadata { title } } }`)
 * const { markdownRemark: post } = await graphql(
 *   `query ($slug: String!) { markdownRemark(fields: { slug: { eq: $slug } }) { html } }`,
 *   { slug: Astro.params.slug },
 * )
 * ---
 * ```
 *
 * It runs while Astro renders: at build time for prerendered pages, on request in `astro dev`.
 * Unlike a Gatsby page query it is not extracted or compiled: it can be any string, and takes its
 * variables as the second argument.
 */
export declare function graphql<TData = Record<string, any>>(
  query: string,
  variables?: Record<string, unknown>,
): Promise<TData>
/** As a tag, for queries without variables: `await graphql\`{ site { … } }\`` */
export declare function graphql<TData = Record<string, any>>(
  query: TemplateStringsArray,
): Promise<TData>

/**
 * Like `graphql()`, but resolves to `{ data, errors }` instead of rejecting on errors, like the
 * `graphql` helper of gatsby-node's `createPages`.
 */
export declare function graphqlResult<TData = Record<string, any>>(
  query: string,
  variables?: Record<string, unknown>,
): Promise<{ data?: TData | null; errors?: GraphQLErrorInfo[] }>
