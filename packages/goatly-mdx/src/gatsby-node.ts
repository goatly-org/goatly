import fs from "node:fs"
import path from "node:path"
import {
  compileError,
  compileForExtraction,
  fileToMdxKey,
  MdxCompiler,
  type CompilerHelpers,
} from "./compile"
import { splitContentFilePath } from "./content-path"
import { splitFrontmatter } from "./frontmatter"
import { excerptText, tableOfContents, type MdxMetadata } from "./metadata"
import { MARKDOWN_EXTENSIONS, markdownFormat, normalizeOptions } from "./options"
import { mdxVitePlugin } from "./vite-plugin"

type Helpers = Omit<CompilerHelpers, "reporter"> & { reporter: any } & Record<string, any>

let compiler: MdxCompiler | undefined

/** the process's compiler, built with the first Node API call's helpers */
function compilerFor(helpers: Helpers, pluginOptions: Record<string, any>): MdxCompiler {
  if (compiler) return compiler
  compiler = new MdxCompiler(normalizeOptions(pluginOptions), {
    getNode: helpers.getNode,
    getNodesByType: helpers.getNodesByType,
    pathPrefix: helpers.pathPrefix ?? "",
    reporter: helpers.reporter,
    cache: helpers.cache,
    store: helpers.store,
  })
  return compiler
}

export const pluginOptionsSchema = ({ Joi }: { Joi: any }) =>
  Joi.object({
    extensions: Joi.array()
      .items(Joi.string())
      .default([".mdx"])
      .description("The extensions of the files that are compiled as MDX"),
    gatsbyRemarkPlugins: Joi.subPlugins().description("gatsby-remark-* plugins"),
    mdxOptions: Joi.object()
      .keys({
        jsx: Joi.boolean().description("Ignored: the output is always JavaScript without JSX"),
        format: Joi.string().valid("mdx", "md", "detect"),
        outputFormat: Joi.string().valid("program", "function-body"),
        mdExtensions: Joi.array().items(Joi.string().regex(/^\./)),
        mdxExtensions: Joi.array().items(Joi.string().regex(/^\./)),
        recmaPlugins: Joi.array(),
        remarkPlugins: Joi.array(),
        rehypePlugins: Joi.array(),
        remarkRehypeOptions: Joi.object().unknown(),
      })
      .unknown(true)
      .default({})
      .description("Options of @mdx-js/mdx 3: https://mdxjs.com/packages/mdx/#processoroptions"),
    provider: Joi.alternatives(Joi.string(), Joi.boolean().valid(false))
      .default("@mdx-js/react")
      .description("The module that MDX content gets its components from, or false"),
    mdFormat: Joi.alternatives(Joi.string().valid("md", "mdx"), Joi.function())
      .default("md")
      .description(
        "How files with a Markdown extension (.md, .markdown) are compiled, or a function of the file's path that returns it",
      ),
    shouldBlockNodeFromTransformation: Joi.function().description(
      "gatsby-plugin-mdx 3's option: a function of a File node that returns true when the file gets no Mdx node",
    ),
  })

export const resolvableExtensions = (_: unknown, pluginOptions: Record<string, any>) =>
  normalizeOptions(pluginOptions).extensions

/**
 * Markdown files compiled by this plugin and by gatsby-transformer-remark each get a node: a
 * `MarkdownRemark` and an `Mdx` node for the same file, which is rarely what the site wants.
 */
export const onPreBootstrap = (
  { store, reporter }: Helpers,
  pluginOptions: Record<string, any>,
) => {
  const markdown = normalizeOptions(pluginOptions).extensions.filter((ext) =>
    MARKDOWN_EXTENSIONS.has(ext.toLowerCase()),
  )
  if (!markdown.length) return
  const plugins: Array<{ name: string }> = store.getState().flattenedPlugins ?? []
  if (!plugins.some((p) => p.name === "gatsby-transformer-remark")) return
  reporter.warn(
    `@goatly/mdx compiles ${markdown.join(" and ")} files (its \`extensions\` option), and gatsby-transformer-remark is in your plugins too: each Markdown file gets both a MarkdownRemark and an Mdx node, and is processed twice. Remove ${markdown.join(" and ")} from \`extensions\`, or move the site to Mdx nodes and remove gatsby-transformer-remark.`,
  )
}

export const shouldOnCreateNode = ({ node }: { node: any }, pluginOptions: Record<string, any>) => {
  if (node.internal.type !== "File") return false
  const options = normalizeOptions(pluginOptions)
  return options.extensions.includes(node.ext) && !options.shouldBlockNodeFromTransformation?.(node)
}

/** an Mdx node of each MDX file, as gatsby-plugin-mdx 5 makes it */
export const onCreateNode = async (
  { node, loadNodeContent, actions, createNodeId, cache }: Helpers,
  pluginOptions: Record<string, any>,
) => {
  if (!shouldOnCreateNode({ node }, pluginOptions)) return
  const contents: string = await loadNodeContent(node)
  const { data, body } = splitFrontmatter(contents)
  const mdxNode = {
    id: createNodeId(`${node.id} >>> Mdx`),
    children: [],
    parent: node.id,
    internal: {
      type: "Mdx",
      contentDigest: node.internal.contentDigest,
      contentFilePath: node.absolutePath,
    },
    body,
    frontmatter: data,
  }
  actions.createNode(mdxNode)
  actions.createParentChildLink({ parent: node, child: mdxNode })
  await cache.set(fileToMdxKey(node.absolutePath), mdxNode.id)
}

/** the frontmatter of MDX pages in their page context, as gatsby-plugin-mdx gives it */
export const onCreatePage = async (
  { page, actions }: Helpers,
  pluginOptions: Record<string, any>,
) => {
  if (page.context?.frontmatter) return
  const { extensions } = normalizeOptions(pluginOptions)
  const file: string = splitContentFilePath(page.component)?.content ?? page.component
  if (!extensions.includes(path.extname(file))) return
  let contents: string
  try {
    contents = await fs.promises.readFile(file, "utf8")
  } catch {
    return
  }
  actions.deletePage(page)
  actions.createPage({
    ...page,
    context: { ...page.context, frontmatter: splitFrontmatter(contents).data },
  })
}

/** the module that goatly's query extraction reads in an MDX page (its `export const query`) */
export const preprocessSource = async (
  { filename, contents }: { filename: string; contents: string },
  pluginOptions: Record<string, any>,
) => {
  const options = normalizeOptions(pluginOptions)
  if (!options.extensions.includes(path.extname(filename))) return undefined
  if (
    MARKDOWN_EXTENSIONS.has(path.extname(filename).toLowerCase()) &&
    markdownFormat(options, filename) === "md"
  )
    return undefined
  try {
    return await compileForExtraction(filename, contents)
  } catch {
    // (the build reports the error when it compiles the file)
    return undefined
  }
}

/**
 * In `goatly build`, with gatsby-remark plugins, the MDX files are compiled before the bundles are
 * built: the bundler's process has no nodes, and gatsby-remark plugins (gatsby-remark-images, …)
 * need the file's node. The bundler gets them from the cache then. Without gatsby-remark plugins,
 * the bundler compiles them itself, while the page queries run.
 */
export const onPreBuild = async (helpers: Helpers, pluginOptions: Record<string, any>) => {
  const mdx = compilerFor(helpers, pluginOptions)
  if (!mdx.options.gatsbyRemarkPlugins.length) return
  const nodes = (helpers.getNodesByType("Mdx") as any[]).filter(
    (n) => n.internal.contentFilePath && mdx.isMdxFile(n.internal.contentFilePath),
  )
  let next = 0
  const errors: Error[] = []
  const work = async () => {
    while (next < nodes.length) {
      const node = nodes[next++]
      const file: string = node.internal.contentFilePath
      try {
        await mdx.compileFile(file, node.id)
      } catch (e) {
        errors.push(compileError(file, e))
      }
    }
  }
  await Promise.all(Array.from({ length: 8 }, work))
  for (const error of errors)
    helpers.reporter.panicOnBuild({
      id: "11321",
      context: { sourceMessage: error.message },
      error,
    })
}

export const onCreateViteConfig = (helpers: Helpers, pluginOptions: Record<string, any>) => ({
  plugins: [mdxVitePlugin(compilerFor(helpers, pluginOptions))],
})

/** the metadata of an Mdx node's compile (from the cache when its file didn't change) */
async function metadataOf(node: any, mdx: MdxCompiler): Promise<MdxMetadata> {
  const file: string | undefined = node.internal.contentFilePath
  if (file) {
    try {
      return (await mdx.compileFile(file, node.id)).meta
    } catch (e: any) {
      if (e?.code !== "ENOENT") throw compileError(file, e)
    }
  }
  return (await mdx.compile(`${node.id}.mdx`, node.body ?? "", node.id)).meta
}

/**
 * The Mdx type: gatsby-plugin-mdx 5's fields (`excerpt`, `tableOfContents`), and `headings`,
 * `timeToRead` and `wordCount` as gatsby-transformer-remark's MarkdownRemark has them. All of them
 * read what the file's one compile kept.
 */
export const createSchemaCustomization = (helpers: Helpers, pluginOptions: Record<string, any>) => {
  const mdx = compilerFor(helpers, pluginOptions)
  const { schema, actions } = helpers
  actions.createTypes([
    `enum MdxHeadingLevels { h1 h2 h3 h4 h5 h6 }`,
    `type MdxHeading { id: String, value: String, depth: Int }`,
    `type MdxWordCount { words: Int }`,
    schema.buildObjectType({
      name: "Mdx",
      interfaces: ["Node"],
      extensions: { infer: true },
      fields: {
        excerpt: {
          type: "String",
          args: { pruneLength: { type: "Int", defaultValue: 140 } },
          async resolve(node: any, { pruneLength }: { pruneLength: number }) {
            return excerptText(await metadataOf(node, mdx), pruneLength ?? 140)
          },
        },
        tableOfContents: {
          type: "JSON",
          args: { maxDepth: { type: "Int", defaultValue: 6 } },
          async resolve(node: any, { maxDepth }: { maxDepth: number }) {
            return tableOfContents(await metadataOf(node, mdx), maxDepth ?? 6)
          },
        },
        headings: {
          type: "[MdxHeading]",
          args: { depth: "MdxHeadingLevels" },
          async resolve(node: any, { depth }: { depth?: string }) {
            const { headings } = await metadataOf(node, mdx)
            const level = depth ? Number(depth.slice(1)) : undefined
            return level ? headings.filter((h) => h.depth === level) : headings
          },
        },
        timeToRead: {
          type: "Int",
          async resolve(node: any) {
            // gatsby-transformer-remark's: 265 words a minute, at least one minute
            return Math.max(1, Math.round((await metadataOf(node, mdx)).words / 265))
          },
        },
        wordCount: {
          type: "MdxWordCount",
          async resolve(node: any) {
            return { words: (await metadataOf(node, mdx)).words }
          },
        },
      },
    }),
  ])
}
