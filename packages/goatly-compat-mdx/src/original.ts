import { createRequire } from "node:module"

/**
 * The parts of gatsby-plugin-mdx 5 (the npm package, unchanged) that this plugin reuses. It is a
 * CommonJS package without an `exports` map, so its compiled files are required by path: the Node
 * APIs (`dist/gatsby-node`), the option defaults and the remark/rehype pipeline it builds from the
 * options (`dist/plugin-options`), its MDX compiler (`dist/compile-mdx`) and its frontmatter parser
 * (gray-matter, its dependency). Requiring them from here resolves gatsby-plugin-mdx from this package's own
 * dependencies, whatever the site installed.
 */
const require = createRequire(import.meta.url)

/** the helpers gatsby-plugin-mdx takes from a Node API's arguments to build its MDX options */
export interface MdxHelpers {
  getNode: (id: string) => any
  getNodesByType: (type: string) => any[]
  pathPrefix: string
  reporter: any
  cache: { get(key: string): Promise<any>; set(key: string, value: unknown): Promise<unknown> }
  store: { getState(): any }
}

export interface OriginalGatsbyNode {
  resolvableExtensions: (args: unknown, options: Record<string, any>) => string[]
  preprocessSource: (...args: any[]) => unknown
  createSchemaCustomization: (...args: any[]) => unknown
  shouldOnCreateNode: (...args: any[]) => boolean
  onCreateNode: (...args: any[]) => unknown
  onCreatePage: (...args: any[]) => unknown
  onPluginInit: (...args: any[]) => unknown
  pluginOptionsSchema: (...args: any[]) => unknown
  onCreateWebpackConfig: (...args: any[]) => unknown
}

export const originalGatsbyNode: OriginalGatsbyNode = require("gatsby-plugin-mdx/dist/gatsby-node")

export const pluginOptions: {
  defaultOptions(options: Record<string, any>): { extensions: string[]; [key: string]: any }
  enhanceMdxOptions(options: Record<string, any>, helpers: MdxHelpers): Promise<Record<string, any>>
} = require("gatsby-plugin-mdx/dist/plugin-options")

export const compileMdx: {
  compileMDX(
    file: { absolutePath: string; source: string | Buffer },
    mdxOptions: Record<string, any>,
    cache: MdxHelpers["cache"],
    reporter: any,
  ): Promise<{ processedMDX: string; metadata: Record<string, unknown> } | null>
} = require("gatsby-plugin-mdx/dist/compile-mdx")

/** gray-matter, resolved from gatsby-plugin-mdx (its dependency) */
const matter: (
  source: string,
  options: Record<string, unknown>,
) => { content: string; data: Record<string, unknown> } = createRequire(
  require.resolve("gatsby-plugin-mdx/package.json"),
)("gray-matter")

export const frontmatter = {
  /**
   * The MDX source without its frontmatter, parsed as gatsby-plugin-mdx's `parseFrontmatter`
   * parses it (YAML only: JavaScript and JSON frontmatter are not evaluated). That function keeps
   * every result in a map by a key, which in `goatly develop` (new contents with each edit) would
   * only grow.
   */
  stripFrontmatter(source: string): string {
    return matter(source, {
      language: "yaml",
      engines: { js: () => ({}), javascript: () => ({}), json: () => ({}) },
    }).content
  },
}

/** gatsby-plugin-mdx's main entry: `compileMDX` and `compileMDXWithCustomOptions` */
export const originalIndex: Record<string, unknown> = require("gatsby-plugin-mdx")
