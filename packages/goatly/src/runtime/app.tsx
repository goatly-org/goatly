import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react"
import {
  BaseContext,
  LocationContext,
  navigate as routerNavigate,
  type HistoryLocation,
  type NavigateFn,
} from "./router"
import { StaticQueryUsageContext } from "./static-query"
import { HtmlAttributeCollectorContext, type HtmlAttributeCollector } from "./head-tags"
import { grabMatchParams, isNotFoundPagePath, stripPrefix, type PageResources } from "./loader"
import { ApiRunnerContext, wrapElement, type ApiRunner } from "./api-runner"
import { headMode } from "./renderer-shared"
import { HeadPortal } from "./head-sync"

export { ApiRunnerContext, type ApiRunner } from "./api-runner"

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

/**
 * The page's `path` prop – also its key, like Gatsby's: pages that share a component (a template, a
 * collection route) mount it anew instead of keeping the previous page's state. (Not a client-only
 * route's URLs: they share the page's matchPath.)
 */
export function pagePath(location: HistoryLocation, pageResources: PageResources): string {
  const { page } = pageResources
  // a 404 page (also a section's, see notFoundPages) shows the URL it was served for
  const isErrorPage =
    !!pageResources.notFound || isNotFoundPagePath(page.path) || page.path === "/500.html"
  return encodeURI(
    isErrorPage ? stripPrefix(location.pathname, __BASE_PATH__) : page.matchPath || page.path,
  )
}

function pageProps(location: HistoryLocation, pageResources: PageResources, nav: NavigateFn) {
  const { page, json } = pageResources
  const params = {
    ...grabMatchParams(location.pathname, page.matchPath),
    ...json?.pageContext?.__params,
  }
  return {
    path: pagePath(location, pageResources),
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
  pageKey,
  runner,
  nav,
}: {
  location: HistoryLocation
  pageResources: PageResources
  pageKey?: string
  runner: ApiRunner
  nav: NavigateFn
}) {
  const props = pageProps(location, pageResources, nav)
  // keyed by its path (see pagePath; wrapPageElement – e.g. a layout – is not remounted)
  const key = pageKey ?? props.path
  const element = createElement(pageResources.component, { ...props, key } as any)
  return wrapElement(runner, "wrapPageElement", element, { props })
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

/**
 * What one server render collects, created once per page by `renderPage` and passed to `Root` and
 * (portal head mode) `HeadRoot` alike, so the Head export's static queries and `<html>`/`<body>`
 * attributes are never lost. Each field is a feature's own collector, written through its context
 * (static-query, head-tags). Not passed in the browser.
 */
export interface SsrSinks {
  staticQueryUsage: Set<string>
  htmlAttributes: HtmlAttributeCollector
}

export interface AppRootProps {
  location: HistoryLocation
  pageResources: PageResources
  runner: ApiRunner
  navigate?: NavigateFn
  /** server only: the render's collectors */
  ssr?: SsrSinks | null
  /**
   * `pathname` passed to `wrapRootElement` (default: the location). SSR passes the page path, like
   * Gatsby: plugins key per-page state by it across `wrapRootElement` and `onRenderBody` (e.g.
   * gatsby-plugin-styled-components' style sheet), which would otherwise miss for matchPath pages.
   * `null`: no `pathname` (the Head render of portal head mode, after `onRenderBody`, like Gatsby:
   * plugins that free per-page state in `onRenderBody` would keep it for every page otherwise).
   */
  wrapRootPathname?: string | null
  /**
   * The page element's key instead of its path (client only): a hydration with another location
   * than the real one (see `startClient`) keeps the page mounted when it switches to the real one.
   */
  pageKey?: string
  /**
   * Called after the effects of every commit with a changed location, outside `wrapRootElement`,
   * once the body has run those of the new location too (client only, see `CommitGate`).
   */
  onCommit?: (location: HistoryLocation, pageResources: PageResources) => void
  /**
   * Called inside `wrapRootElement` once the body has rendered a changed location: in the commit of
   * the new page, after its layout effects and before its effects, where Gatsby's `RouteUpdates`
   * calls `onRouteUpdate` (client only; read on the first render).
   */
  onRouteRendered?: (location: HistoryLocation) => void
}

/** What changes on navigation – the only per-navigation context value. */
interface RouteState {
  location: HistoryLocation
  pageResources: PageResources
  navigate: NavigateFn
  pageKey?: string
}

/** The current `RouteState`, read below `wrapRootElement` (see `useAppContexts`). */
const RouteStateContext = createContext<RouteState | null>(null)

type AppBody = ComponentType<RouteState>

const basePath = (typeof __BASE_PATH__ !== "undefined" && __BASE_PATH__) || "/"
const ROOT_BASE = Object.freeze({ baseuri: basePath, basepath: basePath })

/**
 * Holds `AppRoot`'s `onCommit` until the body has run the effects of the route it is for.
 *
 * With react-dom, the body (a context consumer below `wrapRootElement`) commits with `AppRoot`, so
 * its effects have run when `AppRoot`'s run, and the callback runs right away. A renderer that
 * re-renders context consumers in a later pass (Preact) runs `AppRoot`'s effects before those of
 * the new page: without the gate, the focus would move to the new page – and the transition end –
 * before its effects ran. While the body is not mounted (a `wrapRootElement` that renders it
 * later), the callback runs right away.
 */
class CommitGate {
  private committed: RouteState | null = null
  private readonly pending: Array<() => void> = []

  /** Runs `callback` once the body has run the effects of `route`: now if it has, or if it is not mounted. */
  run(route: RouteState, callback: () => void) {
    if (this.committed === null || this.committed === route) callback()
    else this.pending.push(callback)
  }

  /** The body ran the effects of `route` (`null`: it unmounted). */
  bodyCommitted(route: RouteState | null) {
    this.committed = route
    // it renders the current route: every callback held is for this route or an earlier one
    for (const callback of this.pending.splice(0)) callback()
  }
}

/**
 * The element passed to `wrapRootElement`: the location contexts around the body. It reads the
 * route state from context, so the element itself never changes and `wrapRootElement` runs once
 * per root, like Gatsby – a store or client created in it survives navigations.
 *
 * Like Gatsby's `RouteUpdates` (componentDidMount/componentDidUpdate, inside `wrapRootElement`), it
 * reports a rendered location from a layout effect: after the layout effects of the new page, before
 * its effects. A renderer that re-renders context consumers in a later pass than the root (Preact)
 * renders the page in the same pass as this component, so it reports the location once the new
 * page is in the document too. It also tells `AppRoot`'s gate when the effects of the page ran.
 */
function LocationContexts({
  body: Body,
  onRendered,
  gate,
}: {
  body: AppBody
  onRendered?: (location: HistoryLocation) => void
  gate: CommitGate | null
}) {
  const route = useContext(RouteStateContext)!
  const { location, navigate, pageResources } = route
  // only a new location re-renders location consumers (not a page data refresh)
  const locationValue = useMemo(() => ({ location, navigate }), [location, navigate])
  useIsoLayoutEffect(() => {
    onRendered?.(location)
  }, [location.key, location.pathname, location.search, location.hash, pageResources])
  // (after the body's effects: these run after those of its components)
  useEffect(() => gate?.bodyCommitted(route), [gate, route])
  useEffect(() => () => gate?.bodyCommitted(null), [gate])
  return (
    <LocationContext.Provider value={locationValue}>
      <BaseContext.Provider value={ROOT_BASE}>
        <Body {...route} />
      </BaseContext.Provider>
    </LocationContext.Provider>
  )
}

/**
 * The SSR collectors' providers, always rendered (null values in the browser), so the server and
 * hydration trees have the same shape. A new collector: a field in `SsrSinks` and a provider here.
 */
function SsrSinksProvider({ sinks, children }: { sinks?: SsrSinks | null; children: ReactNode }) {
  return (
    <StaticQueryUsageContext.Provider value={sinks?.staticQueryUsage ?? null}>
      <HtmlAttributeCollectorContext.Provider value={sinks?.htmlAttributes ?? null}>
        {children}
      </HtmlAttributeCollectorContext.Provider>
    </StaticQueryUsageContext.Provider>
  )
}

/**
 * Everything around the body: the runner and SSR collector contexts (constant per root), then
 * wrapRootElement around the location contexts. Shared by `AppRoot` and `HeadRoot`, so the Head
 * export gets the same contexts on the server (portal head mode: separate render) as in the
 * browser.
 *
 * `wrapRootElement` is called once, on the first render (a hook: call it unconditionally); later
 * renders (navigations) only update the route state context below it. Context values only change
 * when what they carry does: memoized consumers inside wrapRootElement are not re-rendered by a
 * navigation unless they read the location. (`StaticQueryContext` is not provided: its default
 * is stable, and a user's provider – also one around the root – takes effect.)
 */
function useAppContexts(props: AppRootProps, body: AppBody, gate: CommitGate | null = null) {
  const { location, pageResources, runner } = props
  const navigate = props.navigate ?? routerNavigate
  const [wrapped] = useState<ReactNode>(() =>
    wrapElement(
      runner,
      "wrapRootElement",
      createElement(LocationContexts, { body, onRendered: props.onRouteRendered, gate }),
      props.wrapRootPathname === null
        ? {}
        : { pathname: props.wrapRootPathname ?? location.pathname },
    ),
  )
  const { pageKey } = props
  const route = useMemo(
    () => ({ location, pageResources, navigate, pageKey }),
    [location, pageResources, navigate, pageKey],
  )
  const element = (
    <ApiRunnerContext.Provider value={runner}>
      <SsrSinksProvider sinks={props.ssr}>
        <RouteStateContext.Provider value={route}>{wrapped}</RouteStateContext.Provider>
      </SsrSinksProvider>
    </ApiRunnerContext.Provider>
  )
  return { element, route }
}

/** The page, route announcer and Head – rendered inside `wrapRootElement`. */
function PageBody({ location, pageResources, navigate, pageKey }: RouteState) {
  const runner = useContext(ApiRunnerContext)!
  const head = <HeadRenderer location={location} pageResources={pageResources} />
  return (
    <>
      <div style={{ outline: "none" }} tabIndex={-1} id="gatsby-focus-wrapper">
        <PageRenderer
          location={location}
          pageResources={pageResources}
          pageKey={pageKey}
          runner={runner}
          nav={navigate}
        />
      </div>
      <RouteAnnouncer location={location} />
      {/* one child in both branches: the tree shape (and useId) does not depend on the branch */}
      {headMode === "portal" ? <HeadPortal>{head}</HeadPortal> : head}
    </>
  )
}

function HeadBody({ location, pageResources }: RouteState) {
  return <HeadRenderer location={location} pageResources={pageResources} />
}

/**
 * The application tree. Used *identically* for SSR (build & develop) and for hydration,
 * so `React.useId()` and any other tree-position based logic produce matching results.
 */
export function AppRoot(props: AppRootProps) {
  const { location, pageResources, onCommit } = props
  const [gate] = useState(() => new CommitGate())
  const { element, route } = useAppContexts(props, PageBody, gate)
  // here, outside wrapRootElement: this runs after the effects of its components (and after the
  // body has run those of the route, see CommitGate)
  useEffect(() => {
    gate.run(route, () => onCommit?.(location, pageResources))
  }, [location.key, location.pathname, location.search, location.hash, pageResources])
  return element
}

/** Portal head mode SSR: the Head export alone, with the same contexts (incl. wrapRootElement) as in `AppRoot`. */
export function HeadRoot(props: AppRootProps) {
  return useAppContexts(props, HeadBody).element
}

export interface RootState {
  location: HistoryLocation
  pageResources: PageResources
  /** see `AppRootProps.pageKey` */
  pageKey?: string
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
  return (
    <AppRoot
      {...rest}
      location={state.location}
      pageResources={state.pageResources}
      pageKey={state.pageKey}
    />
  )
}
