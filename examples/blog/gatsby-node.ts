import path from "node:path"
import type { GatsbyNode } from "gatsby"
import { createFilePath } from "gatsby-source-filesystem"

enum Templates {
  BlogPost = "src/templates/blog-post.tsx",
}

export const onCreateNode: GatsbyNode["onCreateNode"] = ({ node, actions, getNode }) => {
  if (node.internal.type === "MarkdownRemark") {
    const slug = createFilePath({ node, getNode, basePath: "content/blog" })
    actions.createNodeField({ node, name: "slug", value: `/blog${slug}` })
  }
}

export const createSchemaCustomization: GatsbyNode["createSchemaCustomization"] = ({ actions }) => {
  actions.createTypes(`
    type MarkdownRemarkFrontmatter {
      title: String!
      date: Date @dateformat
      tags: [String!]
    }
  `)
}

export const createPages: GatsbyNode["createPages"] = async ({ graphql, actions, reporter }) => {
  // the type of result.data follows from the query (with the types little-gatsby generates)
  const result = await graphql(`
    {
      allMarkdownRemark(sort: { frontmatter: { date: ASC } }) {
        nodes {
          id
          fields {
            slug
          }
        }
      }
    }
  `)
  if (result.errors) {
    reporter.panicOnBuild("Error loading blog posts", result.errors)
    return
  }
  const posts = result.data!.allMarkdownRemark.nodes
  posts.forEach((post, index) => {
    actions.createPage({
      path: post.fields!.slug!,
      component: path.resolve(Templates.BlogPost),
      context: {
        id: post.id,
        previousPostId: index === 0 ? null : posts[index - 1]!.id,
        nextPostId: index === posts.length - 1 ? null : posts[index + 1]!.id,
      },
    })
  })
}
