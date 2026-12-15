import type { Plugin } from "vite"

/** the options of the plugin, with their defaults (see the README) */
export interface MdxOptions {
  extensions: string[]
  mdxOptions: Record<string, any>
  gatsbyRemarkPlugins: Array<{ resolve: string; options?: Record<string, unknown> }>
  provider: string | false
  mdFormat: "md" | "mdx" | ((file: string) => "md" | "mdx")
  shouldBlockNodeFromTransformation?: (node: any) => boolean
}

/** the plugin options with their defaults */
export declare function normalizeOptions(raw: Record<string, any> | undefined): MdxOptions

/** what a compile keeps for the fields of the Mdx type */
export interface MdxMetadata {
  excerpt: { tree: unknown; complete: boolean } | null
  tocHeadings: unknown[]
  headings: Array<{ id: string | null; value: string; depth: number }>
  words: number
}

export interface Compiled {
  /** the JavaScript module (without JSX): its default export is the content's component */
  code: string
  meta: MdxMetadata
}

/** the Node API helpers that a compile uses */
export interface CompilerHelpers {
  getNode: (id: string) => any
  getNodesByType: (type: string) => any[]
  pathPrefix: string
  reporter: unknown
  cache: { get(key: string): Promise<any>; set(key: string, value: unknown): Promise<unknown> }
  store: { getState(): any }
}

/**
 * Compiles MDX files with the site's options, once per contents: the results are kept in the
 * plugin cache and in memory.
 */
export declare class MdxCompiler {
  constructor(options: MdxOptions, helpers: CompilerHelpers, development?: boolean)
  readonly options: MdxOptions
  readonly fingerprint: string
  isMdxFile(file: string): boolean
  compile(file: string, contents: string, mdxNodeId?: string): Promise<Compiled>
  compileFile(file: string, mdxNodeId?: string): Promise<Compiled>
}

/** the Vite plugin that compiles MDX files and the `?__contentFilePath=` templates */
export declare function mdxVitePlugin(compiler: MdxCompiler): Plugin
