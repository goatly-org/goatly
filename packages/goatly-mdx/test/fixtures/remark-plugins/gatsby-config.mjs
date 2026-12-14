// The gatsby-remark plugins that gatsby-plugin-mdx sites use most (Gatsby survey), in
// `gatsbyRemarkPlugins`: test/remark-plugins.e2e.test.ts builds it.
export default {
  plugins: [
    { resolve: "gatsby-source-filesystem", options: { name: "posts", path: "content/posts" } },
    "gatsby-plugin-sharp",
    {
      resolve: "gatsby-plugin-mdx",
      options: {
        gatsbyRemarkPlugins: [
          { resolve: "gatsby-remark-images", options: { maxWidth: 630 } },
          "gatsby-remark-autolink-headers",
          "gatsby-remark-prismjs",
          "gatsby-remark-copy-linked-files",
          "gatsby-remark-smartypants",
        ],
      },
    },
  ],
}
