import remarkGfm from "remark-gfm"

export default {
  siteMetadata: { title: "MDX blog fixture" },
  plugins: [
    { resolve: "gatsby-source-filesystem", options: { name: "posts", path: "content/posts" } },
    { resolve: "gatsby-source-filesystem", options: { name: "pages", path: "src/pages" } },
    {
      resolve: "gatsby-plugin-mdx",
      options: {
        extensions: [".mdx", ".md"],
        mdxOptions: { remarkPlugins: [remarkGfm] },
        gatsbyRemarkPlugins: [{ resolve: "gatsby-remark-shout", options: { suffix: "!" } }],
      },
    },
  ],
}
