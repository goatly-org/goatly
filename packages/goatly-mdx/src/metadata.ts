import type { Element, ElementContent, Root as HastRoot, RootContent as HastContent } from "hast"
import { excerpt } from "hast-util-excerpt"
import { toText } from "hast-util-to-text"
import { truncate } from "hast-util-truncate"
import type { Heading, Root as MdastRoot } from "mdast"
import { toString } from "mdast-util-to-string"
import { toc } from "mdast-util-toc"
import { visit } from "unist-util-visit"
import type { VFile } from "vfile"

/**
 * What a compile keeps for the fields of the Mdx type, so that they don't compile the file again
 * (gatsby-plugin-mdx 5 compiles it once more for each `excerpt` and `tableOfContents`, with all of
 * its plugins). Plain data: it is kept in the plugin cache.
 */
export interface MdxMetadata {
  /**
   * the document for `excerpt`: the part before `<!-- more -->` (`excerpt: true`, used whole) or
   * the start of the document, up to EXCERPT_STORED characters of text (cut at any `pruneLength`
   * when the field is queried); `null` when there is no text
   */
  excerpt: { tree: HastRoot; excerpt: boolean; complete: boolean } | null
  /** the top-level headings, as the table of contents reads them (`tableOfContents`) */
  tocHeadings: Heading[]
  /** every heading, after all plugins (`headings`) */
  headings: Array<{ id: string | null; value: string; depth: number }>
  /** the number of words of the text (`wordCount`, `timeToRead`) */
  words: number
}

/** the characters of text that are kept for excerpts: more than any `pruneLength` used in practice */
const EXCERPT_STORED = 4096

const IGNORED_ELEMENTS = new Set(["h1", "script", "style", "noscript", "template"])

/** the metadata as the compile collects it, in the file's data */
export const metadataOf = (file: VFile): Partial<MdxMetadata> =>
  ((file.data as any).goatlyMdx ??= {})

/** strips what the stored trees don't need: positions, and JSX attributes and expressions */
function slim<T extends { type: string }>(node: T): T {
  const copy: any = { type: node.type }
  for (const key of ["value", "tagName", "depth", "name"] as const)
    if (key in node) copy[key] = (node as any)[key]
  if (node.type === "element") copy.properties = {}
  if ((node as any).data?.hProperties?.id)
    copy.data = { hProperties: { id: (node as any).data.hProperties.id } }
  if ("children" in node && Array.isArray(node.children))
    copy.children = node.children.map((c: any) => slim(c))
  return copy
}

/**
 * The headings for the table of contents: those directly in the document (as `mdast-util-toc`
 * reads them), when the site's own remark plugins have run, and before the gatsby-remark ones, as
 * in gatsby-plugin-mdx.
 */
export function remarkCollectTocHeadings() {
  return (tree: MdastRoot, file: VFile) => {
    metadataOf(file).tocHeadings = tree.children
      .filter((n): n is Heading => n.type === "heading")
      .map((h) => slim(h))
  }
}

/** every heading with its text and id, after all remark plugins (gatsby-remark-autolink-headers') */
export function remarkCollectHeadings() {
  return (tree: MdastRoot, file: VFile) => {
    const headings: MdxMetadata["headings"] = []
    visit(tree, "heading", (node) => {
      const data = node.data as any
      headings.push({
        id: data?.hProperties?.id ?? data?.id ?? null,
        value: toString(node),
        depth: node.depth,
      })
    })
    metadataOf(file).headings = headings
  }
}

const removeIgnored = (node: HastRoot | Element): void => {
  node.children = node.children.filter(
    (c) => !(c.type === "element" && IGNORED_ELEMENTS.has(c.tagName)),
  ) as any
  for (const c of node.children) if (c.type === "element") removeIgnored(c)
}

/**
 * The excerpt's tree and the number of words, from the HTML tree once the site's own rehype
 * plugins have run (where gatsby-plugin-mdx infers its excerpt with rehype-infer-description-meta).
 */
export function rehypeCollectText() {
  return (tree: HastRoot, file: VFile) => {
    const meta = metadataOf(file)
    const root = slim(tree)
    // (all of the text, the title too, as gatsby-transformer-remark counts it)
    meta.words = countWords(toText(root))
    removeIgnored(root)
    const more = excerpt(root, { comment: "more", maxSearchSize: 2048 })
    if (more) meta.excerpt = { tree: more as HastRoot, excerpt: true, complete: true }
    else {
      const cut = truncate(root, { size: EXCERPT_STORED }) as HastRoot
      meta.excerpt = {
        tree: cut,
        excerpt: false,
        complete: toText(cut).length === toText(root).length,
      }
    }
  }
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" })

/** words as Intl.Segmenter finds them: Latin and other spaced scripts, and CJK words */
function countWords(text: string): number {
  let words = 0
  for (const segment of segmenter.segment(text)) if (segment.isWordLike) words++
  return words
}

/**
 * `excerpt(pruneLength)`: the text of the excerpt, as rehype-infer-description-meta makes it in
 * gatsby-plugin-mdx 5. A `pruneLength` of EXCERPT_STORED or more gets the kept text and "…".
 */
export function excerptText(meta: MdxMetadata, pruneLength: number): string | null {
  if (!meta.excerpt) return null
  let fragment: HastRoot | HastContent | ElementContent = meta.excerpt.tree
  if (!meta.excerpt.excerpt) {
    const size = Math.min(pruneLength, EXCERPT_STORED)
    fragment = truncate(meta.excerpt.tree, { ellipsis: "…", size }) as HastRoot
    if (size < pruneLength && !meta.excerpt.complete)
      fragment = { type: "root", children: [fragment as any, { type: "text", value: "…" }] }
  }
  return toText(fragment as HastRoot)
    .replace(/[\t\r\n ]+…[\t \r\n]*$/, "…")
    .replace(/[\t ]*[\r\n][\t ]*/, "\n")
    .replace(/[\r\n]+/, " ")
    .trim()
}

interface TocItem {
  url?: string
  title?: string
  items?: TocItem[]
}

/**
 * `tableOfContents(maxDepth)`: gatsby-plugin-mdx 5's shape (`{ items: [{ url, title, items }] }`)
 * of mdast-util-toc's table of the stored headings.
 */
export function tableOfContents(meta: MdxMetadata, maxDepth: number): TocItem {
  const result = toc(
    { type: "root", children: structuredClone(meta.tocHeadings) },
    {
      maxDepth: maxDepth as Heading["depth"],
    },
  )
  return processToc(result.map, {})
}

function processToc(node: any, current: TocItem): TocItem {
  if (!node) return {}
  switch (node.type) {
    case "paragraph":
      visit(node, (item: any) => {
        if (item.type === "link") current.url = item.url
        if (item.type === "text" || item.type === "inlineCode")
          current.title = (current.title ?? "") + item.value
      })
      return current
    case "list":
      current.items = node.children.map((item: any) => processToc(item, {}))
      return current
    case "listItem":
      if (node.children.length) {
        const heading = processToc(node.children[0], {})
        if (node.children.length > 1) processToc(node.children[1], heading)
        return heading
      }
  }
  return {}
}
