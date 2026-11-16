import { Writable } from "node:stream"
import { cloneElement, createElement, isValidElement, type ReactNode } from "react"
import { renderToPipeableStream, renderToStaticMarkup } from "react-dom/server"
import { components } from "virtual:little-gatsby/async-requires"
import ssrPlugins from "virtual:little-gatsby/ssr-plugins"
import Html from "virtual:little-gatsby/html"
import { createApiRunner } from "./api-runner"
import { HeadRoot, Root } from "./app"
import type { LoadedSlice, PageData, PageResources, SliceData } from "./loader"
import { isRedirect } from "./router"
import type { HtmlAttributeCollector } from "./head-tags"
import { splitPreamble } from "./preamble"
import { headMarkupParts } from "./head-markup"
import { LEGACY_REACT } from "./react-compat"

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
}

export interface RenderPageOutput {
  html: string
  staticQueryHashes: string[]
}

const runner = createApiRunner(ssrPlugins)
const PREAMBLE_PLACEHOLDER = "__little_gatsby_head__"
/** React 18: where the Head export's non-meta elements go (after stylesheets, like Gatsby 5) */
const HEAD_REST_PLACEHOLDER = "__little_gatsby_head_rest__"
const REACT18_VIEW_SIZE = 2048

/**
 * Renders the whole tree, waiting for every Suspense boundary (React.lazy, suspending data), with
 * `renderToPipeableStream` – the API Gatsby 5 uses, available in react-dom 18 and 19 (on 19 the
 * output is byte-identical to `prerenderToNodeStream` from react-dom/static, which 18 lacks).
 * Piping only starts in `onAllReady`, so the output has no streaming instructions.
 */
function renderToStringAsync(element: ReactNode): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let settled = false
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      reject(error)
    }
    const sink = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        // react-dom 18's writeStringChunk flushes its whole 2048-byte view when the next multi-byte
        // character does not fit, so the view ends in up to 3 NUL bytes (fixed in react-dom 19)
        if (LEGACY_REACT && chunk.length === REACT18_VIEW_SIZE) {
          let end = chunk.length
          while (end > chunk.length - 3 && chunk[end - 1] === 0) end--
          if (end !== chunk.length) chunk = chunk.subarray(0, end)
        }
        chunks.push(chunk)
        callback()
      },
      final(callback) {
        if (!settled) {
          settled = true
          resolve(Buffer.concat(chunks).toString("utf8"))
        }
        callback()
      },
    })
    sink.on("error", fail)
    const { pipe } = renderToPipeableStream(element, {
      // react-dom 18 also calls onAllReady after onShellError
      onAllReady: () => {
        if (!settled) pipe(sink)
      },
      // errors outside of any <Suspense> – including reach-router redirects (see isRedirect below)
      onShellError: fail,
      // errors inside a boundary: logged, the boundary is client-rendered (as with prerender)
      onError: (error) => {
        if (!isRedirect(error)) console.error(error)
      },
    })
  })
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
  const bodyComponent = createElement(Root, {
    initial: { location, pageResources },
    runner,
    staticQueryUsage,
    htmlAttributes: htmlAttributeCollector,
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
  // React 19 emits the hoisted Head elements at the start of the body markup; React 18 does not hoist
  const { preamble, body } = LEGACY_REACT
    ? { preamble: "", body: bodyHtml }
    : splitPreamble(bodyHtml)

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

  // React 18: the Head export is rendered on its own (like Gatsby 5, after onRenderBody), with the
  // same contexts as the page, so <html>/<body> attributes and static query hashes are collected too
  const head =
    LEGACY_REACT && typeof pageResources.head === "function"
      ? headMarkupParts(
          renderToStaticMarkup(
            createElement(HeadRoot, {
              location,
              pageResources,
              runner,
              staticQueryUsage,
              htmlAttributes: htmlAttributeCollector,
            }),
          ),
        )
      : { meta: "", rest: "" }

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
  const restPlaceholder = `<noscript id="${HEAD_REST_PLACEHOLDER}"></noscript>`
  const insert = (html: string, marker: string, content: string) =>
    html.includes(marker)
      ? html.replace(marker, () => content)
      : html.replace("</head>", () => `${content}</head>`)
  let out = insert(markup, placeholder, preamble + head.meta + (input.headHtml ?? ""))
  if (head.rest) out = insert(out, restPlaceholder, head.rest)
  return { html: `<!DOCTYPE html>${out}`, staticQueryHashes: [...staticQueryUsage].sort() }
}

export { components, runner as ssrApiRunner }
