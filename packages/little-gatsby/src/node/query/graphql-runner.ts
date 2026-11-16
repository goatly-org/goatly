import {
  execute,
  parse,
  specifiedRules,
  validate,
  NoUnusedFragmentsRule,
  KnownFragmentNamesRule,
  type DocumentNode,
  type GraphQLError,
  type GraphQLSchema,
} from "../gql"
import { createGraphQLContext, getSchema } from "../schema"
import type { QueryDependencies } from "./dependencies"

const documentCache = new Map<
  string,
  { schema: GraphQLSchema; document: DocumentNode; errors: readonly GraphQLError[] }
>()
const rules = specifiedRules.filter((r) => r !== NoUnusedFragmentsRule)

export function clearDocumentCache() {
  documentCache.clear()
}

function prepare(query: string, schema: GraphQLSchema) {
  const cached = documentCache.get(query)
  if (cached && cached.schema === schema) return cached
  let document: DocumentNode
  try {
    document = parse(query)
  } catch (e) {
    const entry = {
      schema,
      document: { kind: "Document", definitions: [] } as any,
      errors: [e as GraphQLError],
    }
    documentCache.set(query, entry)
    return entry
  }
  const errors = validate(schema, document, rules)
  const entry = { schema, document, errors }
  documentCache.set(query, entry)
  return entry
}

export interface QueryResult {
  data?: Record<string, any> | null
  errors?: readonly GraphQLError[]
}

/**
 * Runs a GraphQL query against the current schema. Documents are parsed and
 * validated once and cached (page templates execute the same query many times).
 */
/**
 * Runs a GraphQL query against the site's schema. With `dependencies` the nodes and node types
 * the query reads are recorded (incremental query running).
 */
export async function runGraphQL(
  query: string | DocumentNode,
  variables: Record<string, unknown> = {},
  path?: string,
  dependencies?: QueryDependencies,
): Promise<QueryResult> {
  const schema = getSchema()
  if (typeof query !== "string") {
    return execute({
      schema,
      document: query,
      variableValues: variables,
      contextValue: createGraphQLContext(path, dependencies),
    }) as Promise<QueryResult>
  }
  const { document, errors } = prepare(query, schema)
  if (errors.length) return { errors }
  return execute({
    schema,
    document,
    variableValues: variables,
    contextValue: createGraphQLContext(path, dependencies),
  }) as Promise<QueryResult>
}

/** The `graphql` helper passed to createPages / onPostBuild etc. */
export function graphqlForApis(query: string, variables?: Record<string, unknown>) {
  return runGraphQL(query, variables ?? {}, undefined)
}

export { KnownFragmentNamesRule }
