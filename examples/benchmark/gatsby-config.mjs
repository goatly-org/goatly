import path from "node:path"
import { fileURLToPath } from "node:url"
import { lmdbDataStore } from "little-gatsby-datastore-lmdb"
import { memoryDataStore } from "gatsby/node"
import { sharedMemoryDataStore } from "little-gatsby-datastore-shared-memory"
import { sqliteDataStore } from "little-gatsby-datastore-sqlite"

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// DATASTORE=memory|lmdb|shared-memory|sqlite (default: the logfile store)
const datastores = {
  sqlite: sqliteDataStore,
  lmdb: lmdbDataStore,
  "shared-memory": sharedMemoryDataStore,
  memory: memoryDataStore,
}

const config = {
  datastore: datastores[process.env.DATASTORE]?.(),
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
