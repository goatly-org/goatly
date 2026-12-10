import { createRequire } from "node:module"
import path from "node:path"
// (installed under the old name, see package.json)
import { createFilePath } from "gatsby-source-filesystem"

// ORIGINAL_SOURCE_FILESYSTEM (test/build.e2e.test.ts): the directory of gatsby-source-filesystem
// 5.16, whose createFileNodeFromBuffer creates a File node, as source plugins create them
export const sourceNodes = async ({ actions, createNodeId, getCache }) => {
  if (!process.env.ORIGINAL_SOURCE_FILESYSTEM) return
  const { createFileNodeFromBuffer } = createRequire(import.meta.url)(
    process.env.ORIGINAL_SOURCE_FILESYSTEM,
  )
  await createFileNodeFromBuffer({
    buffer: Buffer.from("From a buffer.\n"),
    name: "from-buffer",
    ext: ".txt",
    createNode: actions.createNode,
    createNodeId,
    getCache,
  })
}

export const onCreateNode = ({ node, getNode, actions }) => {
  if (node.internal.type === "MarkdownRemark")
    actions.createNodeField({
      node,
      name: "slug",
      value: createFilePath({ node, getNode, basePath: "content" }),
    })
}

export const createPages = async ({ graphql, actions }) => {
  const { data } = await graphql(`
    {
      allMarkdownRemark {
        nodes {
          id
          fields {
            slug
          }
        }
      }
    }
  `)
  for (const post of data.allMarkdownRemark.nodes)
    actions.createPage({
      path: post.fields.slug,
      component: path.resolve("src/templates/post.js"),
      context: { id: post.id },
    })
}
