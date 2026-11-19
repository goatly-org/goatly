export default {
  siteMetadata: { title: "npm TS plugin fixture" },
  trailingSlash: "always",
  plugins: [{ resolve: "gatsby-plugin-ts-only", options: { label: "from-options" } }],
}
