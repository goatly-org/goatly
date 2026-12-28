import {
  binaryTag,
  CORE_SCHEMA,
  defineMappingTag,
  legacyMapTag,
  load,
  mergeTag,
  omapTag,
  pairsTag,
  timestampTag,
  YAMLException,
} from "js-yaml"

/**
 * `!!set` as js-yaml 3 and 4 load it: an object whose values are null (js-yaml 5's `setTag` makes a
 * `Set`)
 */
const objectSetTag = defineMappingTag("tag:yaml.org,2002:set", {
  ...legacyMapTag,
  addPair: (carrier, key, value) =>
    value === null ? legacyMapTag.addPair(carrier, key, value) : "the values of a set must be null",
})

/**
 * The default schema of js-yaml 3 and 4, which gray-matter's `safeLoad` uses: js-yaml 5's default
 * (YAML 1.2's core schema) has no timestamps (dates stay strings), merge keys (`<<`) or
 * `!!binary`, `!!omap`, `!!pairs` and `!!set`, and rejects complex keys, which the legacy mapping
 * turns into strings.
 */
const SCHEMA = CORE_SCHEMA.withTags(
  timestampTag,
  mergeTag,
  binaryTag,
  omapTag,
  pairsTag,
  objectSetTag,
  legacyMapTag,
)

/**
 * Loads YAML as gray-matter's js-yaml 3 does. js-yaml 5 rejects quoted values and `[…]` or `{…}` that
 * go on in a line without indentation, as YAML's grammar does; js-yaml 3 and 4 read them. The
 * indentation of such a line is not part of the value, so the lines that js-yaml 5 rejects get one.
 */
function loadYaml(yaml: string): unknown {
  let source = yaml
  let indentation: string | undefined
  for (let last = -1; ;) {
    try {
      return load(source, { schema: SCHEMA })
    } catch (error) {
      if (!(error instanceof YAMLException) || error.reason !== "deficient indentation") throw error
      const position = error.mark?.position ?? 0
      const start =
        Math.max(source.lastIndexOf("\n", position - 1), source.lastIndexOf("\r", position - 1)) + 1
      if (start <= last) throw error
      last = start
      // more than any block of the document has (`- - "a` starts blocks within a line)
      indentation ??= " ".repeat(
        1 + Math.max(...yaml.split(/[\r\n]/).map((line) => /^[ \t?:-]*/.exec(line)![0].length)),
      )
      source = source.slice(0, start) + indentation + source.slice(start)
    }
  }
}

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
 * gray-matter: YAML only (with the default schema of gray-matter's js-yaml 3 `safeLoad`:
 * timestamps become dates), and an empty object for empty or non-object frontmatter.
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
  const loaded = yaml.trim() ? loadYaml(yaml) : undefined
  const data =
    loaded && typeof loaded === "object" && !Array.isArray(loaded)
      ? (loaded as Record<string, unknown>)
      : {}
  const body = file.slice(end)
  const lines = file.slice(0, end).split("\n").length - 1
  return { data, body, source: "\n".repeat(lines) + body }
}
