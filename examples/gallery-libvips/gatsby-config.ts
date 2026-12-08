import path from "node:path"
import type { GatsbyConfig } from "gatsby"

const config: GatsbyConfig = {
  siteMetadata: { title: "goatly gallery (libvips)", siteUrl: "https://example.com" },
  plugins: [
    {
      resolve: "gatsby-source-filesystem",
      options: { name: "photos", path: path.join(import.meta.dirname, "content", "photos") },
    },
    // instead of gatsby-plugin-image, gatsby-plugin-sharp and gatsby-transformer-sharp
    "@goatly/image",
  ],
}

export default config
