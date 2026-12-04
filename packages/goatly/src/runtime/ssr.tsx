import { cloneElement, createElement, isValidElement, type ReactNode } from "react"
import * as rendererShared from "./renderer-shared"
import { renderBody, renderDocument, renderHead, splitBody } from "virtual:goatly/renderer-server"
import { components } from "virtual:goatly/async-requires"
import ssrPlugins from "virtual:goatly/ssr-plugins"
import Html from "virtual:goatly/html"
import { createApiRunner } from "./api-runner"
import { HeadRoot, Root, type SsrSinks } from "./app"
import type { PageData, PageResources } from "./loader"
import { isRedirect } from "./router"
import { createHtmlAttributeCollector } from "./head-tags"
import { headMarkupParts } from "./head-markup"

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
  /** content of `<meta name="generator">` (default: "goatly"); `false` leaves the tag out */
  generator?: string | false
  /**
   * develop: the document gets this string where the page's markup (the `body` prop of html.js)
   * goes, and the markup is returned on its own as `body`. The dev server passes the document
   * through Vite's `transformIndexHtml` and puts the markup back afterwards, so that Vite's
   * rewriting of asset URLs, `srcset`s, inline styles and inline module scripts doesn't change the
   * markup React hydrates.
   */
  bodyPlaceholder?: string
}

export interface RenderPageOutput {
  /** the document */
  html: string
  /**
   * The document in parts that follow each other: a build writes them one after the other (see
   * writePageFile), without joining them into `html` first
   */
  parts: string[]
  /** the page's markup, when `bodyPlaceholder` stands in for it in `html` (and `parts`) */
  body?: string
  staticQueryHashes: string[]
}

const runner = createApiRunner(ssrPlugins)
const PREAMBLE_PLACEHOLDER = "__goatly_head__"
/** `"portal"` head mode: where the Head export's non-meta elements go (after stylesheets, like Gatsby 5) */
const HEAD_REST_PLACEHOLDER = "__goatly_head_rest__"
/**
 * What stands for the page's markup while the default html.js renders the document around it
 * (unique per process: nothing a page renders can contain it)
 */
const BODY_PLACEHOLDER = `__goatly_body_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}__`

/** puts `content` in place of `marker` (first occurrence), or before `</head>` without one */
function insert(parts: string[], marker: string, content: string) {
  for (const [text, length] of [
    [marker, marker.length],
    ["</head>", 0],
  ] as const)
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!
      const at = part.indexOf(text)
      if (at === -1) continue
      parts.splice(i, 1, part.slice(0, at), content, part.slice(at + length))
      return
    }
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

  let headComponents: ReactNode[] =
    input.generator === false
      ? []
      : [
          createElement("meta", {
            name: "generator",
            content: input.generator ?? "goatly",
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
  const ssr: SsrSinks = {
    staticQueryUsage: new Set<string>(pageData.staticQueryHashes ?? []),
    htmlAttributes: createHtmlAttributeCollector(),
  }
  const bodyComponent = createElement(Root, {
    initial: { location, pageResources },
    runner,
    ssr,
    wrapRootPathname: pagePath,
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

  // what the renderer hoisted out of the body markup (the Head export's elements in "hoist" mode)
  let preamble = ""
  let body = ""
  if (bodyHtml) ({ html: body, head: preamble } = splitBody(bodyHtml))
  else {
    try {
      ;({ html: body, head: preamble } = await renderBody(bodyComponent, {
        ignoreError: isRedirect,
      }))
    } catch (e) {
      if (!isRedirect(e)) throw e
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
        ssr,
        // (no pathname, like Gatsby: this render comes after onRenderBody, where plugins free
        // what they keep per page – e.g. gatsby-plugin-styled-components' style sheets)
        wrapRootPathname: null,
      }),
    )
    // the Head export's markup is the head sync's (marked); what the renderer hoisted (resources
    // such as stylesheets with a precedence) it manages itself in the browser: unmarked
    head = headMarkupParts(rendered.html, rendererShared.escapeRawText)
    preamble += rendered.head
  }

  // attributes from <html>/<body> rendered in the Head export win over onRenderBody ones
  setHtmlAttributes(ssr.htmlAttributes.html)
  setBodyAttributes(ssr.htmlAttributes.body)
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
  // The default html.js writes `body` into the document as it is, once: it renders the document
  // around a short placeholder, and the page's markup becomes a part of its own between the two
  // halves. With the markup inside, the document – the size of the page – is copied once when the
  // head's placeholder is looked up in it (a string React concatenated is flattened by the search).
  // A html.js of the site may do anything with `body`: it gets the markup.
  const aroundBody = (HtmlComponent as { goatlyDefaultHtml?: boolean }).goatlyDefaultHtml === true
  const document = (bodyMarkup: string) =>
    renderDocument(
      createElement(HtmlComponent, {
        ...bodyProps,
        headComponents: withKeys(headComponents, "head"),
        htmlAttributes,
        bodyAttributes,
        preBodyComponents: withKeys(preBodyComponents, "pre"),
        postBodyComponents: withKeys(postBodyComponents, "post"),
        body: bodyMarkup,
        path: pagePath,
      }),
    )
  // The document in parts (slices of the markup, not copies): a build writes them as they are
  let parts: string[] | undefined
  // (develop: the document gets the placeholder in place of the markup, see `bodyPlaceholder`)
  if (input.bodyPlaceholder !== undefined) parts = [document(input.bodyPlaceholder)]
  else if (aroundBody) {
    const around = document(BODY_PLACEHOLDER)
    const at = around.indexOf(BODY_PLACEHOLDER)
    if (at !== -1) parts = [around.slice(0, at), body, around.slice(at + BODY_PLACEHOLDER.length)]
  }
  parts ??= [document(body)]
  const placeholder = `<meta name="${PREAMBLE_PLACEHOLDER}"/>`
  const restPlaceholder = `<noscript id="${HEAD_REST_PLACEHOLDER}"></noscript>`
  insert(parts, placeholder, preamble + head.meta + (input.headHtml ?? ""))
  if (head.rest) insert(parts, restPlaceholder, head.rest)
  // (a renderer may write the doctype itself when it renders <html>)
  let start = ""
  for (let i = 0; i < parts.length && start.length < 10; i++)
    start += parts[i]!.slice(0, 10 - start.length)
  if (!/^<!doctype /i.test(start)) parts.unshift("<!DOCTYPE html>")
  parts = parts.filter((part) => part.length > 0)
  let html: string | undefined
  return {
    get html() {
      return (html ??= parts.join(""))
    },
    parts,
    ...(input.bodyPlaceholder !== undefined && { body }),
    staticQueryHashes: [...ssr.staticQueryUsage].sort(),
  }
}

export { components, runner as ssrApiRunner }
