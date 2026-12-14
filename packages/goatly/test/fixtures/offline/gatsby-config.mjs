// gatsby-plugin-offline as sites use it, after gatsby-plugin-manifest (whose manifest it
// precaches). test/offline.e2e.test.ts builds it, with and without --prefix-paths.
export default {
  pathPrefix: "/site",
  plugins: [
    {
      resolve: "gatsby-plugin-manifest",
      options: {
        name: "Offline fixture",
        short_name: "Offline",
        start_url: "/",
        display: "standalone",
        icon: "src/images/icon.png",
      },
    },
    "gatsby-plugin-offline",
  ],
}
