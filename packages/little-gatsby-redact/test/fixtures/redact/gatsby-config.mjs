import { redact } from "little-gatsby-redact"

export default {
  siteMetadata: { title: "Redact fixture", siteUrl: "https://example.com" },
  trailingSlash: "always",
  renderer: redact(),
  // a test fixture: no src/graphql-env.d.ts (GraphQL types for graphql()) from its builds
  gqlTada: false,
}
