// gatsby-source-contentful as the Contentful starters use it (contentful/starter-gatsby-blog,
// ryanwiemer/gatsby-starter-gcn): with gatsby-plugin-image and gatsby-plugin-sharp, against the
// mock space of mock-contentful.mjs, whose address the test passes in CONTENTFUL_HOST.
export default {
  siteMetadata: { title: "Contentful fixture" },
  plugins: [
    "gatsby-plugin-image",
    "gatsby-plugin-sharp",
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
