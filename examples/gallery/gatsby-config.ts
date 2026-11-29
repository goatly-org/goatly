import path from "node:path"
import type { GatsbyConfig } from "gatsby"

const config: GatsbyConfig = {
  siteMetadata: { title: "little-gatsby gallery", siteUrl: "https://example.com" },
  plugins: [
    {
      resolve: "gatsby-source-filesystem",
      options: { name: "photos", path: path.join(import.meta.dirname, "content", "photos") },
    },
    "gatsby-plugin-image",
    "gatsby-plugin-sharp",
    "gatsby-transformer-sharp",
  ],
}

export default config
