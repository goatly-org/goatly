import { isValidElement, type ReactElement } from "react"
import type { HtmlProps } from "../default-html"

/**
 * The default html.js (`default-html.tsx`) as a string template: what react-dom 19's
 * `renderToStaticMarkup` writes for it, byte for byte, without rendering it. Builds use it for
 * every page of a site without `src/html.js` (see `renderDocument` in react-server.ts).
 *
 * Only host elements whose markup is plain are serialized here: `<meta>`/`<link>` in the head, and
 * `<script>`, `<style>` and `<noscript>` with attributes from the list below. Anything else makes
 * `renderDefaultDocument` return `null` and the caller renders the document with React: component
 * elements, fragments, text, `<title>`, charset and viewport metas, metas and links in the body
 * (react-dom 19 hoists them), resources react-dom hoists and deduplicates (async scripts,
 * stylesheets and styles with a `precedence`), style objects, children, event handlers and other
 * attributes.
 *
 * Where react-dom 19 puts the children of a document's `<head>`: the charset and viewport metas
 * first, then the resources (none here), then the hoistable elements – metas and links other than
 * plain stylesheets – in tree order, then the other children where they are.
 */

const ESCAPE_TEST = /["'&<>]/
const ESCAPE_ALL = /["'&<>]/g
const ENTITIES: Record<string, string> = {
  '"': "&quot;",
  "&": "&amp;",
  "'": "&#x27;",
  "<": "&lt;",
  ">": "&gt;",
}
/** react-dom's `escapeTextForBrowser` */
const escape = (text: string) =>
  ESCAPE_TEST.test(text) ? text.replace(ESCAPE_ALL, (c) => ENTITIES[c]!) : text

/** react-dom's `isJavaScriptProtocol`: React replaces such URLs (left to React) */
const JAVASCRIPT_URL =
  // oxlint-disable-next-line no-control-regex
  /^[\u0000-\u001F ]*j[\r\n\t]*a[\r\n\t]*v[\r\n\t]*a[\r\n\t]*s[\r\n\t]*c[\r\n\t]*r[\r\n\t]*i[\r\n\t]*p[\r\n\t]*t[\r\n\t]*:/i

/** attributes react-dom writes under their prop name (string and number values) */
const PLAIN = new Set([
  "name",
  "content",
  "rel",
  "as",
  "type",
  "id",
  "media",
  "sizes",
  "title",
  "nonce",
  "integrity",
  "lang",
  "property",
  "dir",
])
const ALIASES: Record<string, string> = {
  className: "class",
  crossOrigin: "crossorigin",
  httpEquiv: "http-equiv",
}
const BOOLEANS = new Set(["async", "defer", "noModule"])
const DATA_ATTRIBUTE = /^data-[A-Za-z0-9_.:-]+$/
const hasOwn = Object.prototype.hasOwnProperty

/** ` name="value"` as react-dom 19's `pushAttribute` writes it (`""`: none), or null: unsupported */
function attribute(name: string, value: unknown): string | null {
  if (name === "href" || name === "src") {
    if (typeof value !== "string" || value === "" || JAVASCRIPT_URL.test(value)) return null
    return ` ${name}="${escape(value)}"`
  }
  if (BOOLEANS.has(name)) {
    if (typeof value !== "boolean") return null
    return value ? ` ${name}=""` : ""
  }
  const attr = ALIASES[name] ?? (PLAIN.has(name) || DATA_ATTRIBUTE.test(name) ? name : undefined)
  if (attr === undefined) return null
  if (typeof value === "string") return ` ${attr}="${escape(value)}"`
  if (typeof value === "number") return ` ${attr}="${value}"`
  return null
}

/**
 * The attributes of an element, or null: not supported. With `inner`, `dangerouslySetInnerHTML` is
 * allowed and its markup is stored there.
 */
function attributes(props: Record<string, unknown>, inner?: { html: string }): string | null {
  let out = ""
  for (const key in props) {
    if (!hasOwn.call(props, key)) continue
    const value = props[key]
    if (value == null) continue
    if (key === "children") return null
    if (key === "dangerouslySetInnerHTML") {
      if (!inner || typeof value !== "object" || !("__html" in value)) return null
      const html = (value as { __html: unknown }).__html
      inner.html = html == null ? "" : `${html as string}`
      continue
    }
    const a = attribute(key, value)
    if (a === null) return null
    out += a
  }
  return out
}

interface Parts {
  /** what react-dom 19 moves up (hoistable elements in the head) */
  hoisted: string
  /** what stays where it is */
  inPlace: string
}

/** adds the element's markup to `parts`; false: not supported */
function element(el: ReactElement, inHead: boolean, parts: Parts): boolean {
  const type = el.type
  if (typeof type !== "string") return false
  const props = el.props as Record<string, unknown>
  switch (type) {
    case "meta": {
      // (react-dom hoists metas in the body too, and moves charset and viewport metas first)
      if (!inHead || typeof props.charSet === "string" || props.name === "viewport") return false
      const attrs = attributes(props)
      if (attrs === null) return false
      parts.hoisted += `<meta${attrs}/>`
      return true
    }
    case "link": {
      if (!inHead || typeof props.rel !== "string" || typeof props.href !== "string") return false
      const attrs = attributes(props)
      if (attrs === null) return false
      // plain stylesheets stay where they are, other links are hoisted
      if (props.rel === "stylesheet") parts.inPlace += `<link${attrs}/>`
      else parts.hoisted += `<link${attrs}/>`
      return true
    }
    case "script": {
      // async scripts with a src are resources (hoisted, deduplicated)
      if (props.async && props.src) return false
      const inner = { html: "" }
      const attrs = attributes(props, inner)
      if (attrs === null) return false
      parts.inPlace += `<script${attrs}>${inner.html}</script>`
      return true
    }
    case "style": {
      const inner = { html: "" }
      const attrs = attributes(props, inner)
      if (attrs === null) return false
      parts.inPlace += `<style${attrs}>${inner.html}</style>`
      return true
    }
    case "noscript": {
      const attrs = attributes(props)
      if (attrs === null) return false
      parts.inPlace += `<noscript${attrs}></noscript>`
      return true
    }
    default:
      return false
  }
}

/** adds a component list's markup to `parts`; false: not supported */
function list(items: unknown, inHead: boolean, parts: Parts): boolean {
  if (items == null) return true
  if (!Array.isArray(items)) return false
  for (const item of items) {
    if (item == null || typeof item === "boolean") continue
    if (!isValidElement(item) || !element(item, inHead, parts)) return false
  }
  return true
}

/** the attributes of `<html>`/`<body>`, or null: not supported */
function documentAttributes(attrs: unknown): string | null {
  if (attrs == null) return ""
  if (typeof attrs !== "object") return null
  let out = ""
  for (const key in attrs) {
    if (!hasOwn.call(attrs, key)) continue
    const value = (attrs as Record<string, unknown>)[key]
    if (value == null) continue
    if (key === "children" || key === "dangerouslySetInnerHTML") return null
    const a = attribute(key, value)
    if (a === null) return null
    out += a
  }
  return out
}

/** The default html.js document as react-dom 19 renders it, or null: render it with React. */
export function renderDefaultDocument(props: HtmlProps): string | null {
  if (typeof props.body !== "string") return null
  const htmlAttributes = documentAttributes(props.htmlAttributes)
  if (htmlAttributes === null) return null
  const bodyAttributes = documentAttributes(props.bodyAttributes)
  if (bodyAttributes === null) return null
  const head: Parts = { hoisted: "", inPlace: "" }
  if (!list(props.headComponents, true, head)) return null
  const pre: Parts = { hoisted: "", inPlace: "" }
  if (!list(props.preBodyComponents, false, pre)) return null
  const post: Parts = { hoisted: "", inPlace: "" }
  if (!list(props.postBodyComponents, false, post)) return null
  return (
    `<html${htmlAttributes}><head><meta charSet="utf-8"/>` +
    `<meta name="viewport" content="width=device-width, initial-scale=1, shrink-to-fit=no"/>` +
    `<meta http-equiv="x-ua-compatible" content="ie=edge"/>${head.hoisted}${head.inPlace}</head>` +
    `<body${bodyAttributes}>${pre.inPlace}<div id="___gatsby">${props.body}</div>${post.inPlace}` +
    `</body></html>`
  )
}
