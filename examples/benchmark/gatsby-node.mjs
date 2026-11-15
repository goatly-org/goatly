import path from "node:path"

export const onCreateNode = ({ node, actions }) => {
  if (node.internal.type === "MarkdownRemark") {
    const name = path.basename(node.fileAbsolutePath, ".md")
    actions.createNodeField({ node, name: "slug", value: `/posts/${name}/` })
  }
}

export const createPages = async ({ graphql, actions }) => {
  const { data, errors } = await graphql(`
    {
      allMarkdownRemark(sort: { frontmatter: { date: DESC } }) {
        nodes {
          id
          fields {
            slug
          }
        }
      }
      tags: allMarkdownRemark {
        distinct(field: { frontmatter: { tags: SELECT } })
      }
    }
  `)
  if (errors) throw new Error(errors.map((e) => e.message).join("\n"))
  const posts = data.allMarkdownRemark.nodes
  const postTemplate = path.resolve("src/templates/post.js")
  const listTemplate = path.resolve("src/templates/list.js")
  const tagTemplate = path.resolve("src/templates/tag.js")
  posts.forEach((post) =>
    actions.createPage({
      path: post.fields.slug,
      component: postTemplate,
      context: { id: post.id },
    }),
  )
  const perPage = 20
  const numPages = Math.ceil(posts.length / perPage)
  for (let i = 0; i < numPages; i++) {
    actions.createPage({
      path: i === 0 ? "/" : `/page/${i + 1}/`,
      component: listTemplate,
      context: { limit: perPage, skip: i * perPage, numPages, currentPage: i + 1 },
    })
  }
  for (const tag of data.tags.distinct) {
    actions.createPage({ path: `/tags/${tag}/`, component: tagTemplate, context: { tag } })
  }
}
