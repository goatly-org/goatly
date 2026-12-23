import { createRequire } from "node:module"
import path from "node:path"
import tailwindcss from "@tailwindcss/vite"
import { redact } from "@goatly/redact"
import type { GatsbyConfig } from "goatly"
import remarkGfm from "remark-gfm"
import { REPO } from "./src/markdown/paths"
import { remarkContent, remarkRepoFiles } from "./src/markdown/remark"

// the goatly release this site is built with: the header shows it
const { version } = createRequire(import.meta.url)("goatly/package.json") as { version: string }

const src = path.join(import.meta.dirname, "src")
const packages = path.join(REPO, "packages")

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
      options: { name: "docs", path: path.join(REPO, "docs") },
    },
    {
      resolve: "@goatly/source-filesystem",
      options: { name: "packages", path: packages, ignore: [isNoReadme] },
    },
    {
      resolve: "@goatly/source-filesystem",
      options: { name: "pages", path: path.join(src, "pages"), ignore: ["**/*.tsx"] },
    },
    {
      // the MDX files in src/pages, and the Markdown files of docs/ and packages/, which GitHub shows too
      resolve: "@goatly/mdx",
      options: {
        extensions: [".mdx", ".md"],
        mdFormat: "md",
        mdxOptions: { remarkPlugins: [remarkGfm, remarkRepoFiles, remarkContent] },
        // the components they are rendered with
        provider: path.join(src, "markdown", "components.tsx"),
      },
    },
  ],
}

export default config
