import { cloneElement, createElement, isValidElement, type ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import * as ReactDOMStatic from "react-dom/static"
import { components } from "virtual:little-gatsby/async-requires"
import ssrPlugins from "virtual:little-gatsby/ssr-plugins"
import Html from "virtual:little-gatsby/html"
import { createApiRunner } from "./api-runner"
import { Root } from "./app"
import type { LoadedSlice, PageData, PageResources, SliceData } from "./loader"
import { isRedirect } from "./router"
import type { HtmlAttributeCollector } from "./head-tags"
import type { ScriptProps } from "./script"

export interface RenderPageInput {
  pagePath: string
  /** URL used as location while rendering (defaults to the page path) */
  url?: string
  pageData: PageData
  /** slice name -> slice data (from slice-data/<name>.json) */
  slices?: Record<string, SliceData>
  /** module entry script URLs */
  scripts: string[]
  modulePreloads?: string[]
  stylesheets?: string[]
  inlineStyles?: Array<{ href: string; content: string }>
  /** raw HTML appended to <head> (dev: inline css of the page) */
  headHtml?: string
  pageDataUrl?: string
  inlinePageData?: boolean
  buildHash?: string
  generator?: string
  /**
   * Returns the inline Partytown snippet for the given `forward` entries (provided by the node
   * side, used when the page renders off-main-thread scripts)
   */
  partytownSnippet?: (forward: string[]) => string
}

export interface RenderPageOutput {
  html: string
  staticQueryHashes: string[]
  /** whether the page renders off-main-thread (Partytown) scripts */
  partytown: boolean
}

const runner = createApiRunner(ssrPlugins)
const PREAMBLE_PLACEHOLDER = "__little_gatsby_head__"
const HOISTABLE = new Set(["title", "meta", "link", "script", "style", "base"])
const VOID = new Set(["meta", "link", "base"])

/**
 * React 19 emits hoistable elements (`<title>`, `<meta>`, `<link>`, resources…) at the very start
 * of the output when rendering a non-document root. Split them off so they can be put in `<head>`.
 */
export function splitPreamble(html: string): { preamble: string; body: string } {
  let pos = 0
  while (pos < html.length && html[pos] === "<") {
    const m = /^<([a-z]+)[\s/>]/.exec(html.slice(pos, pos + 12))
    if (!m || !HOISTABLE.has(m[1]!)) break
    const tag = m[1]!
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

async function renderToStringAsync(element: ReactNode): Promise<string> {
  const anyStatic = ReactDOMStatic as any
  if (typeof anyStatic.prerenderToNodeStream === "function") {
    const { prelude } = await anyStatic.prerenderToNodeStream(element)
    const chunks: Buffer[] = []
    for await (const chunk of prelude)
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk)
    return Buffer.concat(chunks).toString("utf8")
  }
  const { prelude } = await anyStatic.prerender(element)
  return new Response(prelude).text()
}

const flatten = (components: unknown): ReactNode[] =>
  ([] as unknown[]).concat(components).flat(Infinity).filter(Boolean) as ReactNode[]

function deepMerge(a: any, b: any): any {
  const out = { ...a }
  for (const [k, v] of Object.entries(b ?? {})) {
    out[k] =
      v && typeof v === "object" && !Array.isArray(v) && typeof out[k] === "object"
        ? deepMerge(out[k], v)
        : v
  }
  return out
}

/** Moves meta tags to the top of head so they are not pushed down by large inline styles. */
export function reorderHeadComponents(headComponents: ReactNode[]): ReactNode[] {
  return [...headComponents].sort((a: any, b: any) => {
    const aMeta = a?.type === "meta"
    const bMeta = b?.type === "meta"
    if (aMeta && !bMeta) return -1
    return 0
  })
}

function withKeys(list: ReactNode[], prefix: string): ReactNode[] {
  return list.map((el, i) =>
    isValidElement(el) && el.key == null ? cloneElement(el, { key: `${prefix}-${i}` }) : el,
  )
}

async function loadSlices(
  pageData: PageData,
  slices: Record<string, SliceData> = {},
): Promise<Map<string, LoadedSlice>> {
  const result = new Map<string, LoadedSlice>()
  for (const name of new Set(Object.values(pageData.slicesMap ?? {}))) {
    const data = slices[name]
    if (!data) continue
    const mod = await components[data.componentChunkName]!()
    result.set(name, {
      component: mod.default,
      data: data.result.data,
      sliceContext: data.result.sliceContext ?? {},
    })
  }
  return result
}

/**
 * Renders a page to a complete HTML document – the equivalent of Gatsby's `static-entry`.
 * Implements `replaceRenderer`, `onRenderBody`, `onPreRenderHTML`, `wrapRootElement`,
 * `wrapPageElement` and the `Head` export.
 */
export async function renderPage(input: RenderPageInput): Promise<RenderPageOutput> {
  const { pagePath, pageData } = input
  const loadComponent = components[pageData.componentChunkName]
  if (!loadComponent)
    throw new Error(
      `Page component "${pageData.componentChunkName}" not found for page "${pagePath}"`,
    )
  const pageModule = await loadComponent()
  if (!pageModule.default)
    throw new Error(`The page component for "${pagePath}" has no default export`)
  const pageResources: PageResources = {
    component: pageModule.default,
    head: pageModule.Head,
    json: pageData.result ?? {},
    page: {
      componentChunkName: pageData.componentChunkName,
      path: pageData.path,
      matchPath: pageData.matchPath,
      webpackCompilationHash: input.buildHash ?? "",
    },
    slicesMap: pageData.slicesMap ?? {},
    slices: await loadSlices(pageData, input.slices),
    staticQueryHashes: pageData.staticQueryHashes ?? [],
  }

  let headComponents: ReactNode[] = [
    createElement("meta", {
      name: "generator",
      content: input.generator ?? "little-gatsby",
      key: "generator",
    }),
  ]
  let htmlAttributes: Record<string, any> = {}
  let bodyAttributes: Record<string, any> = {}
  let preBodyComponents: ReactNode[] = []
  let postBodyComponents: ReactNode[] = []
  let bodyProps: Record<string, any> = {}
  let bodyHtml = ""

  const setHeadComponents = (c: unknown) => (headComponents = headComponents.concat(flatten(c)))
  const setHtmlAttributes = (a: Record<string, any>) =>
    (htmlAttributes = deepMerge(htmlAttributes, a))
  const setBodyAttributes = (a: Record<string, any>) =>
    (bodyAttributes = deepMerge(bodyAttributes, a))
  const setPreBodyComponents = (c: unknown) =>
    (preBodyComponents = preBodyComponents.concat(flatten(c)))
  const setPostBodyComponents = (c: unknown) =>
    (postBodyComponents = postBodyComponents.concat(flatten(c)))
  const setBodyProps = (p: Record<string, any>) => (bodyProps = deepMerge(bodyProps, p))
  const replaceBodyHTMLString = (s: string) => (bodyHtml = s)

  const basePath = typeof __BASE_PATH__ !== "undefined" ? __BASE_PATH__ : ""
  const url = input.url ?? `${basePath}${pagePath}`
  const location = {
    pathname: url,
    search: "",
    hash: "",
    href: url,
    origin: "",
    protocol: "",
    host: "",
    hostname: "",
    port: "",
    state: null,
    key: "initial",
  }
  const staticQueryUsage = new Set<string>(pageData.staticQueryHashes ?? [])
  const htmlAttributeCollector: HtmlAttributeCollector = { html: {}, body: {} }
  const partytownScripts = new Map<string, ScriptProps>()
  const partytown = {
    collectScript(script: ScriptProps) {
      // (components may render more than once, e.g. after suspending)
      const key = script.id ?? script.src ?? JSON.stringify(script)
      partytownScripts.set(key, script)
    },
  }
  const bodyComponent = createElement(Root, {
    initial: { location, pageResources },
    runner,
    staticQueryUsage,
    htmlAttributes: htmlAttributeCollector,
    partytown,
  })

  await runner.apiRunnerAsync("replaceRenderer", {
    bodyComponent,
    replaceBodyHTMLString,
    setHeadComponents,
    setHtmlAttributes,
    setBodyAttributes,
    setPreBodyComponents,
    setPostBodyComponents,
    setBodyProps,
    pathname: pagePath,
    pathPrefix: __PATH_PREFIX__,
  })

  if (!bodyHtml) {
    try {
      bodyHtml = await renderToStringAsync(bodyComponent)
    } catch (e) {
      if (!isRedirect(e)) throw e
    }
  }
  const { preamble, body } = splitPreamble(bodyHtml)

  // off-main-thread scripts: Partytown's snippet goes into <head> (like Gatsby's internal plugin)
  const usesPartytown = partytownScripts.size > 0
  if (usesPartytown && input.partytownSnippet) {
    const forward = [...new Set([...partytownScripts.values()].flatMap((s) => s.forward ?? []))]
    setHeadComponents(
      createElement("script", {
        key: "partytown",
        "data-partytown": "",
        dangerouslySetInnerHTML: { __html: input.partytownSnippet(forward) },
      }),
    )
  }

  runner.apiRunner("onRenderBody", {
    setHeadComponents,
    setHtmlAttributes,
    setBodyAttributes,
    setPreBodyComponents,
    setPostBodyComponents,
    setBodyProps,
    pathname: pagePath,
    loadPageDataSync: (p: string) => (p === pagePath ? pageData : null),
    bodyHtml: body,
    scripts: input.scripts.map((name) => ({ name, rel: "preload" })),
    styles: (input.stylesheets ?? []).map((name) => ({ name, rel: "preload" })),
    pathPrefix: __PATH_PREFIX__,
  })

  // attributes from <html>/<body> rendered in the Head export win over onRenderBody ones
  setHtmlAttributes(htmlAttributeCollector.html)
  setBodyAttributes(htmlAttributeCollector.body)
  headComponents.push(
    createElement("meta", { name: PREAMBLE_PLACEHOLDER, key: PREAMBLE_PLACEHOLDER }),
  )

  const styleElements: ReactNode[] = []
  for (const href of input.stylesheets ?? [])
    styleElements.push(createElement("link", { rel: "stylesheet", href, key: `css-${href}` }))
  for (const { href, content } of input.inlineStyles ?? []) {
    styleElements.push(
      createElement("style", {
        "data-href": href,
        "data-identity": "gatsby-global-css",
        key: `style-${href}`,
        dangerouslySetInnerHTML: { __html: content },
      }),
    )
  }
  headComponents = [...styleElements, ...headComponents]
  for (const href of input.modulePreloads ?? [])
    headComponents.push(
      createElement("link", { rel: "modulepreload", href, crossOrigin: "", key: `mp-${href}` }),
    )
  if (input.pageDataUrl && !input.inlinePageData) {
    headComponents.push(
      createElement("link", {
        rel: "preload",
        href: input.pageDataUrl,
        as: "fetch",
        crossOrigin: "anonymous",
        key: "page-data",
      }),
    )
  }

  const windowData = `/*<![CDATA[*/window.pagePath=${JSON.stringify(pagePath)};window.___renderedPath=${JSON.stringify(url)};window.___buildHash=${JSON.stringify(input.buildHash ?? "")};${
    input.inlinePageData
      ? `window.___pageData=${JSON.stringify(pageData).replace(/</g, "\\u003c")};`
      : ""
  }/*]]>*/`
  postBodyComponents.push(
    createElement("script", {
      key: "script-loader",
      id: "gatsby-script-loader",
      dangerouslySetInnerHTML: { __html: windowData },
    }),
  )
  for (const src of input.scripts)
    postBodyComponents.push(
      createElement("script", { key: `script-${src}`, type: "module", src, crossOrigin: "" }),
    )

  headComponents = reorderHeadComponents(headComponents)
  runner.apiRunner("onPreRenderHTML", {
    getHeadComponents: () => headComponents,
    replaceHeadComponents: (c: unknown) => (headComponents = flatten(c)),
    getPreBodyComponents: () => preBodyComponents,
    replacePreBodyComponents: (c: unknown) => (preBodyComponents = flatten(c)),
    getPostBodyComponents: () => postBodyComponents,
    replacePostBodyComponents: (c: unknown) => (postBodyComponents = flatten(c)),
    pathname: pagePath,
    pathPrefix: __PATH_PREFIX__,
  })

  const HtmlComponent = Html?.default ?? Html
  const markup = renderToStaticMarkup(
    createElement(HtmlComponent, {
      ...bodyProps,
      headComponents: withKeys(headComponents, "head"),
      htmlAttributes,
      bodyAttributes,
      preBodyComponents: withKeys(preBodyComponents, "pre"),
      postBodyComponents: withKeys(postBodyComponents, "post"),
      body,
      path: pagePath,
    }),
  )
  const placeholder = `<meta name="${PREAMBLE_PLACEHOLDER}"/>`
  const headExtra = preamble + (input.headHtml ?? "")
  const html = `<!DOCTYPE html>${markup.includes(placeholder) ? markup.replace(placeholder, () => headExtra) : markup.replace("</head>", () => `${headExtra}</head>`)}`
  return { html, staticQueryHashes: [...staticQueryUsage].sort(), partytown: usesPartytown }
}

export { components, runner as ssrApiRunner }
