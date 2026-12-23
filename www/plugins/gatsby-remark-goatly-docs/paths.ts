import fs from "node:fs"
import path from "node:path"

export const REPO = path.resolve(import.meta.dirname, "../../..")
const GITHUB = "https://github.com/goatly-org/goatly"
const BRANCH = "develop"

/** the page of the website that a Markdown file of the repository is on, by its path in there */
export function sitePath(file: string): string | undefined {
  switch (file) {
    case "docs":
    case "docs/README.md":
      return "/docs/"
    // these two have pages of their own in the header
    case "docs/features.md":
      return "/features/"
    case "docs/compatibility.md":
      return "/compatibility/"
  }
  const doc = /^docs\/([\w-]+)\.md$/.exec(file)
  if (doc) return `/docs/${doc[1]}/`
  const readme = /^packages\/goatly-([\w-]+)(?:\/README\.md)?$/.exec(file)
  return readme ? `/docs/packages/${readme[1]}/` : undefined
}

/** a file or a directory of the repository on GitHub */
export function githubUrl(file: string): string {
  const isDirectory = fs.statSync(path.join(REPO, file)).isDirectory()
  return `${GITHUB}/${isDirectory ? "tree" : "blob"}/${BRANCH}/${file}`
}

/** the path in the repository of a full URL to it: the README on npm links that way */
export function repoFile(url: string): string | undefined {
  const prefix = new RegExp(`^${GITHUB}/(?:blob|tree)/${BRANCH}/`)
  return prefix.test(url) ? url.replace(prefix, "") : undefined
}
