import type { Root as MdastRoot, Nodes as MdastNodes } from "mdast"
import { toHast } from "mdast-util-to-hast"
import { visit, SKIP } from "unist-util-visit"
import type { VFile } from "vfile"
import type { GatsbyRemarkPlugin } from "./options"

/*
 * The remark plugins that gatsby-plugin-mdx 5 adds to the MDX pipeline (MIT, Copyright (c) 2015
 * Gatsbyjs), for remark 15 and unified 11: unwrapped images, the path prefix of links, the
 * gatsby-remark-* plugins, and their HTML as JSX.
 */

/** the data that the compile keeps in a file's `data` */
export interface FileData {
  /** the id of the file's Mdx node, for gatsby-remark plugins' `markdownNode` */
  mdxNodeId?: string
}

const isWhitespace = (node: MdastNodes) => node.type === "text" && !node.value.trim()
const isImage = (node: MdastNodes): boolean =>
  node.type === "image" ||
  node.type === "imageReference" ||
  // an image in a link, alone
  (node.type === "link" &&
    node.children.length > 0 &&
    node.children.every((c) => isImage(c) || isWhitespace(c)) &&
    node.children.some(isImage)) ||
  (node.type === "linkReference" &&
    node.children.length > 0 &&
    node.children.every((c) => isImage(c) || isWhitespace(c)) &&
    node.children.some(isImage))

/**
 * Paragraphs with nothing but images (or linked images) in them become the images themselves, as
 * remark-unwrap-images does, so that `<p>` doesn't wrap the `<figure>`s and `<div>`s that
 * gatsby-remark-images makes of them. First of the plugins, before any of them changes the images.
 */
export function remarkUnwrapImages() {
  return (tree: MdastRoot) => {
    visit(tree, "paragraph", (node, index, parent) => {
      if (!parent || index === undefined) return
      if (!node.children.some(isImage)) return
      if (!node.children.every((c) => isImage(c) || isWhitespace(c))) return
      parent.children.splice(index, 1, ...(node.children.filter((c) => !isWhitespace(c)) as any))
      return [SKIP, index]
    })
  }
}

/** links and definitions to `/…` get the path prefix, as gatsby-plugin-mdx does */
export function remarkPathPrefix(options: { pathPrefix: string }) {
  return (tree: MdastRoot) => {
    if (!options.pathPrefix) return
    visit(tree, ["link", "definition"], (node: any) => {
      if (typeof node.url === "string" && node.url.startsWith("/") && !node.url.startsWith("//"))
        node.url = (options.pathPrefix + node.url).replace(/\/\//, "/")
    })
  }
}

export interface GatsbyRemarkHelpers {
  getNode: (id: string) => any
  getNodesByType: (type: string) => any[]
  pathPrefix: string
  reporter: unknown
  cache: unknown
}

/**
 * The gatsby-remark-* plugins as remark plugins: each one gets the tree as `markdownAST` and the
 * file's Mdx node as `markdownNode`, like in gatsby-plugin-mdx and gatsby-transformer-remark.
 */
export function gatsbyRemarkPlugins(
  plugins: GatsbyRemarkPlugin[],
  helpers: GatsbyRemarkHelpers,
): Array<() => (tree: MdastRoot, file: VFile) => Promise<void>> {
  return plugins
    .filter((plugin) => typeof plugin.module === "function")
    .map((plugin) => () => async (markdownAST, file) => {
      const id = (file.data as FileData).mdxNodeId
      await plugin.module!(
        {
          markdownAST,
          markdownNode: id ? helpers.getNode(id) : undefined,
          getNode: helpers.getNode,
          getNodesByType: helpers.getNodesByType,
          get files() {
            return helpers.getNodesByType("File")
          },
          pathPrefix: helpers.pathPrefix,
          reporter: helpers.reporter,
          cache: helpers.cache,
        },
        plugin.pluginOptions ?? plugin.options ?? {},
      )
    })
}

/** the parser plugins that gatsby-remark-* plugins add (`setParserPlugins`) */
export function gatsbyRemarkParserPlugins(plugins: GatsbyRemarkPlugin[]): unknown[] {
  const result: unknown[] = []
  for (const plugin of plugins) {
    const setParserPlugins = plugin.module?.setParserPlugins
    if (typeof setParserPlugins === "function")
      result.push(...setParserPlugins(plugin.pluginOptions ?? plugin.options ?? {}))
  }
  return result
}

/**
 * What gatsby-remark plugins leave for HTML: nodes with `data.hChildren` (gatsby-remark-autolink-headers'
 * anchors) are turned into what remark-rehype would make of them, and `html` nodes
 * (gatsby-remark-images, -prismjs, …) into `<span dangerouslySetInnerHTML>`. MDX has no `html`
 * nodes of its own: it parses HTML as JSX.
 */
export function remarkMdxHtml() {
  return (tree: MdastRoot) => {
    visit(tree, (node: any) => {
      if (node.data && "hChildren" in node.data) {
        const converted = toHast(node, { allowDangerousHtml: true })
        if (converted) Object.assign(node, converted)
      }
    })
    visit(tree, (node: any) => {
      if (node.type !== "html" && node.type !== "raw") return
      node.type = "mdxJsxFlowElement"
      node.name = "span"
      node.children = []
      node.attributes = [
        {
          type: "mdxJsxAttribute",
          name: "dangerouslySetInnerHTML",
          value: {
            type: "mdxJsxAttributeValueExpression",
            value: "",
            data: {
              estree: {
                type: "Program",
                sourceType: "module",
                body: [
                  {
                    type: "ExpressionStatement",
                    expression: {
                      type: "ObjectExpression",
                      properties: [
                        {
                          type: "Property",
                          method: false,
                          shorthand: false,
                          computed: false,
                          key: { type: "Identifier", name: "__html" },
                          value: { type: "Literal", value: node.value },
                          kind: "init",
                        },
                      ],
                    },
                  },
                ],
              },
            },
          },
        },
      ]
      delete node.value
    })
  }
}
