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
import { SlicesMapContext, SlicesResultsContext } from "./slice"
import { HtmlAttributeCollectorContext, type HtmlAttributeCollector } from "./head-tags"
import { grabMatchParams, stripPrefix, type PageResources } from "./loader"
import { wrapElement, type createApiRunner } from "./api-runner"
import { PartytownContext, type PartytownContextValue } from "./script"

export type ApiRunner = ReturnType<typeof createApiRunner>

/** The browser/SSR plugin API runner of the current render (used by the public PageRenderer). */
export const ApiRunnerContext = createContext<ApiRunner | null>(null)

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
const NO_PARTYTOWN: PartytownContextValue = {}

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
  const isErrorPage = page.path === "/404.html" || page.path === "/500.html"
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
  return wrapElement(runner, "wrapPageElement", element, { props })
}

/**
 * React 19 native Head support: the page's `Head` export is rendered inside the app tree.
 * `<title>`, `<meta>` and `<link>` are hoisted into `<head>` by React itself (during SSR the
 * hoisted preamble is moved into the document head, during hydration React adopts it).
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
  /** SSR: collects off-main-thread (Partytown) scripts */
  partytown?: PartytownContextValue
  /** called after every commit with a changed location (client only) */
  onCommit?: (location: HistoryLocation, pageResources: PageResources) => void
  onBeforePaint?: (location: HistoryLocation) => void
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

  const basePath = __BASE_PATH__ || "/"
  const inner = (
    <LocationContext.Provider value={{ location, navigate: nav }}>
      <BaseContext.Provider value={{ baseuri: basePath, basepath: basePath }}>
        <div style={{ outline: "none" }} tabIndex={-1} id="gatsby-focus-wrapper">
          <PageRenderer
            location={location}
            pageResources={pageResources}
            runner={runner}
            nav={nav}
          />
        </div>
        <RouteAnnouncer location={location} />
        <HeadRenderer location={location} pageResources={pageResources} />
      </BaseContext.Provider>
    </LocationContext.Provider>
  )
  const wrapped: ReactNode = wrapElement(runner, "wrapRootElement", inner, {
    pathname: location.pathname,
  })
  return (
    <ApiRunnerContext.Provider value={runner}>
      <StaticQueryContext.Provider value={props.staticQueryResults ?? {}}>
        <StaticQueryUsageContext.Provider value={props.staticQueryUsage ?? null}>
          <HtmlAttributeCollectorContext.Provider value={props.htmlAttributes ?? null}>
            <PartytownContext.Provider value={props.partytown ?? NO_PARTYTOWN}>
              <SlicesMapContext.Provider value={pageResources.slicesMap}>
                <SlicesResultsContext.Provider value={pageResources.slices}>
                  {wrapped}
                </SlicesResultsContext.Provider>
              </SlicesMapContext.Provider>
            </PartytownContext.Provider>
          </HtmlAttributeCollectorContext.Provider>
        </StaticQueryUsageContext.Provider>
      </StaticQueryContext.Provider>
    </ApiRunnerContext.Provider>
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
