const HOISTABLE = new Set(["title", "meta", "link", "script", "style", "base"])
const VOID = new Set(["meta", "link", "base"])

/**
 * React 19 emits hoistable elements (`<title>`, `<meta>`, `<link>`, resources…) at the very start
 * of the output when rendering a non-document root. Split them off so they can be put in `<head>`.
 * Only used with React 19 (React 18 does not hoist; see head-markup.ts).
 */
export function splitPreamble(html: string): { preamble: string; body: string } {
  let pos = 0
  while (pos < html.length && html[pos] === "<") {
    const m = /^<([a-z]+)[\s/>]/.exec(html.slice(pos, pos + 12))
    if (!m || !HOISTABLE.has(m[1]!)) break
    const tag = m[1]!
    // React 19 only hoists async scripts and styles with a precedence – others are body content
    // (e.g. an off-main-thread <Script> at the start of wrapRootElement)
    if (tag === "script" || tag === "style") {
      const openEnd = html.indexOf(">", pos)
      const openTag = openEnd === -1 ? "" : html.slice(pos, openEnd + 1)
      if (tag === "script" && !/\sasync(?=[\s=>/])/.test(openTag)) break
      if (tag === "style" && !/\sdata-precedence=/.test(openTag)) break
    }
    if (VOID.has(tag)) {
      const end = html.indexOf(">", pos)
      if (end === -1) break
      pos = end + 1
    } else {
      const close = `</${tag}>`
      const end = html.indexOf(close, pos)
      if (end === -1) break
      pos = end + close.length
    }
  }
  return { preamble: html.slice(0, pos), body: html.slice(pos) }
}
