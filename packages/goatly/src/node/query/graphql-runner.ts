import {
  GraphQLError,
  Kind,
  parse,
  specifiedRules,
  validate,
  getVariableValues,
  NoUnusedFragmentsRule,
  KnownFragmentNamesRule,
  type DocumentNode,
  type GraphQLSchema,
  type OperationDefinitionNode,
} from "../gql"
import { createGraphQLContext, getSchema } from "../schema"
import { executeDocument } from "../engine"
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
  /** the data as JSON text (with the `json` option) */
  json?: string
  errors?: readonly GraphQLError[]
}

/** the document's operation (graphql-js' buildExecutionContext), or its errors */
function operationOf(document: DocumentNode): OperationDefinitionNode | readonly GraphQLError[] {
  let operation: OperationDefinitionNode | undefined
  for (const d of document.definitions) {
    if (d.kind !== Kind.OPERATION_DEFINITION) continue
    if (operation)
      return [
        new GraphQLError("Must provide operation name if query contains multiple operations."),
      ]
    operation = d
  }
  if (!operation) return [new GraphQLError("Must provide an operation.")]
  return operation
}

/**
 * Runs a GraphQL query against the site's schema in the engine (@goatly/wasm). Documents are
 * parsed and validated once and cached (page templates execute the same query many times). With
 * `dependencies` the nodes and node types the query reads are recorded (incremental query
 * running).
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
  let document: DocumentNode
  if (typeof query !== "string") document = query
  else {
    const prepared = prepare(query, schema)
    if (prepared.errors.length) return { errors: prepared.errors }
    document = prepared.document
  }
  const operation = operationOf(document)
  if (!("kind" in operation)) return { errors: operation }
  if (operation.operation !== "query")
    return {
      data: null,
      errors: [
        new GraphQLError(`Schema is not configured to execute ${operation.operation} operation.`, {
          nodes: operation,
        }),
      ],
    }
  // (graphql-js' assertValidExecutionArguments)
  if (variables != null && typeof variables !== "object")
    throw new Error(
      "Variables must be provided as an Object where each property is a variable value. Perhaps look to see if an unparsed JSON string was provided.",
    )
  const coerced = getVariableValues(schema, operation.variableDefinitions ?? [], variables ?? {}, {
    maxErrors: 50,
  })
  if (coerced.errors) return { errors: coerced.errors }
  const track = dependencies && path ? path : undefined
  if (track) registerRunningQuery(track, dependencies!)
  try {
    const result = await executeDocument(
      schema,
      document,
      operation,
      coerced.coerced,
      // As in Gatsby (withResolverContext), the resolver context starts with the query's
      // variables: for page queries the page (`componentPath`, `path`, …) and its context
      { ...variables, ...createGraphQLContext(path, dependencies) },
      dependencies,
      { json: options?.json, plainObjects: options?.plainObjects },
    )
    const out: QueryResult = {}
    if (result.errors) out.errors = result.errors
    if (options?.json) out.json = result.json
    else out.data = result.data as Record<string, any> | null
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

export { KnownFragmentNamesRule }
