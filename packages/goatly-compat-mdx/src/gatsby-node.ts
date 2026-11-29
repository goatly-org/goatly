import { originalGatsbyNode, pluginOptions as mdxPluginOptions, type MdxHelpers } from "./original"
import { mdxVitePlugin } from "./vite-plugin"

/**
 * gatsby-plugin-mdx 5's Node APIs, unchanged: the Mdx nodes it creates from MDX File nodes
 * (`onCreateNode`), the `Mdx` type with its `excerpt` and `tableOfContents` resolvers
 * (`createSchemaCustomization`), the page context `frontmatter` of MDX pages (`onCreatePage`),
 * the MDX source for the extraction of page queries (`preprocessSource`), the `.mdx` extension of
 * page files (`resolvableExtensions`) and its options schema (`extensions`, `gatsbyRemarkPlugins`,
 * `mdxOptions`). Only `onCreateWebpackConfig` is left out: the loaders it adds are webpack's, and
 * `onCreateViteConfig` below does their work.
 */
export const {
  resolvableExtensions,
  preprocessSource,
  createSchemaCustomization,
  shouldOnCreateNode,
  onCreateNode,
  onCreatePage,
  onPluginInit,
  pluginOptionsSchema,
} = originalGatsbyNode

/**
 * Adds the Vite plugin that compiles MDX files and the `?__contentFilePath=` templates (see
 * vite-plugin.ts), with the MDX options gatsby-plugin-mdx builds from the plugin options, as its
 * `onCreateWebpackConfig` did for its loaders. They are built once per Vite config (stage): the
 * remark plugins of `gatsbyRemarkPlugins` get the datastore helpers and the plugin's cache.
 */
export async function onCreateViteConfig(
  helpers: MdxHelpers & Record<string, unknown>,
  options: Record<string, any>,
) {
  const { extensions } = mdxPluginOptions.defaultOptions(options)
  const mdxOptions = await mdxPluginOptions.enhanceMdxOptions(options, {
    getNode: helpers.getNode,
    getNodesByType: helpers.getNodesByType,
    pathPrefix: helpers.pathPrefix,
    reporter: helpers.reporter,
    cache: helpers.cache,
    store: helpers.store,
  })
  return {
    plugins: [
      mdxVitePlugin({ extensions, mdxOptions, cache: helpers.cache, reporter: helpers.reporter }),
    ],
  }
}
