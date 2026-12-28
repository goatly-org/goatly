import { load } from "js-yaml"

/**
 * The opening fence of YAML frontmatter at the start of a file: `---`, optionally followed by
 * `yaml` (gray-matter's language marker, which gatsby-plugin-mdx accepts). A byte order mark before
 * it is skipped.
 */
const OPEN_RE = /^\uFEFF?---(?:[ \t]*yaml)?[ \t]*(?:\r?\n|$)/

/** the closing fence: the first line that is `---` (or YAML's document end marker, `...`) */
const CLOSE_RE = /(?:^|\r?\n)(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/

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
 * `safeLoad`: timestamps become dates; js-yaml 5 rejects multi-line values without indentation, which
 * gray-matter reads), and an empty object for empty or non-object frontmatter.
 * Frontmatter without a closing fence runs to the end of the file, as in gray-matter: the file then
 * has no content.
 * JavaScript and JSON frontmatter (`---js`, `---json`) are not evaluated: they are no frontmatter
 * for this regular expression, as gatsby-plugin-mdx turns them into an empty object… and leaves
 * them in the body, where MDX reads them as a thematic break and text.
 */
export function splitFrontmatter(file: string): Frontmatter {
  const open = OPEN_RE.exec(file)
  if (!open) {
    const body = file.charCodeAt(0) === 0xfeff ? file.slice(1) : file
    return { data: {}, body, source: body }
  }
  const rest = file.slice(open[0].length)
  const close = CLOSE_RE.exec(rest)
  const yaml = close ? rest.slice(0, close.index) : rest
  const end = close ? open[0].length + close.index + close[0].length : file.length
  const loaded = yaml.trim() ? load(yaml) : undefined
  const data =
    loaded && typeof loaded === "object" && !Array.isArray(loaded)
      ? (loaded as Record<string, unknown>)
      : {}
  const body = file.slice(end)
  const lines = file.slice(0, end).split("\n").length - 1
  return { data, body, source: "\n".repeat(lines) + body }
}
