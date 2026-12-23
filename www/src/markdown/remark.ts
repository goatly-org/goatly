import fs from "node:fs"
import path from "node:path"
import { renderMermaidSVG } from "beautiful-mermaid"
import GithubSlugger from "github-slugger"
import Prism from "prismjs"
import loadLanguages from "prismjs/components/index.js"
import { githubUrl, REPO, repoFile, sitePath } from "./paths"

loadLanguages(["bash", "docker", "json", "tsx", "yaml"])

/** the parts of a Markdown syntax tree (mdast) that these plugins read and write */
interface MdNode {
  type: string
  value?: string
  url?: string
  lang?: string | null
  depth?: number
  children?: MdNode[]
  /** hProperties: attributes of the HTML element */
  data?: { hProperties: Record<string, string | number> }
  /** a component in MDX, and its props */
  name?: string
  attributes?: Array<{ type: "mdxJsxAttribute"; name: string; value: string }>
}

const text = (node: MdNode): string => node.value ?? node.children?.map(text).join("") ?? ""

function* walk(node: MdNode): Generator<MdNode> {
  yield node
  for (const child of node.children ?? []) yield* walk(child)
}

/** turns the node into a component of components.tsx */
function toComponent(node: MdNode, name: string, props: Record<string, string>) {
  node.type = "mdxJsxFlowElement"
  node.name = name
  node.children = []
  node.attributes = Object.entries(props).map(([name, value]) => ({
    type: "mdxJsxAttribute",
    name,
    value,
  }))
}

/**
 * For all pages: headings get the ids that GitHub gives them, code is highlighted, and Mermaid
 * diagrams are drawn as SVG. All at build time: the browser gets none of the libraries.
 */
export function remarkContent() {
  return (tree: MdNode) => {
    const slugger = new GithubSlugger()
    let diagrams = 0
    for (const node of walk(tree)) {
      if (node.type === "heading") node.data = { hProperties: { id: slugger.slug(text(node)) } }
      if (node.type !== "code") continue
      if (node.lang === "mermaid") {
        toComponent(node, "Diagram", { svg: drawMermaid(node.value!, ++diagrams) })
      } else {
        toComponent(node, "CodeBlock", { html: highlight(node.value!, node.lang ?? "text") })
      }
    }
  }
}

function highlight(code: string, lang: string): string {
  const grammar = Prism.languages[lang]
  return grammar ? Prism.highlight(code, grammar, lang) : (Prism.util.encode(code) as string)
}

/** The diagram as SVG. Its colours and font are in styles/docs.css, for light and dark mode. */
function drawMermaid(source: string, index: number): string {
  // the labels of a chart's axis keep their quotes otherwise
  const chart = source.startsWith("xychart")
  const svg = renderMermaidSVG(chart ? source.replace(/"([^"]*)"/g, "$1") : source)
  return (
    svg
      .replace(/<style>[\s\S]*?<\/style>/g, "")
      // the ids are unique on the page
      .replace(/(id="|url\(#)arrowhead/g, `$1arrow-${index}`)
      // shrinks to the width of the page, but stays readable
      .replace(
        / width="([\d.]+)"([^>]*?) style="[^"]*"/,
        (_, width: string, rest: string) =>
          ` width="${width}"${rest} style="min-width:${Math.round(Number(width) * 0.8)}px" role="img" aria-label="Diagram"`,
      )
  )
}

/**
 * For the Markdown files outside of www/, which are written for GitHub: links between them lead to
 * their pages, and links to other files of the repository to GitHub. The title and the list of the
 * page's sections are left out, as the templates show them.
 */
export function remarkRepoFiles() {
  return (tree: MdNode, { path: absolutePath }: { path: string }) => {
    const file = path.relative(REPO, absolutePath).replaceAll("\\", "/")
    if (file.startsWith("www/")) return
    removeTitleAndContents(tree.children!)
    for (const node of walk(tree)) {
      if (node.type === "link") node.url = resolveLink(node.url!, file)
      if (node.type === "image") {
        const image = path.posix.join(path.posix.dirname(file), node.url!)
        node.url = `/${image}`
        node.data = { hProperties: { loading: "lazy", ...pngSize(path.join(REPO, image)) } }
      }
    }
  }
}

function removeTitleAndContents(children: MdNode[]) {
  const title = children.findIndex((node) => node.type === "heading" && node.depth === 1)
  if (title >= 0) children.splice(title, 1)
  const end = children.findIndex((node) => node.type === "heading")
  for (let i = (end < 0 ? children.length : end) - 1; i >= 0; i--) {
    if (!isContents(children[i]!)) continue
    children.splice(i, 1)
    // the line that introduces the list, e.g. "On this page:"
    const before = children[i - 1]
    if (before?.type === "paragraph" && /^[^.]{0,80}:$/.test(text(before)))
      children.splice(i - 1, 1)
  }
}

/** a list with nothing but links to sections of the page */
function isContents(node: MdNode): boolean {
  if (node.type !== "list") return false
  return node.children!.every((item) =>
    item.children!.every(
      (block) =>
        isContents(block) ||
        (block.type === "paragraph" &&
          block.children!.every((part) =>
            part.type === "link"
              ? part.url!.startsWith("#")
              : /^[\s,:]*(and\s+)?$/.test(text(part)),
          )),
    ),
  )
}

function resolveLink(url: string, from: string): string {
  const [target, hash] = url.split("#", 2) as [string, string?]
  let file = repoFile(target)
  if (!file) {
    if (!target || /^[a-z]+:/i.test(target)) return url
    file = path.posix.join(path.posix.dirname(from), target).replace(/\/$/, "")
  }
  return (sitePath(file) ?? githubUrl(file)) + (hash ? `#${hash}` : "")
}

/** a PNG file starts with its header: the width and the height are at byte 16 and 20 */
function pngSize(file: string) {
  const png = fs.readFileSync(file)
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) }
}
