// gql.tada typing of `graphql()` documents (see `graphql` in ./index.d.ts and the README).
import type {
  DocumentDecoration,
  ResultOf,
  TadaDocumentNode,
  initGraphQLTada,
  parseDocument,
} from "gql.tada"

declare global {
  /**
   * The site's GraphQL schema and fragments for `graphql()` documents. little-gatsby generates the
   * declaration file that fills it (by default `src/graphql-env.d.ts` in TypeScript sites) when
   * it extracts the queries, in `build` and `develop`.
   */
  interface GatsbyGraphQLTypes {}
  /**
   * TypeScript types of custom GraphQL scalars in `graphql()` results, merged over the defaults
   * (`Date: string`, `JSON: any`; other custom scalars are `unknown`), e.g.
   * `interface GatsbyGraphQLScalars { GatsbyImageData: IGatsbyImageData }`.
   */
  interface GatsbyGraphQLScalars {}
}

type Introspection = GatsbyGraphQLTypes extends { introspection: infer I } ? I : never
type FragmentSources = GatsbyGraphQLTypes extends { fragments: infer F } ? F : {}
type Scalars = Omit<{ Date: string; JSON: any }, keyof GatsbyGraphQLScalars> & GatsbyGraphQLScalars

/**
 * Whether `T` is `any`. (Not `0 extends 1 & T`: for a type parameter constrained to `string`,
 * TypeScript reduces `1 & T` to `never` before `any` is substituted.)
 */
type IsAny<T> = boolean extends (T extends never ? true : false) ? true : false

/** `true` once the declaration file has been generated */
export type HasGraphQLTypes = [Introspection] extends [never] ? false : true

declare const tada: initGraphQLTada<{
  introspection: Introspection
  scalars: Scalars
  // like Gatsby, results contain the fields of spread fragments
  disableMasking: true
}>

/**
 * gql.tada's document of `Source`, with the fragment documents `Fragments`. (`Fragments` must satisfy
 * the constraint of gql.tada's document overload, `readonly FragmentShape[]`, which is not exported:
 * otherwise the instantiation expression resolves to its cache overload instead.)
 */
type Document<Source extends string, Fragments extends readonly any[]> = ReturnType<
  // (the type arguments don't satisfy the constraint of the cache overload, which is skipped)
  // @ts-ignore
  typeof tada<Source, Fragments>
>

/** The document of a fragment of the site, with the fragments it spreads */
type FragmentDocument<Name> = Name extends keyof FragmentSources
  ? FragmentSources[Name] extends readonly [infer Source extends string, ...infer Spreads]
    ? Document<Source, FragmentDocument<Spreads[number]>[]>
    : never
  : never

/**
 * The names of the fragments spread in nodes of a document parsed by gql.tada. (Its `kind`s are
 * graphql-js' `Kind` enum members when graphql is installed, string literals otherwise.)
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

/**
 * The typed document of a `graphql()` call: the fragments of the site are available by name (like
 * in Gatsby), fragment documents passed as the second argument too (like in gql.tada). Only the
 * site's fragments that the document spreads are passed to gql.tada (with the ones they spread),
 * so that the cost of a document does not grow with the number of fragments of the site.
 */
export type GraphQLDocument<
  Source extends string,
  Fragments extends readonly any[] = [],
> = HasGraphQLTypes extends true
  ? Document<
      Source,
      [...FragmentDocument<Spreads<parseDocument<Source>["definitions"]>>[], ...Fragments]
    >
  : TadaDocumentNode<any, any>

/**
 * The result type of a query string, for the `graphql` function of Node APIs (`createPages`):
 * `any` until the declaration file is generated, `unknown` for a string that is not a literal.
 */
export type GraphQLResultOf<Query> =
  IsAny<Query> extends true
    ? any
    : HasGraphQLTypes extends false
      ? any
      : string extends Query
        ? unknown
        : Query extends string
          ? ResultOf<GraphQLDocument<Query>>
          : unknown

/**
 * The result type of a typed document (`typeof query`), any other type as it is (also types with an
 * index signature, e.g. `Record<string, unknown>`, which has every key).
 */
export type GraphQLData<T> =
  IsAny<T> extends true
    ? T
    : string extends keyof T
      ? T
      : "__apiType" extends keyof T
        ? T extends DocumentDecoration<infer Result, any>
          ? Result
          : T
        : T

// only the declarations marked `export` are exported (not `tada`, `Document`, …)
// oxlint-disable-next-line unicorn/require-module-specifiers
export {}
