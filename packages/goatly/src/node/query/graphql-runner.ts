import {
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
import { executeQuery } from "./execute"
import {
  registerRunningQuery,
  unregisterRunningQuery,
  type QueryDependencies,
} from "./dependencies"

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

/** the parsed and validated document of a query (cached, as runGraphQL uses it) */
export function preparedDocument(query: string, schema: GraphQLSchema = getSchema()) {
  return prepare(query, schema)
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
  /** `plainObjects`: the result is only serialized (see executeQuery) */
  options?: { plainObjects?: boolean },
): Promise<QueryResult> {
  const schema = getSchema()
  let document: DocumentNode
  if (typeof query !== "string") document = query
  else {
    const prepared = prepare(query, schema)
    if (prepared.errors.length) return { errors: prepared.errors }
    document = prepared.document
  }
  const track = dependencies && path ? path : undefined
  if (track) registerRunningQuery(track, dependencies!)
  try {
    return (await executeQuery(
      {
        schema,
        document,
        variableValues: variables,
        // As in Gatsby (withResolverContext), the resolver context starts with the query's
        // variables: for page queries the page (`componentPath`, `path`, …) and its context
        contextValue: { ...variables, ...createGraphQLContext(path, dependencies) },
      },
      options,
    )) as QueryResult
  } finally {
    if (track) unregisterRunningQuery(track, dependencies!)
  }
}

/** The `graphql` helper passed to createPages / onPostBuild etc. */
export function graphqlForApis(query: string, variables?: Record<string, unknown>) {
  return runGraphQL(query, variables ?? {}, undefined)
}

export { KnownFragmentNamesRule }
