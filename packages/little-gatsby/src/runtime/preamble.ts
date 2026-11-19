/**
 * Renderers that hoist (react-dom 19; TanStack Redact with little-gatsby-redact) write what they
 * hoist at the very start of the output when rendering a non-document root: the `<title>`, `<meta>`
 * and `<link>` elements of components, stylesheets and styles with a precedence, async scripts and
 * resource hints (`preload()`, `preinit()`, …). Split them off so they can be put in `<head>`, where
 * the browser runtime expects them.
 *
 * Nothing else is split off. Like react-dom 19, these are rendered in place: metadata and scripts
 * with `itemProp`, `<base>`, a `<link>` without a `rel` attribute or with an empty `href`, a
 * stylesheet (`rel="stylesheet"`) without a precedence, a script without `src` or `async`, a style
 * without a precedence.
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
    // attribute names, without the values (renderers double-quote them and escape `"` inside)
    const names = openTag.replace(/="[^"]*"/g, "")
    const has = (name: string) => new RegExp(`\\s${name}(?=[\\s=/>])`, "i").test(names)
    // (react-dom writes the attribute as `itemProp`)
    if (tag !== "style" && has("itemprop")) break
    if (tag === "link" || tag === "meta") {
      // like react-dom 19: a <link> with a rel (any value) and an href, a stylesheet (rel exactly
      // "stylesheet") only with a precedence
      if (tag === "link") {
        const rel = /\srel="([^"]*)"/.exec(openTag)?.[1]
        const href = /\shref="([^"]*)"/.exec(openTag)?.[1]
        if (rel === undefined || !href || (rel === "stylesheet" && !has("data-precedence"))) break
      }
      pos = openEnd + 1
      continue
    }
    // async scripts with a src and styles with a precedence are hoisted – others are body content
    // (e.g. an inline <script> at the start of wrapRootElement)
    if (tag === "script" && !(has("async") && /\ssrc="[^"]/.test(openTag))) break
    if (tag === "style" && !has("data-precedence")) break
    const close = `</${tag}>`
    const end = html.indexOf(close, openEnd)
    if (end === -1) break
    pos = end + close.length
  }
  return { preamble: html.slice(0, pos), body: html.slice(pos) }
}
