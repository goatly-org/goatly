// third-party origin of the Partytown proxy test (a local server started by the e2e tests)
const thirdParty = "http://127.0.0.1:47123"

export default {
  siteMetadata: { title: "Kitchen sink" },
  pathPrefix: "/prefix",
  trailingSlash: "never",
  partytownProxiedURLs: [`${thirdParty}/third-party.js`],
  plugins: [{ resolve: "local-products", options: { count: 3 } }],
}
