import { cloneElement, createElement, isValidElement, type ReactNode } from "react"
import * as rendererShared from "./renderer-shared"
import * as rendererServer from "virtual:little-gatsby/renderer-server"
import {
  renderBody,
  renderDocument,
  renderHead,
  splitBody,
} from "virtual:little-gatsby/renderer-server"
import { components } from "virtual:little-gatsby/async-requires"
import ssrPlugins from "virtual:little-gatsby/ssr-plugins"
import Html from "virtual:little-gatsby/html"
import { createApiRunner } from "./api-runner"
import { HeadRoot, Root } from "./app"
import type { PageData, PageResources } from "./loader"
import { isRedirect } from "./router"
import type { HtmlAttributeCollector } from "./head-tags"
import { headMarkupParts } from "./head-markup"
import type { RenderedMarkup, RendererServer } from "./renderers/types"

export interface RenderPageInput {
  pagePath: string
  /** URL used as location while rendering (defaults to the page path) */
  url?: string
  /** develop: the page is rendered as the 404 page of `url` */
  notFound?: boolean
  pageData: PageData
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
}

export interface RenderPageOutput {
  html: string
  staticQueryHashes: string[]
}

const runner = createApiRunner(ssrPlugins)
/**
 * The renderer's fast path (`renderBodySync`), in the build's SSR bundle only: develop renders every
 * page with `renderBody`. Read from a copy of the module namespace: the optional export may be
 * missing, which Rolldown would warn about for a direct import.
 */
const renderBodySync =
  typeof __LITTLE_GATSBY_SSR_FAST_PATH__ !== "undefined" && __LITTLE_GATSBY_SSR_FAST_PATH__
    ? ({ ...rendererServer } as Partial<RendererServer>).renderBodySync
    : undefined
/**
 * Templates whose pages keep needing `renderBody` after the fast path, e.g. with data that suspends
 * on every page: after this many in a row, their pages skip the fast path. (React.lazy only
 * suspends the first time.)
 */
const FAST_PATH_MISSES = 3
const fastPathMisses = new Map<string, number>()
const PREAMBLE_PLACEHOLDER = "__little_gatsby_head__"
/** `"portal"` head mode: where the Head export's non-meta elements go (after stylesheets, like Gatsby 5) */
const HEAD_REST_PLACEHOLDER = "__little_gatsby_head_rest__"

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
    staticQueryHashes: pageData.staticQueryHashes ?? [],
    ...(input.notFound ? { notFound: true } : {}),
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
  // what rendering the page collects: a render the fast path discards leaves nothing behind
  let staticQueryUsage!: Set<string>
  let htmlAttributeCollector!: HtmlAttributeCollector
  const createBodyComponent = () => {
    staticQueryUsage = new Set(pageData.staticQueryHashes ?? [])
    htmlAttributeCollector = { html: {}, body: {} }
    return createElement(Root, {
      initial: { location, pageResources },
      runner,
      staticQueryUsage,
      htmlAttributes: htmlAttributeCollector,
      wrapRootPathname: pagePath,
    })
  }
  const bodyComponent = createBodyComponent()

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

  // what the renderer hoisted out of the body markup (the Head export's elements in "hoist" mode)
  let preamble = ""
  let body = ""
  if (bodyHtml) ({ html: body, head: preamble } = splitBody(bodyHtml))
  else {
    // builds: synchronously first; a page that suspends or throws is rendered again with
    // `renderBody`, which waits for Suspense and reports errors
    const chunkName = pageData.componentChunkName
    const misses = fastPathMisses.get(chunkName) ?? 0
    let rendered: RenderedMarkup | null = null
    let element: ReactNode = bodyComponent
    if (renderBodySync && misses < FAST_PATH_MISSES) {
      rendered = renderBodySync(bodyComponent)
      if (rendered) {
        if (misses) fastPathMisses.delete(chunkName)
      } else {
        fastPathMisses.set(chunkName, misses + 1)
        // wrapRootElement and wrapPageElement run again, e.g. for a new style sheet
        element = createBodyComponent()
      }
    }
    if (rendered) ({ html: body, head: preamble } = rendered)
    else {
      try {
        ;({ html: body, head: preamble } = await renderBody(element, { ignoreError: isRedirect }))
      } catch (e) {
        if (!isRedirect(e)) throw e
      }
    }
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

  // "portal" head mode: the Head export is rendered on its own (like Gatsby 5, after onRenderBody),
  // with the same contexts as the page, so <html>/<body> attributes and static query hashes are
  // collected too
  let head = { meta: "", rest: "" }
  if (rendererShared.headMode === "portal" && typeof pageResources.head === "function") {
    const rendered = renderHead(
      createElement(HeadRoot, {
        location,
        pageResources,
        runner,
        staticQueryUsage,
        htmlAttributes: htmlAttributeCollector,
        wrapRootPathname: pagePath,
      }),
    )
    // the Head export's markup is the head sync's (marked); what the renderer hoisted (resources
    // such as stylesheets with a precedence) it manages itself in the browser: unmarked
    head = headMarkupParts(rendered.html, rendererShared.escapeRawText)
    preamble += rendered.head
  }

  // attributes from <html>/<body> rendered in the Head export win over onRenderBody ones
  setHtmlAttributes(htmlAttributeCollector.html)
  setBodyAttributes(htmlAttributeCollector.body)
  headComponents.push(
    createElement("meta", { name: PREAMBLE_PLACEHOLDER, key: PREAMBLE_PLACEHOLDER }),
  )
  // (not a <meta>: stays after the stylesheets prepended below when the metas are moved up)
  if (head.rest)
    headComponents.push(
      createElement("noscript", { id: HEAD_REST_PLACEHOLDER, key: HEAD_REST_PLACEHOLDER }),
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
  const markup = renderDocument(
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
  const restPlaceholder = `<noscript id="${HEAD_REST_PLACEHOLDER}"></noscript>`
  const insert = (html: string, marker: string, content: string) =>
    html.includes(marker)
      ? html.replace(marker, () => content)
      : html.replace("</head>", () => `${content}</head>`)
  let out = insert(markup, placeholder, preamble + head.meta + (input.headHtml ?? ""))
  if (head.rest) out = insert(out, restPlaceholder, head.rest)
  // (a renderer may write the doctype itself when it renders <html>)
  const html = /^<!doctype /i.test(out) ? out : `<!DOCTYPE html>${out}`
  return { html, staticQueryHashes: [...staticQueryUsage].sort() }
}

export { components, runner as ssrApiRunner }
