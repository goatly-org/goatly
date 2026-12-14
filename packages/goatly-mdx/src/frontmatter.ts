import { load } from "js-yaml"

/**
 * YAML frontmatter at the start of a file: `---`, optionally followed by `yaml` (gray-matter's
 * language marker, which gatsby-plugin-mdx accepts), up to the next line that is `---` (or
 * gray-matter's other closing fence, `...`). A byte order mark before it is skipped.
 */
const FRONTMATTER_RE =
  /^﻿?---[ \t]*(?:yaml)?[ \t]*\r?\n([\s\S]*?)\r?\n?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/

export interface Frontmatter {
  /** the frontmatter's data (an empty object without frontmatter) */
  data: Record<string, unknown>
  /** the file without its frontmatter, as gatsby-plugin-mdx's `body` */
  body: string
  /**
   * the file with its frontmatter replaced by as many empty lines: what is compiled, so that the
   * lines and columns of compile errors are the file's
   */
  source: string
}

/**
 * Splits a file into its frontmatter and its content, as gatsby-plugin-mdx 5 does with
 * gray-matter: YAML only (with js-yaml's default schema, the one of gray-matter's js-yaml 3
 * `safeLoad`: timestamps become dates), and an empty object for empty or non-object frontmatter.
 * JavaScript and JSON frontmatter (`---js`, `---json`) are not evaluated: they are no frontmatter
 * for this regular expression, as gatsby-plugin-mdx turns them into an empty object… and leaves
 * them in the body, where MDX reads them as a thematic break and text.
 */
export function splitFrontmatter(file: string): Frontmatter {
  const match = FRONTMATTER_RE.exec(file)
  if (!match) {
    const body = file.charCodeAt(0) === 0xfeff ? file.slice(1) : file
    return { data: {}, body, source: body }
  }
  const loaded = match[1]!.trim() ? load(match[1]!) : undefined
  const data =
    loaded && typeof loaded === "object" && !Array.isArray(loaded)
      ? (loaded as Record<string, unknown>)
      : {}
  const body = file.slice(match[0].length)
  const lines = match[0].split("\n").length - 1
  return { data, body, source: "\n".repeat(lines) + body }
}
