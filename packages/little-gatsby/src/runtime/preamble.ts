/** `rel` of the `<link>` elements written for resource hints (`preload()`, `preconnect()`, …) */
const HINT_RELS = new Set(["preload", "modulepreload", "preconnect", "dns-prefetch"])

/**
 * Renderers that hoist (react-dom 19; TanStack Redact with little-gatsby-redact) write what they
 * hoist at the very start of the output when rendering a non-document root: the `<title>`, `<meta>`
 * and `<link>` elements of components, stylesheets and styles with a precedence, async scripts and
 * resource hints (`preload()`, `preinit()`, …). Split them off so they can be put in `<head>`, where
 * the browser runtime expects them.
 *
 * Nothing else is split off. Like react-dom 19, these are rendered in place: metadata and scripts
 * with `itemProp`, `<base>`, a `<link>` without `rel` or `href`, a stylesheet without a precedence,
 * a script without `src` or `async`, a style without a precedence.
 */
export function splitPreamble(html: string): { preamble: string; body: string } {
  let pos = 0
  while (pos < html.length && html[pos] === "<") {
    const m = /^<(link|meta|script|style|title)[\s/>]/.exec(html.slice(pos, pos + 8))
    if (!m) break
    const tag = m[1]!
    const openEnd = html.indexOf(">", pos)
    if (openEnd === -1) break
    const openTag = html.slice(pos, openEnd + 1)
    // (react-dom writes the attribute as `itemProp`)
    if (tag !== "style" && /\sitemprop=/i.test(openTag)) break
    if (tag === "link" || tag === "meta") {
      if (tag === "link") {
        const rel = /\srel="([^"]*)"/.exec(openTag)?.[1]?.toLowerCase() ?? ""
        const hoisted =
          HINT_RELS.has(rel) ||
          (rel === "stylesheet"
            ? /\sdata-precedence=/.test(openTag)
            : rel !== "" && /\shref="[^"]/.test(openTag))
        if (!hoisted) break
      }
      pos = openEnd + 1
      continue
    }
    // async scripts with a src and styles with a precedence are hoisted – others are body content
    // (e.g. an inline <script> at the start of wrapRootElement)
    if (tag === "script" && !(/\sasync(?=[\s=>/])/.test(openTag) && /\ssrc="[^"]/.test(openTag)))
      break
    if (tag === "style" && !/\sdata-precedence=/.test(openTag)) break
    const close = `</${tag}>`
    const end = html.indexOf(close, openEnd)
    if (end === -1) break
    pos = end + close.length
  }
  return { preamble: html.slice(0, pos), body: html.slice(pos) }
}
