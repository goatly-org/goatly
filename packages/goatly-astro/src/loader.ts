/**
 * `@goatly/astro/loader`: an Astro content collection filled from the site's GraphQL data layer –
 * the nodes of Gatsby's source and transformer plugins as entries of `astro:content`. Pages that
 * read the collection no longer depend on GraphQL: once the collection gets another loader (Astro's
 * `glob()`, a CMS loader), the source plugin behind it can go.
 */
import type { Loader } from "astro/loaders"
import { requireBridge } from "./bridge"
import { GraphQLQueryError } from "./data"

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

/** the first connection (`{ nodes }` / `{ edges: [{ node }] }`) or list of objects in the data */
export function findEntries(data: Record<string, any> | null | undefined): any[] | undefined {
  for (const value of Object.values(data ?? {})) {
    if (Array.isArray(value)) {
      if (value.every((v) => v && typeof v === "object")) return value
      continue
    }
    if (!value || typeof value !== "object") continue
    if (Array.isArray(value.nodes)) return value.nodes
    if (Array.isArray(value.edges)) return value.edges.map((edge: any) => edge?.node)
  }
  return undefined
}

/**
 * Loads the result of a GraphQL query into a content collection:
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
 * In `astro dev` the collection follows the data: it is loaded again when goatly's data changes.
 */
export function goatlyLoader<TEntry extends Record<string, any> = Record<string, any>>(
  options: GoatlyLoaderOptions<TEntry>,
): Loader {
  const { query, variables } = options
  const idOf = options.id ?? ((entry: TEntry) => entry.id as string)
  const htmlOption = options.html
  const htmlOf =
    typeof htmlOption === "function"
      ? htmlOption
      : htmlOption
        ? (entry: TEntry) => entry[htmlOption] as string | null | undefined
        : undefined
  let unsubscribe: (() => void) | undefined

  return {
    name: "goatly-loader",
    async load({ store, parseData, generateDigest, logger }) {
      const bridge = requireBridge("goatlyLoader() of @goatly/astro/loader")
      await bridge.ready()

      const sync = async () => {
        const result = await bridge.query(query, variables)
        if (result.errors?.length) throw new GraphQLQueryError(query, result.errors)
        const entries = (options.entries ?? findEntries)(result.data ?? {}) as TEntry[] | undefined
        if (!entries)
          throw new Error(
            "goatlyLoader: the query's data has no list of entries (a connection such as " +
              "`allMarkdownRemark { nodes { … } }`). Select one, or pass `entries: (data) => […]`.",
          )
        const seen = new Set<string>()
        for (const entry of entries) {
          if (!entry) continue
          const rawId = idOf(entry)
          if (rawId === undefined || rawId === null || rawId === "")
            throw new Error(
              "goatlyLoader: an entry has no id. Select `id` in the query, or pass `id: (entry) => …`.",
            )
          const id = String(rawId)
          if (seen.has(id)) {
            logger.warn(`Duplicate entry id "${id}": the first entry is kept`)
            continue
          }
          seen.add(id)
          const data = await parseData({ id, data: entry })
          const html = htmlOf?.(entry)
          store.set({
            id,
            data,
            digest: generateDigest(entry),
            ...(typeof html === "string" ? { rendered: { html } } : {}),
          })
        }
        for (const key of store.keys()) if (!seen.has(key)) store.delete(key)
      }

      await sync()
      // dev: the collection follows goatly's data (one subscription per loader, also after Astro
      // loads the collection again, e.g. when the content config changed)
      unsubscribe?.()
      unsubscribe = bridge.onDataUpdate(() =>
        sync().catch((error) => logger.error(String(error?.message ?? error))),
      )
    },
  }
}
