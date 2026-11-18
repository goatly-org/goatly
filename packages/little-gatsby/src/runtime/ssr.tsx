import { cloneElement, createElement, Fragment, isValidElement, type ReactNode } from "react"
import {
  BOUNDARY_REVEAL_RUNTIME,
  renderToPipeableStream,
  renderToString,
} from "@tanstack/redact/server"
import { components } from "virtual:little-gatsby/async-requires"
import ssrPlugins from "virtual:little-gatsby/ssr-plugins"
import Html from "virtual:little-gatsby/html"
import { createApiRunner } from "./api-runner"
import { HeadRoot, Root } from "./app"
import type { PageData, PageResources } from "./loader"
import { isRedirect } from "./router"
import type { HtmlAttributeCollector } from "./head-tags"
import { splitPreamble } from "./preamble"
import { headMarkupParts } from "./head-markup"
import { clientRenderPendingBoundaries, spliceSuspenseBoundaries } from "./suspense-splice"

export interface RenderPageInput {
  pagePath: string
  /** URL used as location while rendering (defaults to the page path) */
  url?: string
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
const PREAMBLE_PLACEHOLDER = "__little_gatsby_head__"
/** where the Head export's non-meta elements go (after stylesheets, like Gatsby 5) */
const HEAD_REST_PLACEHOLDER = "__little_gatsby_head_rest__"
/**
 * The document (html.js) is rendered with `renderToString` without Redact's own comments (text
 * separators, Suspense markers) – what `renderToStaticMarkup` would be, if it did not drop every
 * HTML comment, including those of `dangerouslySetInnerHTML` (html.js and onRenderBody content).
 * The comments of the page markup, which hydration needs, are kept out of the way as tokens.
 */
const REDACT_MARKERS = /<!--(?: |\/?\$[?!E]?\d*)-->/g
const COMMENT_TOKEN = /__little_gatsby_comment_(\d+)__/g
/** renders of a page whose streamed output could not be put in place (see renderToStringAsync) */
const MAX_SUSPENSE_PASSES = 10
/**
 * A render that has not finished after this many seconds is aborted. With Redact, a component that
 * suspends on a promise it creates itself (`use(new Promise(…))`, a query client created in the
 * same component) is rendered again and again – React replays such a component with the resolved
 * value, Redact does not – and the build would never end.
 */
const RENDER_TIMEOUT_S = renderTimeout(process.env.LITTLE_GATSBY_RENDER_TIMEOUT)

/** seconds (default 30); 0, a negative number, Infinity or a non-number turn the timeout off */
function renderTimeout(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return 30
  const seconds = Number(value)
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined
}

/**
 * Rendered before the tree, on the server only: Redact writes the resources it hoists (stylesheets
 * with a precedence, async scripts, `preload()`/`preinit()` hints) at the very start of the output,
 * before this element, so everything before it goes into `<head>`, and it is removed again.
 */
const BODY_START_ID = "__little_gatsby_body_start"
const BODY_START = `<template id="${BODY_START_ID}"></template>`
const withBodyStart = (element: ReactNode) =>
  createElement(Fragment, null, createElement("template", { id: BODY_START_ID }), element)

/** Splits rendered markup at BODY_START: the hoisted resources, and the markup itself. */
function splitAtBodyStart(html: string): { hoisted: string; markup: string } {
  const at = html.indexOf(BODY_START)
  if (at === -1) return { hoisted: "", markup: html }
  return { hoisted: html.slice(0, at), markup: html.slice(at + BODY_START.length) }
}

/**
 * One render of the whole tree with Redact's `renderToPipeableStream`, resolved when every Suspense
 * boundary is done. Errors outside of any boundary (`onShellError`) reject – including reach-router
 * redirects (see isRedirect below). Errors inside a `<Suspense>` boundary fail the page as well
 * (like Gatsby): the fallback would be shipped and the page would be broken without anyone noticing.
 */
function renderOnce(element: ReactNode): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false
    let boundaryError: { error: unknown } | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const fail = (error: unknown) => {
      clearTimeout(timer)
      if (settled) return
      settled = true
      reject(error)
    }
    const succeed = (html: string) => {
      clearTimeout(timer)
      if (settled) return
      settled = true
      resolve(html)
    }
    const parts: string[] = []
    const { pipe, abort } = renderToPipeableStream(element as any, {
      onShellError: fail,
      onError: (error) => {
        if (!isRedirect(error) && !boundaryError) boundaryError = { error }
      },
    })
    if (RENDER_TIMEOUT_S !== undefined)
      timer = setTimeout(
        () => {
          const error = new Error(
            `The page did not finish rendering within ${RENDER_TIMEOUT_S} s (LITTLE_GATSBY_RENDER_TIMEOUT). A component inside <Suspense> that suspends on a promise it creates itself (use() of a promise made during render, a query client created in the same component) is rendered again and again by Redact: create the promise or client at module level or in a component above the <Suspense> boundary.`,
          )
          abort(error)
          fail(error)
        },
        Math.min(RENDER_TIMEOUT_S * 1000, 2 ** 31 - 1),
      )
    pipe({
      write: (chunk: string) => void parts.push(chunk),
      end: () => (boundaryError ? fail(boundaryError.error) : succeed(parts.join(""))),
      destroy: (error?: unknown) => fail(error ?? new Error("Rendering the page failed")),
    })
  })
}

/**
 * Renders the whole tree to static markup, waiting for every Suspense boundary (React.lazy,
 * suspending data). Redact streams a boundary that suspended out of order (fallback, then the
 * content in a hidden element with a script that moves it into place), even when everything has
 * resolved before the output is read. A static page should contain its content in place, so the
 * boundaries are put in place here (see suspense-splice.ts), with the resource hints written after
 * the shell for `<head>`. Redact retried only the suspended boundaries, with the state and contexts
 * of their ancestors (e.g. a query client created in a component's state), like React.
 */
async function renderToStringAsync(element: ReactNode): Promise<{ html: string; head: string }> {
  const tree = withBodyStart(element)
  for (let pass = 1; pass <= MAX_SUSPENSE_PASSES; pass++) {
    const html = await renderOnce(tree)
    let out = { html, head: "" }
    if (html.includes(BOUNDARY_REVEAL_RUNTIME)) {
      const spliced = spliceSuspenseBoundaries(html, BOUNDARY_REVEAL_RUNTIME)
      // output of an unknown form (another Redact version?): render again – the lazy components
      // and cached promises it waited for are resolved now, so the next render may complete
      if (!spliced) continue
      out = spliced
    }
    const { hoisted, markup } = splitAtBodyStart(out.html)
    return { html: markup, head: hoisted + out.head }
  }
  throw new Error(
    `The page still suspends after ${MAX_SUSPENSE_PASSES} renders. Components that suspend must cache what they wait for (React.lazy, or use() with a promise created outside of render).`,
  )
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

  // the resources Redact hoists (stylesheets with a precedence, async scripts, preloads): <head>
  let preamble = ""
  let body = bodyHtml
  if (!bodyHtml) {
    try {
      ;({ html: body, head: preamble } = await renderToStringAsync(bodyComponent))
    } catch (e) {
      if (!isRedirect(e)) throw e
    }
  } else {
    // replaceRenderer: its renderToString leaves boundaries that suspended pending
    if (bodyHtml.includes("<!--$?")) bodyHtml = clientRenderPendingBoundaries(bodyHtml)
    ;({ preamble, body } = splitPreamble(bodyHtml))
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

  // the Head export is rendered on its own (like Gatsby 5, after onRenderBody), with the same
  // contexts as the page, so <html>/<body> attributes and static query hashes are collected too
  let head = { meta: "", rest: "" }
  if (typeof pageResources.head === "function") {
    // (renderToString without Redact's markers: renderToStaticMarkup would also drop `<!--` in scripts)
    // Rendered in a <head>, so its <title>/<meta>/<link> stay in the Head markup (they are only
    // hoisted from outside of <head>); the resources Redact hoists are written right after `<head>`.
    const { hoisted, markup } = splitAtBodyStart(
      renderToString(
        createElement(
          "head",
          null,
          withBodyStart(
            createElement(HeadRoot as any, {
              location,
              pageResources,
              runner,
              staticQueryUsage,
              htmlAttributes: htmlAttributeCollector,
              wrapRootPathname: pagePath,
            }),
          ),
        ) as any,
      ).replace(REDACT_MARKERS, ""),
    )
    head = headMarkupParts(markup)
    // resources of the Head export: Redact adopts them in the browser like the page's (they are
    // not the Head sync's elements)
    preamble += hoisted.replace(/^<head>/, "")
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
  // html.js gets the page markup (with its comments as tokens, see REDACT_MARKERS)
  const comments: string[] = []
  const tokenizedBody = body.replace(
    /<!--[\s\S]*?-->/g,
    (comment) => `__little_gatsby_comment_${comments.push(comment) - 1}__`,
  )
  const markup = renderToString(
    createElement(HtmlComponent as any, {
      ...bodyProps,
      headComponents: withKeys(headComponents, "head"),
      htmlAttributes,
      bodyAttributes,
      preBodyComponents: withKeys(preBodyComponents, "pre"),
      postBodyComponents: withKeys(postBodyComponents, "post"),
      body: tokenizedBody,
      path: pagePath,
    }) as any,
  )
    .replace(REDACT_MARKERS, "")
    .replace(COMMENT_TOKEN, (token, i) => comments[Number(i)] ?? token)
  const placeholder = `<meta name="${PREAMBLE_PLACEHOLDER}"/>`
  const restPlaceholder = `<noscript id="${HEAD_REST_PLACEHOLDER}"></noscript>`
  const insert = (html: string, marker: string, content: string) =>
    html.includes(marker)
      ? html.replace(marker, () => content)
      : html.replace("</head>", () => `${content}</head>`)
  let out = insert(markup, placeholder, preamble + head.meta + (input.headHtml ?? ""))
  if (head.rest) out = insert(out, restPlaceholder, head.rest)
  // (Redact writes the doctype itself when it renders <html>)
  const html = /^<!doctype /i.test(out) ? out : `<!DOCTYPE html>${out}`
  return { html, staticQueryHashes: [...staticQueryUsage].sort() }
}

export { components, runner as ssrApiRunner }
