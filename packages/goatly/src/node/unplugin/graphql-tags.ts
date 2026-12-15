import { createUnplugin } from "unplugin"
import { transformGraphQLTags } from "../vite/transforms"

export interface GraphQLTagsOptions {
  /** the files whose ids pass: `.js`, `.jsx`, `.ts`, `.tsx` (and their m/c forms) by default */
  id?: RegExp
  /** the prefix of the module that a static query imports: `${prefix}${hash}` */
  virtualPrefix: string
  /** called for a module that exports a page query */
  onPageQuery?: (file: string) => void
}

/**
 * `graphql` tags and calls of a module: a static query becomes an import of its result module, a
 * page query or a fragment its hash (see `transformGraphQLTags`). The bundler that uses it serves
 * the result modules (`virtualPrefix`); goatly's Vite plugin does.
 */
export const graphqlTags = createUnplugin<GraphQLTagsOptions, false>((options) => ({
  name: "goatly:graphql-tags",
  enforce: "pre",
  transform: {
    filter: {
      id: { include: options.id ?? /\.(m|c)?[jt]sx?(\?.*)?$/, exclude: /^\0/ },
      code: "graphql",
    },
    handler(code, id) {
      const r = transformGraphQLTags(code, id, { virtualPrefix: options.virtualPrefix })
      if (!r) return null
      if (r.exportsPageQuery) options.onPageQuery?.(id.split("?")[0]!)
      return { code: r.code, map: r.map }
    },
  },
}))
