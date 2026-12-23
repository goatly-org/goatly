import { createRequire } from "node:module"
import path from "node:path"
import tailwindcss from "@tailwindcss/vite"
import { redact } from "@goatly/redact"
import type { GatsbyConfig } from "goatly"

// the goatly release this site is built with: the header shows it
const { version } = createRequire(import.meta.url)("goatly/package.json") as { version: string }

const repo = path.join(import.meta.dirname, "..")
const packages = path.join(repo, "packages")

/** of packages/, only the READMEs of the @goatly packages are pages */
const isNoReadme = (file: string) => {
  const relative = path.relative(packages, file).replaceAll("\\", "/")
  return relative !== "" && !/^goatly-[\w-]+(\/README\.md)?$/.test(relative)
}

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
  // the sidebar of the docs links to every page: load one when the pointer is on its link
  prefetch: "intent",
  // render with TanStack Redact instead of react-dom
  renderer: redact(),
  vite: { plugins: [tailwindcss()] },
  plugins: [
    {
      resolve: "@goatly/source-filesystem",
      options: { name: "docs", path: path.join(repo, "docs") },
    },
    {
      resolve: "@goatly/source-filesystem",
      options: { name: "packages", path: packages, ignore: [isNoReadme] },
    },
    {
      resolve: "gatsby-transformer-remark",
      options: {
        plugins: [
          "gatsby-remark-goatly-docs",
          { resolve: "gatsby-remark-copy-linked-files", options: { ignoreFileExtensions: [] } },
          {
            resolve: "gatsby-remark-autolink-headers",
            options: { icon: "#", isIconAfterHeader: true },
          },
          { resolve: "gatsby-remark-prismjs", options: { noInlineHighlight: true } },
        ],
      },
    },
    // links in the Markdown pages load the next page without a reload
    "gatsby-plugin-catch-links",
  ],
}

export default config
