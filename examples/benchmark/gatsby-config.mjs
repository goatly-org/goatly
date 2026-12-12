import path from "node:path"
import { fileURLToPath } from "node:url"
import { sqliteDataStore } from "@goatly/datastore-sqlite"
import { preact } from "@goatly/preact"
import { redact } from "@goatly/redact"

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// DATASTORE=sqlite (default: the logfile store)
const datastores = {
  sqlite: sqliteDataStore,
}

const config = {
  datastore: datastores[process.env.DATASTORE]?.(),
  // RENDERER=redact: render with TanStack Redact instead of react-dom (REDACT_PRESET=nano: the nano
  // preset, with forwardRef for the site's components); RENDERER=preact: with Preact
  renderer:
    process.env.RENDERER === "preact"
      ? preact()
      : process.env.RENDERER === "redact"
        ? redact(
            process.env.REDACT_PRESET === "nano"
              ? { preset: "nano", features: { forwardRef: true } }
              : undefined,
          )
        : undefined,
  siteMetadata: {
    title: "Benchmark",
    description: "Markdown benchmark site",
    siteUrl: "https://example.com",
  },
  plugins: [
    {
      // SOURCE_FILESYSTEM=goatly: @goatly/source-filesystem instead of gatsby-source-filesystem
      resolve:
        process.env.SOURCE_FILESYSTEM === "goatly"
          ? "@goatly/source-filesystem"
          : "gatsby-source-filesystem",
      // FAST_HASH=1 skips gatsby-source-filesystem's md5 hashing of files (Gatsby 5 stalls hashing
      // 20k files with hash-wasm, see README); @goatly/source-filesystem ignores it
      options: {
        name: "posts",
        path: path.join(__dirname, "content"),
        ...(process.env.FAST_HASH === "1" && { fastHash: true }),
      },
    },
    "gatsby-transformer-remark",
  ],
}

export default config
