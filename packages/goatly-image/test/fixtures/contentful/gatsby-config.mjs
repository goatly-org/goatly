// gatsby-source-contentful with @goatly/image instead of gatsby-plugin-image and
// gatsby-plugin-sharp: its require("gatsby-plugin-image/graphql-utils"), require("gatsby-plugin-image"),
// require("gatsby-plugin-sharp") and require("gatsby-plugin-sharp/plugin-options") load
// @goatly/image's modules (test/replaces.e2e.test.ts). No `resize`: gatsby-plugin-utils' RemoteFile
// transform loads sharp, which crashes next to an addon built against the system's libvips (see
// the README's "Differences"; goatly's own Contentful test covers it). Against the mock space of
// packages/goatly/test/fixtures/contentful/mock-contentful.mjs, whose address the test passes in
// CONTENTFUL_HOST.
export default {
  siteMetadata: { title: "Contentful with @goatly/image" },
  plugins: [
    "@goatly/image",
    {
      resolve: "gatsby-source-contentful",
      options: {
        spaceId: "goatlyspace",
        accessToken: "x",
        host: process.env.CONTENTFUL_HOST ?? "127.0.0.1:9384",
        // (fail fast instead of retrying when the mock is not running)
        contentfulClientConfig: { retryOnError: false },
      },
    },
  ],
}
