/**
 * `@goatly/astro/data`: the site's GraphQL data layer (Gatsby's source and transformer plugins,
 * gatsby-node's schema customization) in Astro pages, endpoints and `getStaticPaths()`.
 */
import type { HostQueryError } from "goatly/node"
import { requireBridge } from "./bridge"

/** A query failed: `errors` are the GraphQL errors, `query` its text. */
export class GraphQLQueryError extends Error {
  readonly errors: HostQueryError[]
  readonly query: string
  constructor(query: string, errors: HostQueryError[]) {
    const where = (e: HostQueryError) =>
      e.locations?.length ? ` (line ${e.locations[0]!.line}, column ${e.locations[0]!.column})` : ""
    super(
      `GraphQL query failed:\n${errors.map((e) => `  - ${e.message}${where(e)}`).join("\n")}\n\n${query.trim()}`,
    )
    this.name = "GraphQLQueryError"
    this.errors = errors
    this.query = query
  }
}

/**
 * Runs a query against the site's GraphQL schema and resolves to its `data`. Rejects with a
 * `GraphQLQueryError` when the query has errors.
 *
 * ```astro
 * ---
 * import { graphql } from "@goatly/astro/data"
 * const { site } = await graphql(`{ site { siteMetadata { title } } }`)
 * ---
 * ```
 *
 * It runs while Astro renders the page: at build time for prerendered pages, on request in
 * `astro dev`. (The query is not extracted or compiled: unlike a Gatsby page query, it can be any
 * string, and takes its variables as the second argument.)
 */
export async function graphql<TData = Record<string, any>>(
  query: string | TemplateStringsArray,
  variables?: Record<string, unknown>,
  ...rest: unknown[]
): Promise<TData> {
  if (typeof query !== "string") {
    // a tagged template: graphql`{ site { siteMetadata { title } } }`
    if (variables !== undefined || rest.length)
      throw new TypeError(
        "graphql`…` does not take ${} placeholders: pass variables as the second argument of graphql(query, variables)",
      )
    query = query.join("")
  }
  const result = await requireBridge("graphql() of @goatly/astro/data").query<TData>(
    query,
    variables,
  )
  if (result.errors?.length) throw new GraphQLQueryError(query, result.errors)
  return result.data as TData
}

/**
 * Like `graphql()`, but resolves to `{ data, errors }` instead of rejecting on errors, like the
 * `graphql` helper of gatsby-node's `createPages`.
 */
export async function graphqlResult<TData = Record<string, any>>(
  query: string,
  variables?: Record<string, unknown>,
): Promise<{ data?: TData | null; errors?: HostQueryError[] }> {
  return requireBridge("graphqlResult() of @goatly/astro/data").query<TData>(query, variables)
}
