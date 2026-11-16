import { HEAD_ATTRIBUTE, VALID_HEAD_TAGS } from "./react-compat"

const VOID = new Set(["link", "meta", "base"])
const RAW_TEXT = new Set(["script", "style"])
// exactly what React 18's escapeTextForBrowser produces
const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#x27;": "'",
}
const decode = (text: string) => text.replace(/&(?:amp|lt|gt|quot|#x27);/g, (e) => ENTITIES[e]!)

/**
 * React 18: turns the `renderToStaticMarkup` output of a `Head` export into the markup that goes
 * into `<head>` – the equivalent of Gatsby 5's `getValidHeadNodesAndAttributesSSR`:
 * - keeps only valid head elements, at any depth (DOM wrappers – e.g. rendered by
 *   `wrapRootElement`, which also wraps the Head – are dropped, their head elements kept)
 * - marks each kept element with `data-gatsby-head="true"` (the browser head sync removes and
 *   diffs exactly these, and compares them with `isEqualNode`, so the value must be "true")
 * - un-escapes `<script>`/`<style>` text, which React 18 HTML-escapes (`{&quot;@type&quot;…}`
 *   would be invalid JSON-LD); `</script` / `</style` are escaped as `<\/script` / `<\/style`
 * - keeps the last element of duplicate ids (Gatsby 5)
 * Input is React output: attribute values and text never contain a raw `<` or `>`.
 */
export function headMarkup(html: string): string {
  const out: string[] = []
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
      if (RAW_TEXT.has(tag)) inner = decode(inner).replace(new RegExp(`</(?=${tag})`, "gi"), "<\\/")
      markup += inner + close
      end = closeAt === -1 ? html.length : closeAt + close.length
    }
    const id = /\sid="([^"]*)"/.exec(raw)?.[1]
    const seen = id === undefined ? undefined : ids.get(id)
    if (seen !== undefined) out[seen] = markup
    else {
      if (id !== undefined) ids.set(id, out.length)
      out.push(markup)
    }
    pos = end
  }
  return out.join("")
}
