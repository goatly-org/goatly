import { HEAD_ATTRIBUTE, VALID_HEAD_TAGS } from "./react-compat"

const VOID = new Set(["link", "meta", "base"])
const RAW_TEXT = new Set(["script", "style"])

/**
 * The text of a `<script>`/`<style>` as it ends up in the document: `</script` and `</style`
 * escaped (`<\/script`), so the element is not closed early. Redact's server renderer also writes
 * every `<!--` as `<\!--`, which breaks scripts (`<!--` lines, JSON-LD); little-gatsby turns it back
 * (see `unescapeScriptComments`) unless the text also has a `<script`, where `<!--` would change
 * how the HTML parser reads the rest. The browser head sync compares server elements with this form
 * of the client text.
 */
export function escapeRawText(text: string): string {
  const escaped = text.replace(/<\/(script|style)/gi, "<\\/$1")
  return /<script/i.test(escaped) ? escaped.replace(/<!--/g, "<\\!--") : escaped
}

/**
 * Turns Redact's `<\!--` in the text of `<script>`/`<style>` elements back into `<!--` (see
 * `escapeRawText`), so inline scripts, JSON-LD and the hydration of page scripts work as with React.
 */
export function unescapeScriptComments(html: string): string {
  if (!html.includes("<\\!--")) return html
  return html.replace(
    /(<(script|style)\b[^>]*>)([\s\S]*?)(<\/\2>)/gi,
    (element, open: string, _tag: string, text: string, close: string) =>
      text.includes("<\\!--") && !/<script/i.test(text)
        ? open + text.replaceAll("<\\!--", "<!--") + close
        : element,
  )
}

export interface HeadElementMarkup {
  tag: string
  markup: string
}

/**
 * Turns the `renderToStaticMarkup` output of a `Head` export into the markup that goes
 * into `<head>` – the equivalent of Gatsby 5's `getValidHeadNodesAndAttributesSSR`:
 * - keeps only valid head elements, at any depth (DOM wrappers – e.g. rendered by
 *   `wrapRootElement`, which also wraps the Head – are dropped, their head elements kept)
 * - marks each kept element with `data-gatsby-head="true"` (the browser head sync removes and
 *   diffs exactly these, and compares them with `isEqualNode`, so the value must be "true")
 * - keeps `<script>`/`<style>` text as Redact writes it (not HTML-escaped, so JSON-LD stays valid;
 *   `</script`, `</style` and `<!--` escaped, see `escapeRawText`)
 * - keeps the last element of duplicate ids (Gatsby 5)
 * Input is Redact output: attribute values and text never contain a raw `<` or `>`.
 */
export function headMarkup(html: string): string {
  return parseHeadMarkup(html)
    .map((e) => e.markup)
    .join("")
}

/**
 * `headMarkup` in two parts, for Gatsby 5's order of the document head: `<meta>` elements come
 * first (with the other metas), everything else after the stylesheets and onRenderBody components.
 */
export function headMarkupParts(html: string): { meta: string; rest: string } {
  let meta = ""
  let rest = ""
  for (const e of parseHeadMarkup(html)) {
    if (e.tag === "meta") meta += e.markup
    else rest += e.markup
  }
  return { meta, rest }
}

function parseHeadMarkup(html: string): HeadElementMarkup[] {
  const out: HeadElementMarkup[] = []
  const ids = new Map<string, number>()
  let pos = 0
  while (pos < html.length) {
    const lt = html.indexOf("<", pos)
    if (lt === -1) break
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4)
      pos = end === -1 ? html.length : end + 3
      continue
    }
    const m = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)/.exec(html.slice(lt, lt + 64))
    const openEnd = m ? html.indexOf(">", lt) : -1
    if (!m || openEnd === -1) {
      pos = lt + 1
      continue
    }
    const tag = m[2]!.toLowerCase()
    if (m[1] || !VALID_HEAD_TAGS.has(tag)) {
      // a closing tag, or a wrapper: descend (invalid elements are reported by the browser head sync)
      pos = openEnd + 1
      continue
    }
    const raw = html.slice(lt, openEnd + 1)
    const selfClosing = raw.endsWith("/>")
    // appended last, like Gatsby 5 (`{ ...attributes, "data-gatsby-head": true }`)
    let markup = `${raw.slice(0, selfClosing ? -2 : -1)} ${HEAD_ATTRIBUTE}="true"${selfClosing ? "/>" : ">"}`
    let end = openEnd + 1
    if (!VOID.has(tag) && !selfClosing) {
      const close = `</${tag}>`
      const closeAt = html.indexOf(close, end)
      let inner = closeAt === -1 ? html.slice(end) : html.slice(end, closeAt)
      if (RAW_TEXT.has(tag)) inner = escapeRawText(inner)
      markup += inner + close
      end = closeAt === -1 ? html.length : closeAt + close.length
    }
    const id = /\sid="([^"]*)"/.exec(raw)?.[1]
    const seen = id === undefined ? undefined : ids.get(id)
    if (seen !== undefined) out[seen] = { tag, markup }
    else {
      if (id !== undefined) ids.set(id, out.length)
      out.push({ tag, markup })
    }
    pos = end
  }
  return out
}
