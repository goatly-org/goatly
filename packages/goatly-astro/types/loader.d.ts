import type { Loader } from "astro/loaders"

export interface GoatlyLoaderOptions<TEntry = Record<string, any>> {
  /** the query whose result holds the entries, e.g. `{ allMarkdownRemark { nodes { id … } } }` */
  query: string
  variables?: Record<string, unknown>
  /**
   * The entries in the query's `data`. Default: the first root field that is a connection
   * (`nodes`, or the `node` of its `edges`) or a list of objects.
   */
  entries?: (data: Record<string, any>) => TEntry[]
  /** The id of an entry in the collection (default: its `id` field). */
  id?: (entry: TEntry) => string
  /**
   * The entry's HTML, for `render()` of `astro:content`: the name of a field (e.g. `"html"` of
   * MarkdownRemark nodes) or a function. The field stays in the entry's data.
   */
  html?: (keyof TEntry & string) | ((entry: TEntry) => string | null | undefined)
}

/**
 * An Astro content collection filled from the Gatsby site's GraphQL data layer: the nodes of its
 * source and transformer plugins as entries of `astro:content`.
 *
 * ```ts
 * // src/content.config.ts
 * import { defineCollection } from "astro:content"
 * import { goatlyLoader } from "@goatly/astro/loader"
 *
 * const posts = defineCollection({
 *   loader: goatlyLoader({
 *     query: `{ allMarkdownRemark { nodes { id html frontmatter { title date } fields { slug } } } }`,
 *     id: (post) => post.fields.slug,
 *     html: "html",
 *   }),
 * })
 * export const collections = { posts }
 * ```
 *
 * In `astro dev` the collection is loaded again when the site's data changes.
 */
export declare function goatlyLoader<TEntry extends Record<string, any> = Record<string, any>>(
  options: GoatlyLoaderOptions<TEntry>,
): Loader

/** the first connection (`{ nodes }` / `{ edges: [{ node }] }`) or list of objects in the data */
export declare function findEntries(data: Record<string, any> | null | undefined): any[] | undefined
