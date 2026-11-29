import { redact } from "@goatly/redact"

export default {
  siteMetadata: { title: "Redact fixture", siteUrl: "https://example.com" },
  trailingSlash: "always",
  renderer: redact(),
}
