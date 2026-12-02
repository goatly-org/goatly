import { GraphQLError, type DocumentNode, type GraphQLSchema } from "../gql"
import type { Prepared } from "@goatly/wasm"
import { createGraphQLContext, getSchema } from "../schema"
import { executeDocument, prepareDocument, preparedErrors } from "../engine"
import {
  registerRunningQuery,
  unregisterRunningQuery,
  type QueryDependencies,
} from "./dependencies"

/**
 * Documents parsed and validated by the engine, by query text (page templates execute the same
 * query many times), for the schema they were validated against.
 */
const documentCache = new Map<string, { schema: GraphQLSchema; prepared: Prepared }>()

export function clearDocumentCache() {
  documentCache.clear()
}

function prepare(query: string, schema: GraphQLSchema): Prepared {
  const cached = documentCache.get(query)
  if (cached && cached.schema === schema) return cached.prepared
  const prepared = prepareDocument(schema, query)
  documentCache.set(query, { schema, prepared })
  return prepared
}

export interface QueryResult {
  data?: Record<string, any> | null
  /** the data as JSON text (with the `json` option) */
  json?: string
  errors?: readonly GraphQLError[]
}

/** the text of a document given as an AST (graphql-tag's documents keep their source) */
function sourceOf(document: DocumentNode): string {
  const body = document.loc?.source?.body
  if (typeof body !== "string")
    throw new Error(
      "goatly: a GraphQL document must be given as text (or a parsed document that keeps its source, like graphql-tag's)",
    )
  return body
}

/**
 * Runs a GraphQL query against the site's schema in the engine (@goatly/wasm): it parses and
 * validates the document (once per query text and schema), coerces the variables and executes
 * it. With `dependencies` the nodes and node types the query reads are recorded (incremental
 * query running).
 */
export async function runGraphQL(
  query: string | DocumentNode,
  variables: Record<string, unknown> = {},
  path?: string,
  dependencies?: QueryDependencies,
  options?: {
    /** result objects with Object.prototype (only serialized), else prototype-less ones */
    plainObjects?: boolean
    /** the data as JSON text (`json`), not as an object */
    json?: boolean
  },
): Promise<QueryResult> {
  const schema = getSchema()
  const prepared = prepare(typeof query === "string" ? query : sourceOf(query), schema)
  if (prepared.kind !== "valid") return { errors: preparedErrors(prepared) }
  // (graphql-js' buildExecutionContext)
  if (prepared.operations > 1)
    return {
      errors: [
        new GraphQLError("Must provide operation name if query contains multiple operations."),
      ],
    }
  if (prepared.operations === 0) return { errors: [new GraphQLError("Must provide an operation.")] }
  if (prepared.operation !== "query") {
    const operation = prepared
      .ast()
      .document.definitions.find((d: any) => d.kind === "OperationDefinition")
    return {
      data: null,
      errors: [
        new GraphQLError(`Schema is not configured to execute ${prepared.operation} operation.`, {
          nodes: operation,
        }),
      ],
    }
  }
  // (graphql-js' assertValidExecutionArguments)
  if (variables != null && typeof variables !== "object")
    throw new Error(
      "Variables must be provided as an Object where each property is a variable value. Perhaps look to see if an unparsed JSON string was provided.",
    )
  const track = dependencies && path ? path : undefined
  if (track) registerRunningQuery(track, dependencies!)
  try {
    const result = await executeDocument(
      schema,
      prepared.doc!,
      variables ?? {},
      // As in Gatsby (withResolverContext), the resolver context starts with the query's
      // variables: for page queries the page (`componentPath`, `path`, …) and its context
      { ...variables, ...createGraphQLContext(path, dependencies) },
      dependencies,
      { json: options?.json, plainObjects: options?.plainObjects },
    )
    const out: QueryResult = {}
    if (result.errors) out.errors = result.errors
    if (options?.json) out.json = result.json
    else if (!result.errors || result.data !== undefined)
      out.data = result.data as Record<string, any> | null
    return out
  } finally {
    if (track) unregisterRunningQuery(track, dependencies!)
  }
}

/** The `graphql` helper passed to createPages / onPostBuild etc. */
export function graphqlForApis(query: string, variables?: Record<string, unknown>) {
  return runGraphQL(query, variables ?? {}, undefined)
}

/** `{ data, pageContext }` as JSON of a page query's result (`json`: the data's JSON text) */
export function pageResultJson(json: string | undefined, pageContext: unknown): string {
  const context = JSON.stringify(pageContext)
  let out = "{"
  if (json !== undefined) out += `"data":${json}`
  if (context !== undefined) out += `${json !== undefined ? "," : ""}"pageContext":${context}`
  return out + "}"
}
