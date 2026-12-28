/**
 * Paths of files keep their name, whatever the `trailingSlash` option: `/docs/intro.html`, not
 * `/docs/intro.html/`. The same suffixes as Gatsby's `applyTrailingSlashOption` (gatsby-page-utils):
 * any other dot is part of a page's name (`/blog/release-10.0/`).
 * Pure (no globals), so createPage and `<Link>` share it: a link is the path of its page.
 */
const FILE_SUFFIXES = [".html", ".json", ".js", ".map", ".txt", ".xml", ".pdf"]

export const hasFileSuffix = (path: string): boolean =>
  FILE_SUFFIXES.some((suffix) => path.endsWith(suffix))
