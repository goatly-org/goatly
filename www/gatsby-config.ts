import { createRequire } from "node:module"
import tailwindcss from "@tailwindcss/vite"
import { redact } from "@goatly/redact"
import type { GatsbyConfig } from "goatly"

// the goatly release this site is built with: the header shows it
const { version } = createRequire(import.meta.url)("goatly/package.json") as { version: string }

const config: GatsbyConfig = {
  siteMetadata: {
    title: "goatly",
    version,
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
