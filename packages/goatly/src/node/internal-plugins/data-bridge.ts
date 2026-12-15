import { createContentDigest } from "../utils/content-digest"
import { onAction, store } from "../redux"
import { rootFree } from "../schema/inline-objects"
import type { InternalPluginDefinition } from "../plugins/load-plugins"
import { notFoundMirrorSources, PROD_404_PLUGIN, scopedMirrorTargets } from "../not-found-pages"
import { ON_CREATE_PAGE_FILTER, type OnCreatePageFilter } from "../api-runner"
import { deletePage } from "../actions"

/** the pages prod-404-500 mirrors to `/404.html` and `/500.html` */
const ERROR_PAGE = /^\/?(404|500)\/?$/

/**
 * `internal-data-bridge`: creates Site, SiteBuildMetadata and SitePlugin nodes
 * and defines their types (the SitePage nodes of the pages are created once they are read, see
 * site-page-nodes.ts).
 */
export function createDataBridgePlugin(): InternalPluginDefinition {
  return {
    name: "internal-data-bridge",
    resolve: "internal-data-bridge",
    module: {
      createSchemaCustomization({ actions }: any) {
        actions.createTypes(`
          type SitePage implements Node @dontInfer {
            path: String!
            component: String!
            internalComponentName: String!
            componentChunkName: String!
            matchPath: String
            pageContext: JSON
            pluginCreator: SitePlugin @link(from: "pluginCreatorId")
          }
          type SitePlugin implements Node @infer {
            resolve: String
            name: String
            version: String
            nodeAPIs: [String]
            browserAPIs: [String]
            ssrAPIs: [String]
            pluginFilepath: String
            pluginOptions: JSON
            packageJson: JSON
          }
          type Site implements Node @infer {
            buildTime: Date @dateformat
            siteMetadata: SiteSiteMetadata
          }
          type SiteSiteMetadata {
            title: String
            description: String
            siteUrl: String
          }
          type SiteBuildMetadata implements Node @infer {
            buildTime: Date @dateformat
          }
        `)
      },
      createResolvers({ createResolvers }: any) {
        // Like Gatsby: the Site node does not change on every build (queries using `site` stay
        // cached by incremental query running), `buildTime` comes from SiteBuildMetadata.
        createResolvers({
          Site: {
            buildTime: {
              type: "Date",
              resolve: rootFree((source: any, args: any, context: any, info: any) => {
                const meta = context.nodeModel.getNodeById({
                  id: "SiteBuildMetadata",
                  type: "SiteBuildMetadata",
                })
                return info.originalResolver(
                  { ...source, buildTime: meta?.buildTime },
                  args,
                  context,
                  info,
                )
              }),
            },
          },
        })
      },
      sourceNodes({ actions }: any) {
        const { createNode } = actions
        const { config, program, flattenedPlugins } = store.getState()
        for (const plugin of flattenedPlugins) {
          const data = {
            resolve: plugin.resolve,
            name: plugin.name,
            version: plugin.version,
            nodeAPIs: plugin.nodeAPIs,
            browserAPIs: plugin.browserAPIs,
            ssrAPIs: plugin.ssrAPIs,
            pluginFilepath: plugin.pluginFilepath,
            pluginOptions: serializable(plugin.pluginOptions),
            packageJson: {},
          }
          createNode({
            ...data,
            id: plugin.id,
            parent: null,
            children: [],
            internal: { type: "SitePlugin", contentDigest: createContentDigest(data) },
          })
        }
        const buildTime = new Date().toJSON()
        createNode({
          id: "SiteBuildMetadata",
          parent: null,
          children: [],
          buildTime,
          internal: { type: "SiteBuildMetadata", contentDigest: createContentDigest(buildTime) },
        })
        const site = {
          siteMetadata: { ...config.siteMetadata },
          port: program.port,
          host: program.host,
          pathPrefix: config.pathPrefix,
          polyfill: config.polyfill,
          jsxRuntime: config.jsxRuntime,
          trailingSlash: config.trailingSlash,
          graphqlTypegen: !!config.graphqlTypegen,
        }
        createNode({
          ...site,
          id: "Site",
          parent: null,
          children: [],
          internal: { type: "Site", contentDigest: createContentDigest(site) },
        })
      },
    },
  }
}

function serializable(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (_k, v) => {
      if (typeof v === "function") return undefined
      if (v instanceof RegExp) return v.toString()
      if (v && typeof v === "object" && v.module && v.resolve && v.name) {
        // sub plugin objects: drop loaded modules
        const { module: _m, gatsbyNodeModule: _g, ...rest } = v
        return rest
      }
      return v
    }) ?? "null",
  )
}

/**
 * The context of a section's copy of its 404 page: `path` / `matchPath` in the context (allowed
 * when they equal the page's) follow the copy's, or createPage would reject the copy.
 */
function mirrorContext(page: any, htmlPath: string) {
  const context = page.context
  if (!context || typeof context !== "object" || !("path" in context || "matchPath" in context))
    return context
  // (the page passed createPage: they equal its path and matchPath)
  const { matchPath: _matchPath, ...rest } = context
  return "path" in context ? { ...rest, path: htmlPath } : rest
}

/**
 * Gatsby's `prod-404-500` internal plugin: mirrors /404/ to /404.html and /500/ to /500.html. With
 * `notFoundPages`, also the 404 page of each site section to `<section>/404.html`.
 */
export function createProd404Plugin(): InternalPluginDefinition {
  return {
    name: PROD_404_PLUGIN,
    resolve: PROD_404_PLUGIN,
    module: {
      // false exactly when onCreatePage below returns without doing anything (or, for a 404/500
      // page whose .html page another plugin or the site made, true all the same): the runner
      // then doesn't call it
      [ON_CREATE_PAGE_FILTER]: ((page) => {
        if (ERROR_PAGE.test(page.path)) return true
        const scopes = store.getState().config.notFoundPages ?? []
        return scopes.length > 0 && scopedMirrorTargets(page.path, scopes).length > 0
      }) satisfies OnCreatePageFilter,
      onCreatePage({ page, actions }: any) {
        const { pages, config, flattenedPlugins } = store.getState()
        const own = flattenedPlugins.find((p) => p.name === PROD_404_PLUGIN)?.id
        const m = ERROR_PAGE.exec(page.path)
        // a /404.html of another plugin or the site stays; an own copy follows its page, like
        // Gatsby's when a site's onCreatePage replaces /404/ (deletePage, then createPage)
        const html = m && pages.get(`/${m[1]}.html`)
        if (m && (!html || html.pluginCreatorId === own))
          actions.createPage({ ...page, path: `/${m[1]}.html`, context: page.context })
        const scopes = config.notFoundPages ?? []
        if (!scopes.length) return
        const targets = scopedMirrorTargets(page.path, scopes)
        if (!targets.length) return
        for (const htmlPath of targets) {
          // a page of the site or another plugin (i18n plugins copy /404.html) stays; an own copy
          // follows its page. Not a client-only route: unknown URLs of the section get it anyway
          const existing = store.getState().pages.get(htmlPath)
          if (existing && existing.pluginCreatorId !== own) continue
          actions.createPage({
            ...page,
            path: htmlPath,
            matchPath: undefined,
            context: mirrorContext(page, htmlPath),
          })
        }
      },
    },
  }
}

/**
 * Like Gatsby's prod-404-500: when a page it copied is deleted, its copy goes too (deletePage of
 * /404/ deletes /404.html), in build as in develop's createPages refresh. Only its own copies, and
 * only when no other page they copy is left (`/404` and `/404/`, a section's page and its aliases).
 */
onAction("DELETE_PAGE", (action) => {
  const { flattenedPlugins, config } = store.getState()
  const own = flattenedPlugins.find((p) => p.name === PROD_404_PLUGIN)?.id
  if (!own) return
  const deleted = action.payload.path
  const scopes = config?.notFoundPages ?? []
  const m = ERROR_PAGE.exec(deleted)
  const copies = [
    ...(m ? [`/${m[1]}.html`] : []),
    ...(scopes.length ? scopedMirrorTargets(deleted, scopes) : []),
  ]
  for (const copy of copies) {
    const { pages } = store.getState()
    if (pages.get(copy)?.pluginCreatorId !== own) continue
    if (notFoundMirrorSources(copy, scopes).some((p) => pages.has(p))) continue
    deletePage({ path: copy })
  }
})
