import path from "node:path"
import { fileURLToPath } from "node:url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const config = {
  siteMetadata: {
    title: "Benchmark",
    description: "Markdown benchmark site",
    siteUrl: "https://example.com",
  },
  plugins: [
    {
      resolve: "gatsby-source-filesystem",
      // FAST_HASH=1 skips md5 hashing of files (Gatsby 5 stalls hashing 20k files with hash-wasm, see README)
      options: {
        name: "posts",
        path: path.join(__dirname, "content"),
        fastHash: process.env.FAST_HASH === "1",
      },
    },
    "gatsby-transformer-remark",
  ],
}

export default config
