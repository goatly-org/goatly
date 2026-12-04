import type { Plugin } from "vite"

/** The options of the plugin: gatsby-plugin-mdx 5's, unchanged. */
export interface MdxPluginOptions {
  /** the extensions of the files it compiles as MDX, with their dot (default `[".mdx"]`) */
  extensions?: string[]
  /** gatsby-remark-* plugins, like gatsby-transformer-remark's `plugins` */
  gatsbyRemarkPlugins?: Array<string | { resolve: string; options?: Record<string, unknown> }>
  /** options of @mdx-js/mdx 2 (`remarkPlugins`, `rehypePlugins`, `remarkRehypeOptions`, …) */
  mdxOptions?: Record<string, unknown>
}

/** gatsby-plugin-mdx's `compileMDX`: compiles MDX source with the MDX options of the plugin. */
export declare const compileMDX: (
  file: { absolutePath: string; source: string | Buffer },
  mdxOptions: Record<string, unknown>,
  cache: unknown,
  reporter: unknown,
) => Promise<{ processedMDX: string; metadata: Record<string, unknown> } | null>

/**
 * gatsby-plugin-mdx's `compileMDXWithCustomOptions`: compiles MDX source with the plugin's options
 * plus `customOptions` (e.g. a rehype plugin that extracts metadata), for custom resolvers.
 */
export declare const compileMDXWithCustomOptions: (
  file: { absolutePath: string; source: string | Buffer },
  args: {
    pluginOptions: MdxPluginOptions
    customOptions: Partial<MdxPluginOptions>
    getNode: unknown
    getNodesByType: unknown
    pathPrefix: string
    reporter: unknown
    cache: unknown
    store: unknown
  },
) => Promise<{ processedMDX: string; metadata: Record<string, unknown> } | null>

export interface MdxVitePluginOptions {
  /** the extensions of MDX files, with their dot */
  extensions: string[]
  /** the options for @mdx-js/mdx, as gatsby-plugin-mdx's `enhanceMdxOptions` builds them */
  mdxOptions: Record<string, unknown>
  /** the plugin's cache, in which gatsby-plugin-mdx's `onCreateNode` maps MDX files to Mdx nodes */
  cache: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<unknown> }
  reporter: unknown
}

/**
 * The Vite plugin the Gatsby plugin adds in `onCreateViteConfig`: compiles MDX files, and gives
 * `template?__contentFilePath=content.mdx` page components the MDX content as `children`.
 */
export declare function mdxVitePlugin(options: MdxVitePluginOptions): Plugin
