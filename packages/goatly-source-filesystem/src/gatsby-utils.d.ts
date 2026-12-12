// goatly's `gatsby/utils` (packages/goatly/src/utils.ts) has no type declarations of its own
declare module "gatsby/utils" {
  /** the MD5 digest of a value, the same as gatsby-core-utils' */
  export function createContentDigest(input: unknown): string
  /** Gatsby's node id of `id` in the namespace of a plugin */
  export function createNodeId(id: string | number, namespace?: string): string
  /** a path with forward slashes (except Windows' extended-length paths) */
  export function slash(path: string): string
}
