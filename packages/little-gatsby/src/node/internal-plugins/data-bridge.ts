import { createContentDigest } from "../utils/content-digest"
import { store } from "../redux"
import type { InternalPluginDefinition } from "../plugins/load-plugins"

/**
 * `internal-data-bridge`: creates Site, SiteBuildMetadata and SitePlugin nodes
 * and defines their types (SitePage nodes are created by the createPage action).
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
              resolve(source: any, args: any, context: any, info: any) {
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
              },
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

/** Gatsby's `prod-404-500` internal plugin: mirrors /404/ to /404.html and /500/ to /500.html */
export function createProd404Plugin(): InternalPluginDefinition {
  return {
    name: "prod-404-500",
    resolve: "prod-404-500",
    module: {
      onCreatePage({ page, actions }: any) {
        const m = /^\/?(404|500)\/?$/.exec(page.path)
        if (!m) return
        const htmlPath = `/${m[1]}.html`
        if (store.getState().pages.has(htmlPath)) return
        actions.createPage({ ...page, path: htmlPath, context: page.context })
      },
    },
  }
}
