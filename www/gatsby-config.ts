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
      "Run your existing Gatsby site on Vite, oxc and React 19, and move to another framework when you are ready.",
    // GitHub Pages serves the site at the root of this custom domain (pages.yml)
    siteUrl: "https://goatlyjs.org",
  },
  trailingSlash: "always",
  // render with TanStack Redact instead of react-dom
  renderer: redact(),
  vite: { plugins: [tailwindcss()] },
}

export default config
