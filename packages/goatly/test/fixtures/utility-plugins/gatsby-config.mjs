// Small plugins that many Gatsby sites use, each with the options sites typically set
// (test/utility-plugins.e2e.test.ts).
import { fileURLToPath } from "node:url"

export default {
  siteMetadata: { siteUrl: "https://www.example.com", title: "Utility plugins fixture" },
  plugins: [
    {
      resolve: "gatsby-plugin-layout",
      options: { component: fileURLToPath(new URL("./src/layouts/main.jsx", import.meta.url)) },
    },
    { resolve: "gatsby-plugin-nprogress", options: { color: "#663399", showSpinner: false } },
    {
      resolve: "gatsby-plugin-google-gtag",
      options: { trackingIds: ["G-TESTID123"], pluginConfig: { head: true } },
    },
    {
      resolve: "gatsby-plugin-google-tagmanager",
      options: { id: "GTM-TEST123", includeInDevelopment: false },
    },
    {
      resolve: "gatsby-plugin-robots-txt",
      options: {
        host: "https://www.example.com",
        sitemap: "https://www.example.com/sitemap-index.xml",
        policy: [{ userAgent: "*", allow: "/", disallow: "/private/" }],
      },
    },
    { resolve: "gatsby-plugin-canonical-urls", options: { siteUrl: "https://www.example.com" } },
    "gatsby-plugin-remove-serviceworker",
    "gatsby-plugin-react-helmet-async",
    { resolve: "gatsby-source-filesystem", options: { name: "data", path: "./src/data" } },
    "gatsby-transformer-yaml",
    "gatsby-transformer-json",
  ],
}
