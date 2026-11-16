import { sqliteDataStore } from "little-gatsby-datastore-sqlite"

const config = {
  // DATASTORE=sqlite: the disk-backed datastore for large sites
  datastore: process.env.DATASTORE === "sqlite" ? sqliteDataStore() : undefined,
  siteMetadata: {
    title: "Benchmark",
    description: "API benchmark site",
    siteUrl: "https://example.com",
  },
  // the posts are sourced from the benchmark API in gatsby-node.mjs
  plugins: [],
}

export default config
