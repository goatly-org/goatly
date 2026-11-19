// For TypeScript < 5.0, which can't read gql.tada's types: `graphql()` documents are typed `any`, and
// everything else is as with Gatsby's types. scripts/gen-ts4-types.mjs copies the type definitions
// with this file as graphql-tada.d.ts to dist/types-ts4/, which package.json maps TypeScript < 5.0 to.
import type { StaticQueryDocument } from "./index.js"

declare global {
  interface GatsbyGraphQLTypes {}
  interface GatsbyGraphQLScalars {}
}

export interface GraphQLDocument<
  Result = any,
  Variables = any,
  Decoration = void,
> extends StaticQueryDocument {
  __apiType?: (variables: Variables) => Result
  __decoration?: Decoration
}
export type ResultOf<Document> =
  Document extends GraphQLDocument<infer Result, any, any> ? Result : never
export type VariablesOf<Document> =
  Document extends GraphQLDocument<any, infer Variables, any> ? Variables : never
export type FragmentOf<Document> = ResultOf<Document>
export type HasGraphQLTypes = false
export type GraphQLDocumentOf<
  Source extends string,
  Fragments extends readonly unknown[],
> = GraphQLDocument<any, any>
export type GraphQLDocumentCheck<
  Source extends string,
  Fragments extends readonly unknown[],
> = unknown
export type DataOfQuery<Query> = any
export type NodeQueryData<Query> = unknown extends Query ? any : unknown
export type QueryName = string
export type FragmentName = string
export type QueryResult<Name extends string> = any
export type QueryVariables<Name extends string> = any
export type FragmentResult<Name extends string> = any
