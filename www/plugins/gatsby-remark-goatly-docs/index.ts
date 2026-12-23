import fs from "node:fs"
import path from "node:path"
import { renderMermaidSVG } from "beautiful-mermaid"
import { githubUrl, repoFile, REPO, sitePath } from "./paths"

/** the parts of a Markdown syntax tree (mdast) that this plugin reads */
interface MdNode {
  type: string
  value?: string
  url?: string
  lang?: string | null
  depth?: number
  children?: MdNode[]
  /** hProperties: attributes of the HTML element */
  data?: { hProperties: Record<string, string | number> }
}

interface PluginArgs {
  markdownAST: MdNode
  markdownNode: { parent: string }
  getNode: (id: string) => { absolutePath: string }
}

const html = (value: string): MdNode => ({ type: "html", value })
const text = (node: MdNode): string => node.value ?? node.children?.map(text).join("") ?? ""

function* walk(node: MdNode): Generator<MdNode> {
  yield node
  for (const child of node.children ?? []) yield* walk(child)
}

/**
 * Turns the Markdown files of the repository, which are written for GitHub, into pages of the
 * website:
 *
 * - links between the files lead to their pages, and links to other files of the repository to GitHub
 * - Mermaid diagrams are drawn as SVG (GitHub draws them in the browser)
 * - the title and the list of the page's sections are left out: the templates show them
 * - images load when they come into view, and have their size, so that the page doesn't jump
 * - tables scroll sideways on narrow screens, and the statuses in the tables of docs/compatibility.md
 *   get their colours
 * - in docs/features.md, each feature is wrapped in a <section> (styles/docs.css)
 */
export default function docs({ markdownAST, markdownNode, getNode }: PluginArgs) {
  const file = path.relative(REPO, getNode(markdownNode.parent).absolutePath).replaceAll("\\", "/")
  const children = markdownAST.children!

  removeTitleAndContents(children)
  let diagrams = 0
  for (const node of walk(markdownAST)) {
    if (node.children) {
      node.children = node.children.flatMap((child) =>
        child.type === "table"
          ? [html('<div class="table-scroll">'), child, html("</div>")]
          : [child],
      )
    }
    if (node.type === "link") node.url = resolveLink(node.url!, file)
    if (node.type === "image") node.data = { hProperties: imageAttributes(node.url!, file) }
    if (node.type === "tableCell") markStatus(node)
    if (node.type === "code" && node.lang === "mermaid") {
      node.type = "html"
      node.value = `<div class="mermaid">${drawMermaid(node.value!, ++diagrams)}</div>`
    }
  }
  if (file === "docs/features.md") wrapSections(markdownAST)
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

function imageAttributes(url: string, from: string): Record<string, string | number> {
  if (!url.endsWith(".png")) return { loading: "lazy" }
  // a PNG file starts with its header: the width and the height are at byte 16 and 20
  const png = fs.readFileSync(path.join(REPO, path.dirname(from), url))
  return { loading: "lazy", width: png.readUInt32BE(16), height: png.readUInt32BE(20) }
}

const STATUSES = new Map([
  ["Supported", "supported"],
  ["Partly", "partly"],
  ["No effect", "no-effect"],
  ["Not supported", "not-supported"],
  ["Added", "added"],
])

function markStatus(cell: MdNode) {
  const status = STATUSES.get(text(cell))
  if (status)
    cell.children = [html(`<span class="status" data-status="${status}">${text(cell)}</span>`)]
}

/** The diagram as inline SVG. Its colours and font are in styles/docs.css, for light and dark mode. */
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
      // (Markdown would end the HTML block at an empty line)
      .replace(/\n\s*\n/g, "\n")
  )
}

function wrapSections(root: MdNode) {
  const out: MdNode[] = []
  let open = false
  for (const node of root.children!) {
    if (node.type === "heading" && open) {
      out.push(html("</section>"))
      open = false
    }
    if (node.type === "heading" && node.depth === 3) {
      out.push(html('<section class="feature">'))
      open = true
    }
    out.push(node)
  }
  if (open) out.push(html("</section>"))
  root.children = out
}
