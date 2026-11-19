import { lmdbDataStore } from "little-gatsby-datastore-lmdb"
import { sqliteDataStore } from "little-gatsby-datastore-sqlite"

// DATASTORE=lmdb|sqlite (default: the logfile store), the same as in ../benchmark
const datastores = { lmdb: lmdbDataStore, sqlite: sqliteDataStore }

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
