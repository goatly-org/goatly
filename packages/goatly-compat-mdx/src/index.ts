import { originalIndex } from "./original"

/**
 * gatsby-plugin-mdx's main entry, for gatsby-node code that compiles MDX itself (e.g. a custom
 * resolver that extracts metadata with `compileMDXWithCustomOptions`).
 */
export const compileMDX = originalIndex.compileMDX
export const compileMDXWithCustomOptions = originalIndex.compileMDXWithCustomOptions

export { mdxVitePlugin, type MdxVitePluginOptions } from "./vite-plugin"
