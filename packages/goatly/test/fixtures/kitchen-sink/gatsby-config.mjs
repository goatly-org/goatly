import { sqliteDataStore } from "@goatly/datastore-sqlite"

export default {
  siteMetadata: { title: "Kitchen sink" },
  pathPrefix: "/prefix",
  trailingSlash: "never",
  generatorMeta: false,
  // e2e tests build the site with both datastores
  datastore: process.env.KS_DATASTORE === "sqlite" ? sqliteDataStore({ cacheSize: 2 }) : undefined,
  plugins: [{ resolve: "local-products", options: { count: 3 } }],
}
