// gatsby-remark-images with @goatly/image instead of gatsby-plugin-sharp: its
// require("gatsby-plugin-sharp") loads @goatly/image/sharp (test/replaces.e2e.test.ts)
import path from "node:path"

export default {
  siteMetadata: { title: "Remark with @goatly/image" },
  plugins: [
    "@goatly/image",
    {
      resolve: "gatsby-source-filesystem",
      options: { name: "content", path: path.resolve("content") },
    },
    {
      resolve: "gatsby-transformer-remark",
      options: {
        plugins: [
          {
            resolve: "gatsby-remark-images",
            options: { maxWidth: 60, disableBgImageOnAlpha: true },
          },
        ],
      },
    },
  ],
}
