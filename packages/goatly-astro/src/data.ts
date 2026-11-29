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

function queryText(query: string | TemplateStringsArray, values: unknown[]): string {
  if (typeof query === "string") return query
  // a tagged template: graphql`{ site { siteMetadata { title } } }`
  if (values.length)
    throw new TypeError(
      "graphql`…` does not take ${} placeholders: pass variables as the second argument of graphql(query, variables)",
    )
  return query.join("")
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
  const tagged = typeof query !== "string"
  const text = queryText(query, tagged ? [variables, ...rest].filter((v) => v !== undefined) : [])
  const bridge = requireBridge("graphql() of @goatly/astro/data")
  await bridge.ready()
  const result = await bridge.query<TData>(text, tagged ? undefined : variables)
  if (result.errors?.length) throw new GraphQLQueryError(text, result.errors)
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
  const bridge = requireBridge("graphqlResult() of @goatly/astro/data")
  await bridge.ready()
  return bridge.query<TData>(query, variables)
}
