/**
 * gatsby-plugin-image/graphql-utils: for source plugins that resolve gatsbyImageData fields
 * themselves (e.g. images on a CDN)
 */
export interface EnumDefinition {
  name: string
  values: Record<string, { value: unknown }>
}

export declare const ImageFormatType: EnumDefinition
export declare const ImageLayoutType: EnumDefinition
export declare const ImagePlaceholderType: EnumDefinition

export interface GatsbyGraphQLResolverArgumentConfig<TValue = any> {
  description?: string
  type: string | string[]
  defaultValue?: TValue
}

export interface GatsbyGraphQLFieldConfig<TSource, TContext, TArgs> {
  description?: string
  type: string
  args?: Record<string, GatsbyGraphQLResolverArgumentConfig>
  resolve: (source: TSource, args: TArgs, context: TContext, info: any) => unknown
}

/** a gatsbyImageData field with the arguments every image source supports */
export declare function getGatsbyImageResolver<TSource, TContext, TArgs>(
  resolve: GatsbyGraphQLFieldConfig<TSource, TContext, TArgs>["resolve"],
  extraArgs?: Record<string, GatsbyGraphQLResolverArgumentConfig>,
): GatsbyGraphQLFieldConfig<TSource, TContext, TArgs>

/** a gatsbyImageData field with gatsby-transformer-sharp's arguments (placeholder, formats…) */
export declare function getGatsbyImageFieldConfig<TSource, TContext, TArgs>(
  resolve: GatsbyGraphQLFieldConfig<TSource, TContext, TArgs>["resolve"],
  extraArgs?: Record<string, GatsbyGraphQLResolverArgumentConfig>,
): GatsbyGraphQLFieldConfig<TSource, TContext, TArgs>
