// goatly reads a plugin's API names from its named exports
export {
  onPreInit,
  onPluginInit,
  pluginOptionsSchema,
  onCreateNode,
  shouldOnCreateNode,
  createSchemaCustomization,
  createResolvers,
  onCreateViteConfig,
  onCreateDevServer,
} from "./dist/node/gatsby-node.js"
