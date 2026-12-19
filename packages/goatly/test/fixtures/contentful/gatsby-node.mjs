import path from "node:path"

// a page per post, as the starters do it (createPages, not the File System Route API)
export async function createPages({ graphql, actions, reporter }) {
  const result = await graphql(`
    {
      allContentfulBlogPost(sort: { publishDate: ASC }) {
        nodes {
          slug
        }
      }
    }
  `)
  if (result.errors) reporter.panicOnBuild("allContentfulBlogPost failed", result.errors)
  const posts = result.data.allContentfulBlogPost.nodes
  for (const [i, post] of posts.entries()) {
    actions.createPage({
      path: `/blog/${post.slug}/`,
      component: path.resolve("src/templates/blog-post.jsx"),
      context: { slug: post.slug, next: posts[i + 1]?.slug ?? null },
    })
  }
}
