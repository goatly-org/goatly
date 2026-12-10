import { preact } from "@goatly/preact"

export default {
  siteMetadata: { title: "Preact fixture", siteUrl: "https://example.com" },
  trailingSlash: "always",
  renderer: preact(),
}
