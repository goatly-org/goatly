import { memoryDataStore } from "gatsby/node"
import { sqliteDataStore } from "little-gatsby-datastore-sqlite"

// DATASTORE=memory|sqlite (default: the logfile store)
const datastores = { memory: memoryDataStore, sqlite: sqliteDataStore }

const config = {
  datastore: datastores[process.env.DATASTORE]?.(),
  siteMetadata: {
    title: "Benchmark",
    description: "API benchmark site",
    siteUrl: "https://example.com",
  },
  // the posts are sourced from the benchmark API in gatsby-node.mjs
  plugins: [],
}

export default config
