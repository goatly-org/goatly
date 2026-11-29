import fs from "node:fs"
import path from "node:path"
import type { Plugin } from "vite"
import { fileOfId, splitContentFilePath } from "./content-path"
import { compileMdx, frontmatter, type MdxHelpers } from "./original"

export interface MdxVitePluginOptions {
  /** the extensions of MDX files, with their dot (gatsby-plugin-mdx's `extensions` option) */
  extensions: string[]
  /** the options for @mdx-js/mdx, as gatsby-plugin-mdx's `enhanceMdxOptions` built them */
  mdxOptions: Record<string, any>
  /** the plugin's cache: gatsby-plugin-mdx's `onCreateNode` maps each MDX file to its Mdx node in it */
  cache: MdxHelpers["cache"]
  reporter: MdxHelpers["reporter"]
}

/** imports of a file's raw contents, URL or worker, which are not compiled as MDX */
const NOT_A_MODULE_QUERY_RE = /[?&](?:raw|url|inline|worker|sharedworker)\b/

/**
 * The module of a `template?__contentFilePath=content` page component: the template with the
 * compiled MDX content as its children (see `mdxVitePlugin`).
 */
function wrapperModule(templateFile: string, contentFile: string) {
  const template = JSON.stringify(templateFile)
  const content = JSON.stringify(contentFile)
  return [
    `import { createElement } from "react"`,
    `import GatsbyMDXTemplate from ${template}`,
    `import GATSBY_COMPILED_MDX from ${content}`,
    `export * from ${template}`,
    `export default function GatsbyMDXWrapper(props) {`,
    `  return createElement(GatsbyMDXTemplate, props, createElement(GATSBY_COMPILED_MDX, props))`,
    `}`,
    ``,
  ].join("\n")
}

/**
 * The Vite side of gatsby-plugin-mdx 5, which in Gatsby are two webpack loaders that goatly doesn't
 * run (it ignores the `module.rules` of `onCreateWebpackConfig`):
 *
 * - `gatsby-mdx-loader` compiles each MDX file to a JavaScript module whose default export is the
 *   MDX content. Here the `load` hook does it with gatsby-plugin-mdx's own `compileMDX`, so the
 *   remark and rehype plugins of `mdxOptions`, the `gatsbyRemarkPlugins`, the path prefix and the
 *   `@mdx-js/react` provider import are the same as in Gatsby. Like the loader, it compiles the
 *   file without its frontmatter (which goes to the Mdx node and the page context instead). It
 *   reads the file itself rather than the Mdx node's `body`: in `goatly develop` the file can be
 *   newer than its node, which gatsby-source-filesystem updates on its own schedule. Compiling in
 *   `load` (not `transform`) means the other plugins' transforms, goatly's included (its
 *   `graphql` tags), get JavaScript, like webpack's JavaScript loader after the MDX loader.
 * - `gatsby-layout-loader` turns a page component path like
 *   `/abs/src/templates/post.tsx?__contentFilePath=/abs/content/post.mdx` into the template with
 *   the compiled MDX content as its `children`. Here the `load` hook gives such ids a small module
 *   instead: it re-exports the template's named exports (`Head`, `query`, `config`, …) and
 *   default-exports a component that renders the template with the MDX content inside, both with
 *   the page's props. The template itself is imported without the query, so it is compiled once
 *   (TypeScript, JSX, its page query) and shared by all pages that use it. Gatsby's loader rewrote
 *   the template's source instead, which needs a parser for its syntax; the result is the same.
 *
 * Pages whose component is an MDX file itself (src/pages/*.mdx) only need the first part.
 */
export function mdxVitePlugin(options: MdxVitePluginOptions): Plugin {
  const extensions = new Set(options.extensions)
  const isMdxFile = (file: string) => extensions.has(path.extname(file))
  // (JSX in the output would need another transform: the MDX compiler writes React calls instead)
  const mdxOptions = { ...options.mdxOptions, jsx: false }
  return {
    name: "goatly-compat-mdx",
    // before Vite's own loading of files
    enforce: "pre",
    async load(id) {
      const split = splitContentFilePath(id)
      if (split) {
        if (!isMdxFile(split.content) || isMdxFile(split.template)) return null
        return wrapperModule(split.template, split.content)
      }
      if (id.startsWith("\0") || NOT_A_MODULE_QUERY_RE.test(id)) return null
      const file = fileOfId(id)
      if (!isMdxFile(file)) return null
      const source = await fs.promises.readFile(file, "utf8")
      const result = await compileMdx.compileMDX(
        { absolutePath: file, source: frontmatter.stripFrontmatter(source) },
        mdxOptions,
        options.cache,
        options.reporter,
      )
      // compileMDX reported the error (panicOnBuild: `goatly build` exits); for `goatly develop`,
      // whose error overlay shows the error of the module
      if (!result) throw new Error(`gatsby-plugin-mdx could not compile ${file}`)
      return { code: result.processedMDX, map: null }
    },
  }
}
