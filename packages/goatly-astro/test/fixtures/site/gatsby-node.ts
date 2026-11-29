import path from "node:path"
import type { GatsbyNode } from "gatsby"

export const onCreateNode: GatsbyNode["onCreateNode"] = ({ node, actions, getNode }) => {
  if (node.internal.type !== "MarkdownRemark") return
  const file = getNode(node.parent!) as { name: string }
  actions.createNodeField({ node, name: "slug", value: file.name })
}

export const createPages: GatsbyNode["createPages"] = async ({ graphql, actions }) => {
  const result = await graphql<{
    allMarkdownRemark: { nodes: Array<{ id: string; fields: { slug: string } }> }
  }>(`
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
  if (result.errors) throw result.errors
  for (const post of result.data!.allMarkdownRemark.nodes) {
    actions.createPage({
      path: `/blog/${post.fields.slug}/`,
      component: path.resolve("src/templates/post.tsx"),
      context: { id: post.id },
    })
  }
}
