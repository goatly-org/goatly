// gql.tada typing of `graphql()` documents (see `graphql` in ./index.d.ts and the README), for
// TypeScript >= 5.0. TypeScript < 5.0 gets ./graphql-tada.ts4.d.ts instead (see package.json).
import type { StaticQueryDocument } from "./index.js"
import type {
  DefinitionDecoration,
  DocumentDecoration,
  DocumentNodeLike,
  FragmentOf,
  ResultOf,
  TadaDocumentNode,
  VariablesOf,
  getDocumentNode,
  getFragmentsOfDocuments,
  parseDocument,
  schemaOfSetup,
} from "./vendor/gql-tada.js"

export type { FragmentOf, ResultOf, VariablesOf }

declare global {
  /**
   * The site's GraphQL schema and fragments for `graphql()` documents. little-gatsby generates the
   * declaration file that fills it (by default `src/gatsby-graphql-env.d.ts` in TypeScript sites)
   * when it extracts the queries, in `build` and `develop`.
   */
  interface GatsbyGraphQLTypes {}
  /**
   * TypeScript types of custom GraphQL scalars in `graphql()` results, merged over the defaults
   * (`Date: string`, `JSON: any`, `GatsbyImageData` from gatsby-plugin-image if it is installed;
   * other custom scalars are `any`), e.g. `interface GatsbyGraphQLScalars { Upload: File }`.
   */
  interface GatsbyGraphQLScalars {}
}

type Introspection = GatsbyGraphQLTypes extends { introspection: infer I } ? I : never
type FragmentSources = GatsbyGraphQLTypes extends { fragments: infer F } ? F : {}
type GeneratedScalars = GatsbyGraphQLTypes extends { scalars: infer S } ? S : {}
type Scalars = Omit<{ Date: string; JSON: any } & GeneratedScalars, keyof GatsbyGraphQLScalars> &
  GatsbyGraphQLScalars

/** `true` once the declaration file has been generated */
export type HasGraphQLTypes = [Introspection] extends [never] ? false : true

type Schema = schemaOfSetup<{ introspection: Introspection; scalars: Scalars }>

/** The definitions of a document with its operations first (gql.tada types the first definition) */
type OperationsFirst<
  Definitions extends readonly unknown[],
  Operations extends unknown[] = [],
  Fragments extends unknown[] = [],
> = Definitions extends readonly [infer Head, ...infer Rest]
  ? Head extends { readonly kind: infer Kind }
    ? `${Kind & string}` extends "OperationDefinition"
      ? OperationsFirst<Rest, [...Operations, Head], Fragments>
      : OperationsFirst<Rest, Operations, [...Fragments, Head]>
    : OperationsFirst<Rest, Operations, [...Fragments, Head]>
  : [...Operations, ...Fragments]

/** The fragment map of fragment documents for gql.tada (`{}`, not `never`, without any) */
type FragmentMap<Fragments extends readonly unknown[]> = [
  getFragmentsOfDocuments<Fragments>,
] extends [never]
  ? {}
  : getFragmentsOfDocuments<Fragments>

/**
 * gql.tada's document of `Source` with the fragment documents `Fragments`. The operation of a
 * document comes first, so that fragments defined before it in the same string work (as in Gatsby).
 * Fragments are not masked: like in Gatsby, results contain the fields of the fragments they spread.
 */
type TadaDocument<Source extends string, Fragments extends readonly unknown[]> =
  parseDocument<Source> extends {
    readonly kind: infer Kind
    readonly definitions: infer Definitions extends readonly unknown[]
  }
    ? { kind: Kind; definitions: OperationsFirst<Definitions> } extends infer Document extends
        DocumentNodeLike
      ? getDocumentNode<Document, Schema, FragmentMap<Fragments>, true>
      : never
    : never

/** The document of a fragment of the site, with the fragments it spreads */
type FragmentDocument<Name> = Name extends keyof FragmentSources
  ? FragmentSources[Name] extends readonly [infer Source extends string, ...infer Spreads]
    ? TadaDocument<Source, FragmentDocument<Spreads[number]>[]>
    : never
  : never

/**
 * The names of the fragments spread in nodes of a document parsed by gql.tada (its `kind`s are
 * graphql-js' `Kind` enum members).
 */
type Spreads<Node> = Node extends readonly unknown[]
  ? Spreads<Node[number]>
  : Node extends { readonly kind: infer Kind }
    ? `${Kind & string}` extends "FragmentSpread"
      ? Node extends { readonly name: { readonly value: infer Name } }
        ? Name
        : never
      : Node extends { readonly selectionSet: { readonly selections: infer Selections } }
        ? Spreads<Selections>
        : never
    : never

/** The names of fragment documents */
type FragmentNames<Fragments extends readonly unknown[]> =
  Fragments[number] extends DefinitionDecoration<infer Definition>
    ? Definition extends { fragment: infer Name }
      ? Name
      : never
    : never

/**
 * A typed `graphql()` document: its result type is `ResultOf<typeof document>`, its variables type
 * `VariablesOf<typeof document>`. A `StaticQueryDocument`, so it goes wherever a tag's document goes.
 */
export interface GraphQLDocument<Result = any, Variables = any, Decoration = void>
  extends
    StaticQueryDocument,
    DocumentDecoration<Result, Variables>,
    DefinitionDecoration<Decoration> {}

type AsGraphQLDocument<Document> =
  Document extends TadaDocumentNode<infer Result, infer Variables, infer Decoration>
    ? GraphQLDocument<Result, Variables, Decoration>
    : never

/**
 * The typed document of a `graphql()` call. The fragments of the site can be spread by name (like
 * in Gatsby), fragment documents passed as the second argument too (like in gql.tada; for the types
 * only: the build finds fragments by their names, which are global). Only the site fragments the
 * document spreads are passed to gql.tada, so that its cost does not grow with the number of
 * fragments of the site. Until the declaration file exists, the document is typed `any`.
 */
export type GraphQLDocumentOf<
  Source extends string,
  Fragments extends readonly unknown[],
> = HasGraphQLTypes extends true
  ? AsGraphQLDocument<
      TadaDocument<
        Source,
        [
          ...FragmentDocument<
            Exclude<Spreads<parseDocument<Source>["definitions"]>, FragmentNames<Fragments>>
          >[],
          ...Fragments,
        ]
      >
    >
  : GraphQLDocument<any, any>

/** Makes the `source` argument an error when gql.tada can't type the document. */
export type GraphQLDocumentCheck<
  Source extends string,
  Fragments extends readonly unknown[],
> = HasGraphQLTypes extends true
  ? [GraphQLDocumentOf<Source, Fragments>] extends [never]
    ? {
        "Invalid GraphQL document (a syntax error, or a fragment on a type that does not exist)": never
      }
    : unknown
  : unknown

type QueryTable = GatsbyGraphQLTypes extends { queries: infer Q } ? Q : {}

/** The names of the site's named queries (any string until the declaration file exists) */
export type QueryName = HasGraphQLTypes extends true ? keyof QueryTable & string : string
/** The names of the site's fragments (any string until the declaration file exists) */
export type FragmentName = HasGraphQLTypes extends true ? keyof FragmentSources & string : string

type QueryDocument<Name> = Name extends keyof QueryTable
  ? QueryTable[Name] extends infer Source extends string
    ? GraphQLDocumentOf<Source, []>
    : never
  : never

/**
 * The data of the site's query named `Name`, in a tag (`graphql\`query Name { ... }\``) or a
 * `graphql()` call: `PageProps<QueryResult<"Name">>`, `useStaticQuery<QueryResult<"Name">>(...)`.
 * `any` until the declaration file exists.
 */
export type QueryResult<Name extends QueryName> = HasGraphQLTypes extends true
  ? ResultOf<QueryDocument<Name>>
  : any
/** The variables of the site's query named `Name` */
export type QueryVariables<Name extends QueryName> = HasGraphQLTypes extends true
  ? VariablesOf<QueryDocument<Name>>
  : any
/** The data of the site's fragment named `Name` */
export type FragmentResult<Name extends FragmentName> = HasGraphQLTypes extends true
  ? ResultOf<FragmentDocument<Name>>
  : any

/** The data of `useStaticQuery(query)`: the result of a typed document, `any` otherwise */
export type DataOfQuery<Query> = unknown extends Query
  ? any
  : Query extends DocumentDecoration<infer Result, any>
    ? unknown extends Result
      ? any
      : Result
    : any

/**
 * The data of the `graphql` function of Node APIs (`createPages`) for a query string literal,
 * without the site's fragments (they aren't available there). `unknown` (as with Gatsby's types)
 * until the declaration file exists, for strings that aren't literals, and for queries gql.tada
 * can't type; `any` for `graphql<any>(…)`.
 */
export type NodeQueryData<Query> = unknown extends Query
  ? any
  : HasGraphQLTypes extends false
    ? unknown
    : string extends Query
      ? unknown
      : Query extends string
        ? [TadaDocument<Query, []>] extends [never]
          ? unknown
          : ResultOf<TadaDocument<Query, []>>
        : unknown

// only the declarations marked `export` are exported (not `Schema`, `TadaDocument`, …)
// oxlint-disable-next-line unicorn/require-module-specifiers
export {}
