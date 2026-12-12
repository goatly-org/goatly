import { preact } from "@goatly/preact"

export default {
  siteMetadata: { title: "Preact fixture", siteUrl: "https://example.com" },
  trailingSlash: "always",
  renderer: preact(),
  // goatly: client-side navigations run in a view transition (the browser tests navigate with it)
  viewTransitions: true,
}
