import { sqliteDataStore } from "little-gatsby-datastore-sqlite"

// third-party origin of the Partytown proxy test (a local server started by the e2e tests)
const thirdParty = "http://127.0.0.1:47123"

export default {
  siteMetadata: { title: "Kitchen sink" },
  pathPrefix: "/prefix",
  trailingSlash: "never",
  partytownProxiedURLs: [`${thirdParty}/third-party.js`],
  // e2e tests build the site with both datastores
  datastore: process.env.KS_DATASTORE === "sqlite" ? sqliteDataStore({ cacheSize: 2 }) : undefined,
  plugins: [{ resolve: "local-products", options: { count: 3 } }],
}
