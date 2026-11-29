import path from "node:path"
import type { GatsbyConfig } from "gatsby"

const config: GatsbyConfig = {
  siteMetadata: {
    title: "goatly blog",
    description: "An example site built with goatly",
    siteUrl: "https://example.com",
    author: { name: "Ada Lovelace" },
  },
  trailingSlash: "always",
  plugins: [
    {
      resolve: "gatsby-source-filesystem",
      options: { name: "blog", path: path.join(import.meta.dirname, "content", "blog") },
    },
    "gatsby-transformer-remark",
    "gatsby-plugin-sitemap",
  ],
}

export default config
