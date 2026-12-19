import type { GatsbyConfig } from "gatsby"

const config: GatsbyConfig = {
  siteMetadata: { title: "goatly view transitions", siteUrl: "https://example.com" },
  // client-side navigations run in a view transition (off by default)
  viewTransitions: true,
}

export default config
