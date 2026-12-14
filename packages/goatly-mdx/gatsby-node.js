// goatly reads a plugin's API names from its named exports
export {
  createSchemaCustomization,
  onCreateNode,
  onCreatePage,
  onCreateViteConfig,
  onPreBootstrap,
  onPreBuild,
  pluginOptionsSchema,
  preprocessSource,
  resolvableExtensions,
  shouldOnCreateNode,
} from "./dist/gatsby-node.js"
