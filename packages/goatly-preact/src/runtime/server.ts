import type { RendererServer } from "goatly/node"
import { escapeRawText } from "goatly/runtime/head-markup"
import type { VNode } from "preact"
import { renderToString, renderToStringAsync } from "preact-render-to-string"

/**
 * goatly's server rendering with preact-render-to-string. `react` is preact/compat here
 * (@goatly/preact's Vite plugin aliases React specifiers in the SSR bundle and develop).
 */

/**
 * A render that has not finished after this many seconds fails the page: a component that suspends
 * on a promise it creates itself (`use(new Promise(…))`, a query client created in the same
 * component) is rendered again and again, and the build would never end.
 */
const RENDER_TIMEOUT_S = renderTimeout(process.env.GOATLY_RENDER_TIMEOUT)

/** seconds (default 30); 0, a negative number, Infinity or a non-number turn the timeout off */
export function renderTimeout(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return 30
  const seconds = Number(value)
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined
}

// what preact-render-to-string's encodeEntities writes
const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"' }
const decode = (text: string) => text.replace(/&(?:amp|lt|gt|quot);/g, (e) => ENTITIES[e]!)
/** the attributes of a start tag as preact-render-to-string writes them (`>` may be in a value) */
const ATTRIBUTES = String.raw`(?:\s[^"'>]*(?:"[^"]*"[^"'>]*)*)?`
const RAW_TEXT_ELEMENT = new RegExp(
  String.raw`(<(script|style)${ATTRIBUTES}>)([\s\S]*?)(<\/\2>)`,
  "g",
)
const TAGS = new RegExp(
  String.raw`<!--[\s\S]*?-->|(<(script|style)${ATTRIBUTES}>)[\s\S]*?<\/\2>|<[a-zA-Z][^\s/>]*${ATTRIBUTES}>`,
  "g",
)

/**
 * The text of each `<script>` and `<style>` as source text, in `escapeRawText`'s form (`</script`
 * escaped). preact-render-to-string HTML-escapes text children of `<script>` and `<style>` like
 * text anywhere else (`{&quot;@type&quot;…}` would be invalid JSON-LD, and `a &amp;&amp; b` a
 * broken script), while it writes `dangerouslySetInnerHTML` as it is. Its escaped text never
 * contains a raw `<` or `"`, so text that does is left alone. (Decoded only after the element's end
 * was found: a decoded `&lt;/script>` would close it early.)
 */
export function sourceRawText(html: string): string {
  if (!html.includes("<script") && !html.includes("<style")) return html
  return html.replace(
    RAW_TEXT_ELEMENT,
    (_, open: string, tag: "script" | "style", inner: string, close: string) =>
      open + escapeRawText(/[<"]/.test(inner) ? inner : decode(inner), tag) + close,
  )
}

/**
 * `>` in attribute values as `&gt;`, as React writes it (preact-render-to-string leaves it as it
 * is): core's parser of the Head markup ends a tag at its first `>`. Comments and the content of
 * scripts and styles are left alone.
 */
export function escapeAttributeGt(html: string): string {
  const quoted = (tag: string) => tag.replace(/"[^"]*"/g, (value) => value.replace(/>/g, "&gt;"))
  return html.replace(TAGS, (token: string, rawTextOpen: string | undefined) => {
    if (token.startsWith("<!--")) return token
    if (rawTextOpen) return quoted(rawTextOpen) + token.slice(rawTextOpen.length)
    return quoted(token)
  })
}

/**
 * Renders the whole tree to markup, waiting for every Suspense boundary (React.lazy, suspending
 * data): `renderToStringAsync` retries the boundaries that suspended once their promise resolves
 * and writes their content in place, between Preact's `<!--$s-->` / `<!--/$s-->` markers, which
 * hydration expects. An error, also one inside a `<Suspense>` boundary, fails the render (like
 * Gatsby: the fallback would be shipped and the page broken without anyone noticing) – a router
 * redirect too, which core handles.
 */
async function renderToStringWithTimeout(element: VNode): Promise<string> {
  const render = Promise.resolve(renderToStringAsync(element))
  if (RENDER_TIMEOUT_S === undefined) return render
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(
            `The page did not finish rendering within ${RENDER_TIMEOUT_S} s (GOATLY_RENDER_TIMEOUT). A component inside <Suspense> that suspends on a promise it creates itself (use() of a promise made during render, a query client created in the same component) is rendered again and again: create the promise or client at module level or in a component above the <Suspense> boundary.`,
          ),
        ),
      Math.min(RENDER_TIMEOUT_S * 1000, 2 ** 31 - 1),
    )
  })
  try {
    return await Promise.race([render, timeout])
  } finally {
    clearTimeout(timer)
  }
}

export const renderBody: RendererServer["renderBody"] = async (element) => ({
  html: sourceRawText(await renderToStringWithTimeout(element as VNode)),
  head: "",
})

/** replaceRenderer: its `renderToString` (react-dom/server) is preact-render-to-string's too */
export const splitBody: RendererServer["splitBody"] = (html) => ({
  html: sourceRawText(html),
  head: "",
})

/**
 * The Head export, as static markup. Its scripts and styles get their source text (the form core
 * expects), and `>` in attribute values is escaped for core's parser of the Head markup.
 */
export const renderHead: RendererServer["renderHead"] = (element) => ({
  html: escapeAttributeGt(sourceRawText(renderToString(element as VNode))),
  head: "",
})

/**
 * html.js. Its scripts and styles (e.g. `onRenderBody` components with text children) get their
 * source text, but not those of the page markup (`body`, which html.js writes with
 * `dangerouslySetInnerHTML`): it comes back byte for byte, and renderBody gave its scripts their
 * source text already.
 */
export const renderDocument: RendererServer["renderDocument"] = (element) => {
  const body: string = (element.props as { body?: string }).body ?? ""
  const html = renderToString(element as VNode)
  const at = body ? html.indexOf(body) : -1
  if (at === -1) return sourceRawText(html)
  return sourceRawText(html.slice(0, at)) + body + sourceRawText(html.slice(at + body.length))
}
