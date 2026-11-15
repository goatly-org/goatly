export default {
  siteMetadata: { title: "Kitchen sink" },
  pathPrefix: "/prefix",
  trailingSlash: "never",
  plugins: [{ resolve: "local-products", options: { count: 3 } }],
}
