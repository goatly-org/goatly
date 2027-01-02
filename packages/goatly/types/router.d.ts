import type * as React from "react"

export interface HistoryLocation {
  pathname: string
  search: string
  hash: string
  href: string
  origin: string
  protocol: string
  host: string
  hostname: string
  port: string
  state: unknown
  key: string
}
export type WindowLocation<S = unknown> = HistoryLocation & { state: S }
export interface NavigateOptions<TState = unknown> {
  state?: TState
  replace?: boolean
  /**
   * goatly: run the navigation in a view transition (`document.startViewTransition`): `true`
   * (also when gatsby-config's `viewTransitions` is off), `false` (never) or `{ types }` (with these
   * view transition types). Default: gatsby-config's `viewTransitions`, for a navigation to
   * another page. Only for the site's history (`navigate`, `useNavigate()`, `<Link>`).
   */
  viewTransition?: boolean | { types?: string[] }
}
export type NavigateFn = (to: string | number, options?: NavigateOptions) => Promise<void>

export interface RouteComponentProps<TParams = {}> {
  path?: string
  default?: boolean
  location?: WindowLocation
  navigate?: NavigateFn
  uri?: string
}

export declare function Router(
  props: React.PropsWithChildren<{
    basepath?: string
    primary?: boolean
    location?: WindowLocation
    component?: any
    [key: string]: unknown
  }>,
): React.ReactElement | null
export declare function Link<TState = unknown>(
  props: React.AnchorHTMLAttributes<HTMLAnchorElement> & {
    to: string
    state?: TState
    replace?: boolean
    getProps?: (props: {
      isCurrent: boolean
      isPartiallyCurrent: boolean
      href: string
      location: WindowLocation
    }) => object | undefined
    innerRef?: React.Ref<HTMLAnchorElement>
  },
): React.ReactElement
export declare function Location(props: {
  children: (ctx: { location: WindowLocation; navigate: NavigateFn }) => React.ReactNode
}): React.ReactElement
export declare function LocationProvider(
  props: React.PropsWithChildren<{ history?: unknown }>,
): React.ReactElement
export declare function ServerLocation(
  props: React.PropsWithChildren<{ url: string }>,
): React.ReactElement
export declare function Redirect(props: {
  from?: string
  to: string
  noThrow?: boolean
  state?: unknown
  replace?: boolean
}): null
export declare function Match(props: {
  path: string
  children: (props: {
    navigate: NavigateFn
    location: WindowLocation
    match: (Record<string, string> & { uri: string; path: string }) | null
  }) => React.ReactNode
}): React.ReactElement
export declare const navigate: NavigateFn
export declare function useLocation(): WindowLocation
export declare function useNavigate(): NavigateFn
export declare function useParams(): Record<string, string> | null
export declare function useMatch(
  path: string,
): (Record<string, string> & { uri: string; path: string }) | null
export declare function isRedirect(o: unknown): boolean
export declare function redirectTo(to: string): never
export declare const globalHistory: {
  location: WindowLocation
  navigate: NavigateFn
  listen(listener: (e: { location: WindowLocation; action: string }) => void): () => void
}
export declare function createHistory(source: unknown): typeof globalHistory
export declare function createMemorySource(initialPath?: string): unknown
export declare function match(
  path: string,
  uri: string,
): { route: { path: string }; params: Record<string, string>; uri: string } | null
export declare const LocationContext: React.Context<{
  location: WindowLocation
  navigate: NavigateFn
}>
export declare const BaseContext: React.Context<{ baseuri: string; basepath: string }>
