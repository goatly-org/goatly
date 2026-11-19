import { redact } from "little-gatsby-redact"

export default {
  siteMetadata: { title: "Redact fixture", siteUrl: "https://example.com" },
  trailingSlash: "always",
  renderer: redact(),
}
