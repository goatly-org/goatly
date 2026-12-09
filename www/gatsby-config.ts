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
    siteUrl: "https://goatly-org.github.io",
  },
  // GitHub Pages serves the site at https://goatly-org.github.io/goatly/. The prefix applies only
  // to builds run with --prefix-paths (the Pages workflow, pages.yml), so `goatly develop` and a
  // plain `goatly build` keep serving the site at /.
  pathPrefix: "/goatly",
  trailingSlash: "always",
  // render with TanStack Redact instead of react-dom
  renderer: redact(),
  vite: { plugins: [tailwindcss()] },
}

export default config
