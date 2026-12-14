import path from "node:path"

const template = path.resolve("src/templates/post.tsx")

// the Gatsby 5 pattern: one page per Mdx node, with the template wrapping the MDX file's content
export const createPages = async ({ graphql, actions, reporter }) => {
  const result = await graphql(`
    {
      allMdx(filter: { frontmatter: { slug: { ne: null } } }) {
        nodes {
          id
          frontmatter {
            slug
          }
          internal {
            contentFilePath
          }
        }
      }
    }
  `)
  if (result.errors) reporter.panicOnBuild("allMdx query failed", result.errors)
  for (const node of result.data.allMdx.nodes) {
    actions.createPage({
      path: `/posts/${node.frontmatter.slug}/`,
      component: `${template}?__contentFilePath=${node.internal.contentFilePath}`,
      context: { id: node.id },
    })
  }
}
