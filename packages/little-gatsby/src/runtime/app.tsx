import {
  createContext,
  createElement,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react"
import {
  BaseContext,
  LocationContext,
  navigate as routerNavigate,
  type HistoryLocation,
  type NavigateFn,
} from "./router"
import { StaticQueryContext, StaticQueryUsageContext } from "./static-query"
import { HtmlAttributeCollectorContext, type HtmlAttributeCollector } from "./head-tags"
import { grabMatchParams, isNotFoundPagePath, stripPrefix, type PageResources } from "./loader"
import { wrapElement, type createApiRunner } from "./api-runner"
import { headMode } from "./renderer-shared"
import { HeadPortal } from "./head-sync"
import { API_wrapPageElement, API_wrapRootElement } from "./build-flags"

export type ApiRunner = ReturnType<typeof createApiRunner>

/** The browser/SSR plugin API runner of the current render (used by the public PageRenderer). */
export const ApiRunnerContext = /*#__PURE__*/ createContext<ApiRunner | null>(null)

export const RouteAnnouncerProps = {
  id: "gatsby-announcer",
  style: {
    position: "absolute",
    top: 0,
    width: 1,
    height: 1,
    padding: 0,
    overflow: "hidden",
    clip: "rect(0, 0, 0, 0)",
    whiteSpace: "nowrap",
    border: 0,
  },
  "aria-live": "assertive",
  "aria-atomic": "true",
} as const

const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect

function RouteAnnouncer({ location }: { location: HistoryLocation }) {
  const [announcement, setAnnouncement] = useState("")
  const first = useRef(true)
  useEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    requestAnimationFrame(() => {
      let pageName = `new page at ${location.pathname}`
      if (document.title) pageName = document.title
      const h1 = document.querySelector("#gatsby-focus-wrapper h1") as HTMLElement | null
      if (h1) pageName = h1.textContent ?? pageName
      setAnnouncement(`Navigated to ${pageName}`)
    })
  }, [location.key, location.pathname])
  return createElement("div", RouteAnnouncerProps as any, announcement)
}

function pageProps(location: HistoryLocation, pageResources: PageResources, nav: NavigateFn) {
  const { page, json } = pageResources
  // a 404 page (also a section's, see notFoundPages) shows the URL it was served for
  const isErrorPage =
    !!pageResources.notFound || isNotFoundPagePath(page.path) || page.path === "/500.html"
  const path = isErrorPage
    ? stripPrefix(location.pathname, __BASE_PATH__)
    : page.matchPath || page.path
  const params = {
    ...grabMatchParams(location.pathname, page.matchPath),
    ...json?.pageContext?.__params,
  }
  return {
    path: encodeURI(path),
    uri: location.pathname,
    location,
    navigate: nav,
    pageResources,
    ...json,
    data: json?.data,
    pageContext: json?.pageContext ?? {},
    params,
    serverData: undefined,
    children: undefined,
  }
}

function PageRenderer({
  location,
  pageResources,
  runner,
  nav,
}: {
  location: HistoryLocation
  pageResources: PageResources
  runner: ApiRunner
  nav: NavigateFn
}) {
  const props = pageProps(location, pageResources, nav)
  const element = createElement(pageResources.component, props as any)
  return API_wrapPageElement ? wrapElement(runner, "wrapPageElement", element, { props }) : element
}

/**
 * Renders the page's `Head` export, by the renderer's head mode:
 * - "hoist" (react-dom 19): inside the app tree. The renderer hoists `<title>`, `<meta>` and
 *   `<link>` into `<head>` itself (SSR: the hoisted preamble is moved into the document head;
 *   hydration adopts it).
 * - "portal" (react-dom 18): inside the app tree too, but through `HeadPortal` (a detached element
 *   synced into `document.head`) on the client, and separately through `HeadRoot` + `headMarkup` on
 *   the server.
 */
function HeadRenderer({
  location,
  pageResources,
}: {
  location: HistoryLocation
  pageResources: PageResources
}) {
  const Head = pageResources.head
  if (typeof Head !== "function") return null
  const { json, page } = pageResources
  const params = {
    ...grabMatchParams(location.pathname, page.matchPath),
    ...json?.pageContext?.__params,
  }
  return createElement(Head, {
    location: { pathname: location.pathname },
    params,
    data: json?.data ?? {},
    pageContext: json?.pageContext ?? {},
    serverData: undefined,
  })
}

export interface AppRootProps {
  location: HistoryLocation
  pageResources: PageResources
  runner: ApiRunner
  navigate?: NavigateFn
  staticQueryResults?: Record<string, { data: any }>
  staticQueryUsage?: Set<string> | null
  htmlAttributes?: HtmlAttributeCollector | null
  /**
   * `pathname` passed to `wrapRootElement` (default: the location). SSR passes the page path, like
   * Gatsby: plugins key per-page state by it across `wrapRootElement` and `onRenderBody` (e.g.
   * gatsby-plugin-styled-components' style sheet), which would otherwise miss for matchPath pages.
   */
  wrapRootPathname?: string
  /** called after every commit with a changed location (client only) */
  onCommit?: (location: HistoryLocation, pageResources: PageResources) => void
  onBeforePaint?: (location: HistoryLocation) => void
}

/**
 * Everything around the page: plugin/static query contexts, then wrapRootElement around the
 * location contexts. Shared by `AppRoot` and `HeadRoot`, so the Head export gets the same contexts
 * on the server (portal head mode: separate render) as in the browser.
 */
function withAppContexts(props: AppRootProps, children: ReactNode) {
  const { location, runner } = props
  const nav = props.navigate ?? routerNavigate
  const basePath = __BASE_PATH__ || "/"
  const inner = (
    <LocationContext.Provider value={{ location, navigate: nav }}>
      <BaseContext.Provider value={{ baseuri: basePath, basepath: basePath }}>
        {children}
      </BaseContext.Provider>
    </LocationContext.Provider>
  )
  // (on the server: gatsby-ssr's wrapRootElement, which the flags never leave out)
  const wrapped: ReactNode = API_wrapRootElement
    ? wrapElement(runner, "wrapRootElement", inner, {
        pathname: props.wrapRootPathname ?? location.pathname,
      })
    : inner
  return (
    <ApiRunnerContext.Provider value={runner}>
      <StaticQueryContext.Provider value={props.staticQueryResults ?? {}}>
        <StaticQueryUsageContext.Provider value={props.staticQueryUsage ?? null}>
          <HtmlAttributeCollectorContext.Provider value={props.htmlAttributes ?? null}>
            {wrapped}
          </HtmlAttributeCollectorContext.Provider>
        </StaticQueryUsageContext.Provider>
      </StaticQueryContext.Provider>
    </ApiRunnerContext.Provider>
  )
}

/**
 * The application tree. Used *identically* for SSR (build & develop) and for hydration,
 * so `React.useId()` and any other tree-position based logic produce matching results.
 */
export function AppRoot(props: AppRootProps) {
  const { location, pageResources, runner, onCommit, onBeforePaint } = props
  const nav = props.navigate ?? routerNavigate
  useIsoLayoutEffect(() => {
    onBeforePaint?.(location)
  }, [location.key, location.pathname, pageResources])
  useEffect(() => {
    onCommit?.(location, pageResources)
  }, [location.key, location.pathname, pageResources])

  const head = <HeadRenderer location={location} pageResources={pageResources} />
  return withAppContexts(
    props,
    <>
      <div style={{ outline: "none" }} tabIndex={-1} id="gatsby-focus-wrapper">
        <PageRenderer location={location} pageResources={pageResources} runner={runner} nav={nav} />
      </div>
      <RouteAnnouncer location={location} />
      {/* one child in both branches: the tree shape (and useId) does not depend on the branch */}
      {headMode === "portal" ? <HeadPortal>{head}</HeadPortal> : head}
    </>,
  )
}

/** Portal head mode SSR: the Head export alone, with the same contexts (incl. wrapRootElement) as in `AppRoot`. */
export function HeadRoot(props: AppRootProps) {
  return withAppContexts(
    props,
    <HeadRenderer location={props.location} pageResources={props.pageResources} />,
  )
}

export interface RootState {
  location: HistoryLocation
  pageResources: PageResources
}

export interface RootProps extends Omit<AppRootProps, "location" | "pageResources"> {
  initial: RootState
  /** client only: subscribe to state changes */
  subscribe?: (setState: (state: RootState) => void) => () => void
}

/** Stateful root used on server and client (state only changes on the client). */
export function Root({ initial, subscribe, ...rest }: RootProps) {
  const [state, setState] = useState(initial)
  useEffect(() => subscribe?.(setState), [])
  return <AppRoot {...rest} location={state.location} pageResources={state.pageResources} />
}
