import path from "node:path"
import type { GatsbyConfig } from "gatsby"

const config: GatsbyConfig = {
  siteMetadata: {
    title: "Bridge fixture",
    description: "A Gatsby site on its way to Astro",
  },
  trailingSlash: "always",
  plugins: [
    {
      resolve: "gatsby-source-filesystem",
      options: { name: "blog", path: path.join(import.meta.dirname, "content", "blog") },
    },
    "gatsby-transformer-remark",
  ],
}

export default config
