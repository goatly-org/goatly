import tailwindcss from "@tailwindcss/vite"
import { redact } from "@goatly/redact"
import type { GatsbyConfig } from "goatly"

const config: GatsbyConfig = {
  siteMetadata: {
    title: "goatly",
    description:
      "Keep your Gatsby site running on Vite, oxc and React 19, and keep your options open for what comes next.",
    siteUrl: "https://github.com/goatly-org/goatly",
  },
  trailingSlash: "always",
  // render with TanStack Redact instead of react-dom
  renderer: redact(),
  vite: { plugins: [tailwindcss()] },
}

export default config
