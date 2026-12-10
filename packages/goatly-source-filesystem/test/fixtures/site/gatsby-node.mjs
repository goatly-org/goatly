import path from "node:path"
import { createFilePath } from "@goatly/source-filesystem"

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
