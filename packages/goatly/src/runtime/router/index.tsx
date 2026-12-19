/**
 * @reach/router compatible API (Gatsby re-exports/aliases `@reach/router` and
 * `@gatsbyjs/reach-router`). Implemented on top of goatly's history so the
 * page router, `Link` and user-land `<Router>`s share the same location.
 */
import {
  Children,
  cloneElement,
  createContext,
  createElement,
  forwardRef,
  isValidElement,
  useContext,
  useEffect,
  useState,
  type ReactElement,
  type ReactNode,
} from "react"
import type * as React from "react"
import {
  createHistory,
  createMemorySource,
  getLocation,
  globalHistory,
  type HistoryLocation,
  type NavigateOptions,
} from "./history"
import { match, pick, resolve, insertParams } from "./utils"

export { createHistory, createMemorySource, globalHistory, match, pick, resolve, insertParams }
export { getLocation }
export type { HistoryLocation, NavigateOptions }
export type WindowLocation<S = unknown> = HistoryLocation & { state: S }

export type NavigateFn = (to: string | number, options?: NavigateOptions) => Promise<void>

export interface LocationContextValue {
  location: HistoryLocation
  navigate: NavigateFn
}

let navigateImpl: NavigateFn = (to, options) => globalHistory.navigate(to, options)

/** Lets the Gatsby runtime route navigations through its loader (`window.___navigate`). */
export function setNavigateImplementation(fn: NavigateFn) {
  navigateImpl = fn
}

export const navigate: NavigateFn = (to, options) => navigateImpl(to, options)

let ambientLocation: (() => HistoryLocation | undefined) | undefined

/**
 * The location of components outside of a `LocationProvider`, read when they render (default: the
 * history's location). goatly's own app always renders inside a provider. A host that renders
 * components of the site itself (e.g. as islands of its pages, see @goatly/astro) sets it: on the
 * server the URL of the request being rendered, in the browser the document's.
 */
export function setAmbientLocation(fn: (() => HistoryLocation | undefined) | undefined) {
  ambientLocation = fn
}

export const LocationContext = createContext<LocationContextValue>({
  get location() {
    return ambientLocation?.() ?? globalHistory.location
  },
  navigate,
})
LocationContext.displayName = "Location"

export const BaseContext = createContext<{
  baseuri: string
  basepath: string
  navigate?: NavigateFn
}>({
  baseuri: "/",
  basepath: "/",
})
BaseContext.displayName = "Base"

export function LocationProvider({
  history = globalHistory,
  children,
}: {
  history?: ReturnType<typeof createHistory>
  children?: ReactNode | ((ctx: LocationContextValue) => ReactNode)
}) {
  const [location, setLocation] = useState(history.location)
  useEffect(() => history.listen(() => setLocation(history.location)), [history])
  useEffect(() => {
    history._onTransitionComplete()
  })
  const value: LocationContextValue = {
    location,
    navigate: history === globalHistory ? navigate : (to, opts) => history.navigate(to, opts),
  }
  return (
    <LocationContext.Provider value={value}>
      {typeof children === "function"
        ? (children as (ctx: LocationContextValue) => ReactNode)(value)
        : children}
    </LocationContext.Provider>
  )
}

export function Location({ children }: { children: (ctx: LocationContextValue) => ReactNode }) {
  const ctx = useContext(LocationContext)
  return <>{children(ctx)}</>
}

/**
 * The location of `url` (a path) on the server. The href is absolute, so that
 * `new URL(location.href)` and `new URL(relative, location.href)` work as in the browser. The
 * server does not know the site's origin: the href has a placeholder origin, and `origin` and
 * the host fields stay empty, so that URLs made from them stay relative in the HTML.
 */
export function serverLocation(url: string): HistoryLocation {
  const searchIndex = url.indexOf("?")
  const searchExists = searchIndex > -1
  return {
    pathname: searchExists ? url.substring(0, searchIndex) : url,
    search: searchExists ? url.substring(searchIndex) : "",
    hash: "",
    href: `http://localhost${url}`,
    origin: "",
    protocol: "",
    host: "",
    hostname: "",
    port: "",
    state: null,
    key: "initial",
  }
}

export function ServerLocation({ url, children }: { url: string; children?: ReactNode }) {
  const location = serverLocation(url)
  return (
    <LocationContext.Provider
      value={{
        location,
        navigate: () => {
          throw new Error("You can't call navigate on the server.")
        },
      }}
    >
      {children}
    </LocationContext.Provider>
  )
}

const stripSlashes = (str: string) => str.replace(/(^\/+|\/+$)/g, "")

function createRoute(basepath: string) {
  return (element: ReactElement<any>) => {
    if (!element) return null
    const props = element.props ?? {}
    if (element.type === Redirect || (element.type as any)?.__isRedirect) {
      const from = props.from as string
      return {
        value: element,
        default: false,
        path:
          from === "/"
            ? basepath
            : `${stripSlashes(basepath)}/${stripSlashes(from ?? "")}`.replace(/^\/?/, "/"),
      }
    }
    if (props.default) return { value: element, default: true, path: basepath }
    const elementPath = props.path as string | undefined
    if (elementPath === undefined) return null
    const path =
      elementPath === "/"
        ? basepath
        : `${stripSlashes(basepath)}/${stripSlashes(elementPath)}`.replace(/\/$/, "")
    return { value: element, default: false, path: path.startsWith("/") ? path : `/${path}` }
  }
}

export interface RouterProps {
  basepath?: string
  primary?: boolean
  location?: HistoryLocation
  component?: any
  children?: ReactNode
  [key: string]: unknown
}

export function Router(props: RouterProps) {
  const base = useContext(BaseContext)
  const locationCtx = useContext(LocationContext)
  const {
    children,
    basepath = base.basepath,
    location = locationCtx.location,
    component = "div",
    primary: _primary,
    ...domProps
  } = props
  const routes = Children.toArray(children)
    .filter(isValidElement)
    .flatMap((el: any) =>
      el.type === Fragment ? Children.toArray(el.props.children).filter(isValidElement) : [el],
    )
    .map(createRoute(basepath))
    .filter(Boolean) as Array<{ value: ReactElement<any>; default: boolean; path: string }>
  const matched = pick(routes, location.pathname)
  if (!matched) return null
  const { route, params, uri } = matched
  const element = route.value
  if (element.type === Redirect || (element.type as any)?.__isRedirect) {
    const to = insertParams((element.props as any).to, params)
    return <Redirect to={to} noThrow={(element.props as any).noThrow} />
  }
  const nested = (element.props as any).children
  const routeBase = route.default ? basepath : uri
  const clone = cloneElement(
    element,
    {
      ...params,
      uri,
      location,
      navigate: (to: string | number, options?: NavigateOptions) =>
        locationCtx.navigate(typeof to === "string" ? resolve(to, uri) : to, options),
    } as any,
    nested ? (
      <Router location={location} basepath={routeBase}>
        {nested}
      </Router>
    ) : undefined,
  )
  const inner = (
    <BaseContext.Provider value={{ baseuri: uri, basepath: routeBase }}>
      {clone}
    </BaseContext.Provider>
  )
  if (component === Fragment || component === null) return inner
  return createElement(component, domProps, inner)
}

import { Fragment } from "react"

export function useLocation() {
  return useContext(LocationContext).location
}

export function useNavigate(): NavigateFn {
  return useContext(LocationContext).navigate
}

export function useParams(): Record<string, string> | null {
  const { basepath } = useContext(BaseContext)
  const location = useLocation()
  const result = match(basepath, location.pathname)
  return result ? result.params : null
}

export function useMatch(path: string) {
  const { baseuri } = useContext(BaseContext)
  const location = useLocation()
  const resolvedPath = resolve(path, baseuri)
  const result = match(resolvedPath, location.pathname)
  return result ? { ...result.params, uri: result.uri, path } : null
}

export function Match({
  path,
  children,
}: {
  path: string
  children: (props: { navigate: NavigateFn; location: HistoryLocation; match: any }) => ReactNode
}) {
  const { baseuri } = useContext(BaseContext)
  const { location, navigate: nav } = useContext(LocationContext)
  const resolvedPath = resolve(path, baseuri)
  const result = match(resolvedPath, location.pathname)
  return (
    <>
      {children({
        navigate: nav,
        location,
        match: result ? { ...result.params, uri: result.uri, path } : null,
      })}
    </>
  )
}

class RedirectRequest {
  uri: string
  constructor(uri: string) {
    this.uri = uri
  }
}

export function isRedirect(o: unknown): o is RedirectRequest {
  return o instanceof RedirectRequest
}

export function redirectTo(to: string): never {
  throw new RedirectRequest(to)
}

export function Redirect({
  to,
  noThrow,
  state,
  replace = true,
}: {
  to: string
  from?: string
  noThrow?: boolean
  state?: unknown
  replace?: boolean
}) {
  const { baseuri } = useContext(BaseContext)
  const { navigate: nav } = useContext(LocationContext)
  useEffect(() => {
    Promise.resolve().then(() => nav(resolve(to, baseuri), { replace, state }))
  }, [])
  if (typeof window === "undefined" && !noThrow) redirectTo(resolve(to, baseuri))
  return null
}
;(Redirect as any).__isRedirect = true

export type ReachLinkProps = Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, "href"> & {
  to: string
  state?: unknown
  replace?: boolean
  getProps?: (props: {
    isCurrent: boolean
    isPartiallyCurrent: boolean
    href: string
    location: HistoryLocation
  }) => Record<string, unknown> | undefined | null
  innerRef?: any
  children?: ReactNode
}

function shouldNavigate(event: any) {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !(event.metaKey || event.altKey || event.ctrlKey || event.shiftKey)
  )
}

export const Link = forwardRef<HTMLAnchorElement, ReachLinkProps>(function Link(props, ref) {
  const { innerRef, to, state, replace, getProps = () => undefined, ...anchorProps } = props
  const { baseuri } = useContext(BaseContext)
  const { location, navigate: nav } = useContext(LocationContext)
  const href = resolve(to, baseuri)
  const encodedHref = encodeURI(href)
  const isCurrent = location.pathname === encodedHref
  const isPartiallyCurrent = location.pathname.startsWith(encodedHref)
  return (
    <a
      ref={(ref as any) || innerRef}
      aria-current={isCurrent ? "page" : undefined}
      {...(anchorProps as any)}
      {...getProps({ isCurrent, isPartiallyCurrent, href, location })}
      href={href}
      onClick={(event) => {
        ;(anchorProps.onClick as any)?.(event)
        if (shouldNavigate(event)) {
          event.preventDefault()
          let shouldReplace = replace
          if (typeof replace !== "boolean" && isCurrent) {
            const { key: _k, ...restState } = { ...location.state }
            shouldReplace = JSON.stringify(restState) === JSON.stringify(state ?? {})
          }
          nav(href, { state, replace: shouldReplace })
        }
      }}
    />
  )
})
