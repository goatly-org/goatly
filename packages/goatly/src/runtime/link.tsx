import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type AnchorHTMLAttributes,
  type ComponentType,
  type CSSProperties,
  type ElementType,
  type FocusEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type Ref,
} from "react"
import { LocationContext, resolve } from "./router"
import type { HistoryLocation, NavigateOptions } from "./router/history"
import type { ViewTransitionOption } from "./view-transitions"

const SCHEME = /^[a-zA-Z][a-zA-Z\d+\-.]*?:/

export function parsePath(path?: string) {
  let pathname = path || "/"
  let search = ""
  let hash = ""
  const hashIndex = pathname.indexOf("#")
  if (hashIndex !== -1) {
    hash = pathname.slice(hashIndex)
    pathname = pathname.slice(0, hashIndex)
  }
  const searchIndex = pathname.indexOf("?")
  if (searchIndex !== -1) {
    search = pathname.slice(searchIndex)
    pathname = pathname.slice(0, searchIndex)
  }
  return { pathname, search: search === "?" ? "" : search, hash: hash === "#" ? "" : hash }
}

const isLocalLink = (path: unknown): boolean | undefined =>
  typeof path === "string" ? !SCHEME.test(path) : undefined
const getGlobalBasePrefix = () => (typeof __BASE_PATH__ !== "undefined" ? __BASE_PATH__ : undefined)
const getGlobalPathPrefix = () =>
  typeof __PATH_PREFIX__ !== "undefined" ? __PATH_PREFIX__ : undefined
const getGlobalTrailingSlash = () =>
  typeof __TRAILING_SLASH__ !== "undefined" ? __TRAILING_SLASH__ : undefined
/** gatsby-config `prefetch` (default: "viewport", like Gatsby) */
const getGlobalPrefetch = (): "viewport" | "intent" | false =>
  typeof __PREFETCH__ !== "undefined" ? __PREFETCH__ : "viewport"

/** how long the pointer has to stay on a link before the page is loaded */
export const HOVER_DELAY_MS = 50

// One IntersectionObserver for all links
let observer: IntersectionObserver | undefined
const observed = new Map<Element, (visible: boolean) => void>()

function observeVisibility(el: Element, onChange: (visible: boolean) => void): () => void {
  observer ??= new IntersectionObserver((entries) => {
    for (const entry of entries)
      observed.get(entry.target)?.(entry.isIntersecting || entry.intersectionRatio > 0)
  })
  observed.set(el, onChange)
  observer.observe(el)
  return () => {
    if (observed.get(el) !== onChange) return
    observed.delete(el)
    observer?.unobserve(el)
    if (observed.size === 0) {
      observer?.disconnect()
      observer = undefined
    }
  }
}

export function withPrefix(
  path: string,
  prefix: string | undefined = getGlobalBasePrefix(),
): string {
  if (!isLocalLink(path)) return path
  if (path.startsWith("./") || path.startsWith("../")) return path
  const base = prefix ?? getGlobalPathPrefix() ?? "/"
  return `${base?.endsWith("/") ? base.slice(0, -1) : base}${path.startsWith("/") ? path : `/${path}`}`
}

export function withAssetPrefix(path: string): string {
  return withPrefix(path, getGlobalPathPrefix())
}

/**
 * Paths of files keep their name, whatever the `trailingSlash` option: `/docs/intro.html`, not
 * `/docs/intro.html/`. The same suffixes as Gatsby's `applyTrailingSlashOption` (gatsby-page-utils),
 * and createPage keeps such a page path as it is too, so the link is the page's path.
 */
const FILE_SUFFIXES = [".html", ".json", ".js", ".map", ".txt", ".xml", ".pdf"]

function applyTrailingSlashOption(input: string, option: string = "always"): string {
  if (input === "/") return input
  if (FILE_SUFFIXES.some((suffix) => input.endsWith(suffix))) return input
  const hasTrailingSlash = input.endsWith("/")
  if (option === "always") return hasTrailingSlash ? input : `${input}/`
  if (option === "never") return hasTrailingSlash ? input.slice(0, -1) : input
  return input
}

function applyTrailingSlashOptionOnPathnameOnly(path: string, option: string) {
  const { pathname, search, hash } = parsePath(path)
  return `${applyTrailingSlashOption(pathname, option)}${search}${hash}`
}

const isAbsolutePath = (path?: string) => path?.startsWith("/")

export function rewriteLinkPath(path: string | number, relativeTo: string): string | number {
  if (typeof path === "number") return path
  if (!isLocalLink(path)) return path
  const option = getGlobalTrailingSlash()
  if (isAbsolutePath(path)) {
    const prefixed = withPrefix(path)
    return option === "always" || option === "never"
      ? applyTrailingSlashOptionOnPathnameOnly(prefixed, option)
      : prefixed
  }
  const absolute = resolve(path, relativeTo)
  return option === "always" || option === "never"
    ? applyTrailingSlashOptionOnPathnameOnly(absolute, option)
    : absolute
}

declare global {
  interface Window {
    ___navigate?: (to: string | number, options?: NavigateOptions) => void
    ___loader?: any
  }
}

/**
 * When a link prefetches its page (default: gatsby-config `prefetch`):
 * - `"viewport"` / `true` (default, like Gatsby): once the link is visible, and on intent (hover,
 *   focus, touch)
 * - `"intent"`: only on intent
 * - `false`: never
 */
export type LinkPrefetch = boolean | "viewport" | "intent"

/** What a link knows about its target and the current location */
export interface LinkState {
  /** The final `href` (path prefix and `trailingSlash` applied, relative paths resolved) */
  href: string
  /** The link points to the current page */
  isCurrent: boolean
  /** The current page's path starts with the link's path */
  isPartiallyCurrent: boolean
  /** `isCurrent`, or `isPartiallyCurrent` with `partiallyActive` */
  isActive: boolean
  /** `to` has a scheme (`https:`, `mailto:`, …): rendered as a plain link, no client navigation */
  isExternal: boolean
  location: HistoryLocation
}

export interface UseLinkOptions<TState = any> {
  to: string
  state?: TState
  replace?: boolean
  partiallyActive?: boolean
  prefetch?: LinkPrefetch
  /** Run the navigation in a view transition (default: the `LinkProvider`'s or gatsby-config's `viewTransitions`) */
  viewTransition?: ViewTransitionOption
  /** Links with a `target` are left to the browser */
  target?: string
  onClick?: (event: MouseEvent<any>) => void
  onMouseEnter?: (event: MouseEvent<any>) => void
  onMouseLeave?: (event: MouseEvent<any>) => void
  onFocus?: (event: FocusEvent<any>) => void
  onPointerDown?: (event: PointerEvent<any>) => void
}

/** Props to spread on the element that renders the link (an `<a>` or a component that renders one) */
export interface LinkElementProps {
  href: string
  ref: (element: HTMLElement | null) => void
  onClick: (event: MouseEvent<any>) => void
  onMouseEnter: (event: MouseEvent<any>) => void
  onMouseLeave: (event: MouseEvent<any>) => void
  onFocus: (event: FocusEvent<any>) => void
  onPointerDown: (event: PointerEvent<any>) => void
  "aria-current"?: "page"
}

export interface UseLinkResult extends LinkState {
  linkProps: LinkElementProps
}

export interface GatsbyLinkProps<TState = any> extends Omit<
  AnchorHTMLAttributes<HTMLAnchorElement>,
  "href"
> {
  to: string
  activeClassName?: string
  activeStyle?: CSSProperties
  partiallyActive?: boolean
  replace?: boolean
  state?: TState
  /** When the linked page is prefetched (default: the `LinkProvider`'s or gatsby-config's `prefetch`) */
  prefetch?: LinkPrefetch
  /** Run the navigation in a view transition (default: the `LinkProvider`'s or gatsby-config's `viewTransitions`) */
  viewTransition?: ViewTransitionOption
  /** The element or component to render instead of `<a>`; it gets `href`, `onClick`, `ref`, … */
  as?: ElementType
  getProps?: (props: {
    isCurrent: boolean
    isPartiallyCurrent: boolean
    href: string
    location: any
  }) => Record<string, unknown> | undefined | null
  innerRef?: Ref<HTMLAnchorElement>
  children?: ReactNode
}

export interface LinkConfig {
  /**
   * Renders every `<Link>` below the provider instead of the built-in one, also those of plugins and
   * themes. It gets the `<Link>`'s props (and its `ref`). A `<Link>` that it renders itself is the
   * built-in one, so it can wrap it: `(props) => <Link {...props} className="link" />`.
   */
  component?: ComponentType<any>
  /** Default `prefetch` of the links (instead of gatsby-config's `prefetch`) */
  prefetch?: LinkPrefetch
  /** Default `viewTransition` of the links (instead of gatsby-config's `viewTransitions`) */
  viewTransition?: ViewTransitionOption
  /** Default `activeClassName` of the links */
  activeClassName?: string
  /** Default `activeStyle` of the links */
  activeStyle?: CSSProperties
  /** Default `partiallyActive` of the links */
  partiallyActive?: boolean
}

const LinkConfigContext = createContext<LinkConfig>({})
LinkConfigContext.displayName = "LinkConfig"
/** The `LinkProvider` component being rendered: a `<Link>` inside it renders the built-in link */
const RenderingOverrideContext = createContext<ComponentType<any> | undefined>(undefined)

/**
 * Configures the `<Link>`s (and `useLink`s) below it: defaults for their props, or a `component`
 * that replaces them. Nested providers override the values they set. Put it in `wrapRootElement`
 * to configure every link of the site.
 */
export function LinkProvider({
  children,
  component,
  prefetch,
  viewTransition,
  activeClassName,
  activeStyle,
  partiallyActive,
}: LinkConfig & { children?: ReactNode }) {
  const parent = useContext(LinkConfigContext)
  const value = useMemo(() => {
    const merged: LinkConfig = { ...parent }
    const own: LinkConfig = {
      component,
      prefetch,
      viewTransition,
      activeClassName,
      activeStyle,
      partiallyActive,
    }
    for (const [key, v] of Object.entries(own)) if (v !== undefined) (merged as any)[key] = v
    return merged
  }, [parent, component, prefetch, viewTransition, activeClassName, activeStyle, partiallyActive])
  return <LinkConfigContext.Provider value={value}>{children}</LinkConfigContext.Provider>
}

/** The configuration of the closest `LinkProvider`s (`{}` without one) */
export function useLinkConfig(): LinkConfig {
  return useContext(LinkConfigContext)
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (typeof ref === "function") ref(value)
  else if (ref) (ref as { current: T | null }).current = value
}

const isPlainLeftClick = (e: MouseEvent<any>) =>
  e.button === 0 && !e.defaultPrevented && !e.metaKey && !e.altKey && !e.ctrlKey && !e.shiftKey

/**
 * The behavior of Gatsby's `<Link>` without its markup: path prefixing, `trailingSlash`, relative
 * paths, active state, prefetching and client-side navigation. Spread `linkProps` on any element or
 * component that renders an `<a>`. Its `ref` is needed for `"viewport"` prefetching only.
 */
export function useLink<TState = any>(
  options: UseLinkOptions<TState>,
  ref?: Ref<any>,
): UseLinkResult {
  const config = useContext(LinkConfigContext)
  const { location } = useContext(LocationContext)
  const {
    to,
    state,
    replace,
    target,
    onClick,
    onMouseEnter,
    onMouseLeave,
    onFocus,
    onPointerDown,
  } = options
  const partiallyActive = options.partiallyActive ?? config.partiallyActive
  // (undefined: gatsby-config's viewTransitions decides, see client.tsx)
  const viewTransition = options.viewTransition ?? config.viewTransition
  const prefetchOption = options.prefetch ?? config.prefetch ?? getGlobalPrefetch()
  const prefetch = prefetchOption === true ? "viewport" : prefetchOption
  const href = rewriteLinkPath(to, location.pathname) as string
  const isExternal = !isLocalLink(href)
  const encodedHref = encodeURI(href)
  const isCurrent = !isExternal && location.pathname === encodedHref
  const isPartiallyCurrent = !isExternal && location.pathname.startsWith(encodedHref)
  const isActive = partiallyActive ? isPartiallyCurrent : isCurrent

  const elRef = useRef<HTMLElement | null>(null)
  const refProp = useCallback(
    (el: HTMLElement | null) => {
      elRef.current = el
      assignRef(ref, el)
    },
    [ref],
  )

  // prefetch when the link becomes visible
  useEffect(() => {
    const el = elRef.current
    if (
      prefetch !== "viewport" ||
      isExternal ||
      !el ||
      typeof window === "undefined" ||
      !("IntersectionObserver" in window)
    )
      return
    let queued: { abort(): void } | undefined
    const unobserve = observeVisibility(el, (visible) => {
      if (visible) {
        if (queued) return
        const current = window.location.pathname + window.location.search
        const { pathname, search } = parsePath(href)
        if (current !== pathname + search) queued = window.___loader?.enqueue(pathname + search)
      } else {
        queued?.abort()
        queued = undefined
      }
    })
    return () => {
      queued?.abort()
      unobserve()
    }
  }, [href, isExternal, prefetch])

  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(hoverTimer.current), [])

  /** hover, focus or touch: the user is likely to follow the link, so the page is loaded */
  const loadOnIntent = () => {
    clearTimeout(hoverTimer.current)
    if (prefetch === false || isExternal) return
    const { pathname, search } = parsePath(href)
    window.___loader?.hovering(pathname + search)
  }

  const linkProps: LinkElementProps = {
    href,
    ref: refProp,
    onMouseEnter(e) {
      onMouseEnter?.(e)
      if (prefetch === false || isExternal) return
      clearTimeout(hoverTimer.current)
      hoverTimer.current = setTimeout(loadOnIntent, HOVER_DELAY_MS)
    },
    onMouseLeave(e) {
      onMouseLeave?.(e)
      clearTimeout(hoverTimer.current)
    },
    onFocus(e) {
      onFocus?.(e)
      loadOnIntent()
    },
    onPointerDown(e) {
      onPointerDown?.(e)
      // (touch screens have no hover: the page loads while the finger is down)
      loadOnIntent()
    },
    onClick(e) {
      onClick?.(e)
      if (isExternal || target || !isPlainLeftClick(e)) return
      e.preventDefault()
      let shouldReplace = replace
      if (typeof replace !== "boolean" && isCurrent) shouldReplace = true
      window.___navigate?.(href, { state, replace: shouldReplace, viewTransition })
    },
  }
  if (isCurrent) linkProps["aria-current"] = "page"
  return { href, isCurrent, isPartiallyCurrent, isActive, isExternal, location, linkProps }
}

function BuiltinLink(props: GatsbyLinkProps & { forwardedRef?: Ref<HTMLAnchorElement> }) {
  const config = useContext(LinkConfigContext)
  const {
    to,
    getProps,
    onClick,
    onMouseEnter,
    onMouseLeave,
    onFocus,
    onPointerDown,
    activeClassName = config.activeClassName,
    activeStyle = config.activeStyle,
    innerRef,
    forwardedRef,
    partiallyActive,
    state,
    replace,
    prefetch,
    viewTransition,
    as: Component = "a",
    ...rest
  } = props
  const ref = useCallback(
    (el: HTMLAnchorElement | null) => {
      assignRef(innerRef, el)
      assignRef(forwardedRef, el)
    },
    [innerRef, forwardedRef],
  )
  const link = useLink(
    {
      to,
      state,
      replace,
      partiallyActive,
      prefetch,
      viewTransition,
      target: rest.target,
      onClick,
      onMouseEnter,
      onMouseLeave,
      onFocus,
      onPointerDown,
    },
    ref,
  )

  if (process.env.NODE_ENV !== "production" && link.isExternal) {
    console.warn(
      `External link ${to} was detected in a Link component. Use the Link component only for internal links. See: https://gatsby.dev/internal-links`,
    )
  }
  if (link.isExternal) return <Component {...rest} {...link.linkProps} />

  const { href, isCurrent, isPartiallyCurrent, isActive, location } = link
  const extra = getProps
    ? getProps({ isCurrent, isPartiallyCurrent, href, location })
    : isActive
      ? {
          className: [rest.className, activeClassName].filter(Boolean).join(" ") || undefined,
          // (no empty style object: Redact writes it as style="")
          style: rest.style || activeStyle ? { ...rest.style, ...activeStyle } : undefined,
        }
      : null
  const { "aria-current": ariaCurrent, ...handlers } = link.linkProps
  return <Component aria-current={ariaCurrent} {...rest} {...extra} {...handlers} />
}

export const Link = forwardRef<HTMLAnchorElement, GatsbyLinkProps>(function Link(props, ref) {
  const { component: Override } = useContext(LinkConfigContext)
  const rendering = useContext(RenderingOverrideContext)
  if (Override && Override !== rendering) {
    return (
      <RenderingOverrideContext.Provider value={Override}>
        <Override {...props} ref={ref} />
      </RenderingOverrideContext.Provider>
    )
  }
  return <BuiltinLink {...props} forwardedRef={ref} />
})

export function navigate(to: string | number, options?: NavigateOptions) {
  window.___navigate?.(rewriteLinkPath(to, window.location.pathname), options)
}
