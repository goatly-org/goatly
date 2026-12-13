import path from "node:path"

const template = path.resolve("src/templates/post.jsx")

export const createPages = async ({ graphql, actions }) => {
  const { data } = await graphql(`
    {
      allMdx {
        nodes {
          id
          internal {
            contentFilePath
          }
        }
      }
    }
  `)
  for (const node of data.allMdx.nodes)
    actions.createPage({
      path: "/hello/",
      component: `${template}?__contentFilePath=${node.internal.contentFilePath}`,
      context: { id: node.id },
    })
}
