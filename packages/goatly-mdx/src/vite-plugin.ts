import fs from "node:fs"
import type { Plugin, ViteDevServer } from "vite"
import { compileError, type MdxCompiler } from "./compile"
import { fileOfId, splitContentFilePath } from "./content-path"

/** imports of a file's raw contents, URL or worker, which are not compiled as MDX */
const NOT_A_MODULE_QUERY_RE = /[?&](?:raw|url|inline|worker|sharedworker)\b/

/**
 * The module of a `template?__contentFilePath=content` page component: the template with the
 * compiled MDX content as its children. It re-exports the template's named exports (`Head`, the
 * page query, `config`), and the template itself is imported without the query, so it is compiled
 * once and shared by all of its pages.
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
 * The Vite plugin of @goatly/mdx: compiles MDX files (in `load`, so that the other plugins'
 * transforms, goatly's `graphql` tags among them, get JavaScript) and gives
 * `template?__contentFilePath=content.mdx` page components (the Gatsby 5 pattern) the template
 * with the content as its children. Compiles come from the compiler's cache when the file didn't
 * change, so the client and the SSR build share them.
 */
export function mdxVitePlugin(compiler: MdxCompiler): Plugin {
  let watcher: ViteDevServer["watcher"] | undefined
  return {
    name: "goatly-mdx",
    // before Vite's own loading of files
    enforce: "pre",
    configureServer(server) {
      watcher = server.watcher
    },
    async load(id) {
      const split = splitContentFilePath(id)
      if (split) {
        if (!compiler.isMdxFile(split.content) || compiler.isMdxFile(split.template)) return null
        return wrapperModule(split.template, split.content)
      }
      if (id.startsWith("\0") || NOT_A_MODULE_QUERY_RE.test(id)) return null
      const file = fileOfId(id)
      if (!compiler.isMdxFile(file)) return null
      // Vite watches the site's directory, but outside of it only the files that it loads itself
      watcher?.add(file)
      const contents = await fs.promises.readFile(file, "utf8")
      try {
        const { code } = await compiler.compile(file, contents)
        return { code, map: null }
      } catch (e) {
        throw compileError(file, e)
      }
    },
  }
}
