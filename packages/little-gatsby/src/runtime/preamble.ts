/** `rel` of the `<link>` elements Redact writes for resource hints (`preload()`, `preconnect()`, …) */
const HINT_RELS = new Set(["preload", "modulepreload", "preconnect", "dns-prefetch"])

/**
 * Redact emits the resources it hoists – stylesheets and styles with a `precedence`, async
 * scripts, resource hints (`preload()`, `preinit()`, …) – at the very start of the output when
 * rendering a non-document root. Split them off so they can be put in `<head>`, where the browser
 * runtime expects them.
 *
 * Nothing else is split off: Redact only hoists `<title>`/`<meta>`/`<link>` elements when it
 * renders the whole document, so with the `<div id="___gatsby">` root they stay where they are, on
 * the server and in the browser. (The `Head` export is rendered separately, see head-markup.ts.)
 */
export function splitPreamble(html: string): { preamble: string; body: string } {
  let pos = 0
  while (pos < html.length && html[pos] === "<") {
    const m = /^<(link|script|style)[\s/>]/.exec(html.slice(pos, pos + 8))
    if (!m) break
    const tag = m[1]!
    const openEnd = html.indexOf(">", pos)
    if (openEnd === -1) break
    const openTag = html.slice(pos, openEnd + 1)
    if (tag === "link") {
      const rel = /\srel="([^"]*)"/.exec(openTag)?.[1]?.toLowerCase() ?? ""
      const hoisted =
        HINT_RELS.has(rel) || (rel === "stylesheet" && /\sdata-precedence=/.test(openTag))
      if (!hoisted) break
      pos = openEnd + 1
      continue
    }
    // async scripts and styles with a precedence are hoisted – others are body content
    // (e.g. an inline <script> at the start of wrapRootElement)
    if (tag === "script" && !/\sasync(?=[\s=>/])/.test(openTag)) break
    if (tag === "style" && !/\sdata-precedence=/.test(openTag)) break
    const close = `</${tag}>`
    const end = html.indexOf(close, openEnd)
    if (end === -1) break
    pos = end + close.length
  }
  return { preamble: html.slice(0, pos), body: html.slice(pos) }
}
