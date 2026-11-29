import {
  forwardRef,
  useContext,
  useEffect,
  useRef,
  type AnchorHTMLAttributes,
  type CSSProperties,
  type ReactNode,
  type Ref,
} from "react"
import { Link as ReachLink, LocationContext, resolve } from "./router"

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

function applyTrailingSlashOption(input: string, option: string = "always"): string {
  if (input === "/") return input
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
    ___navigate?: (to: string | number, options?: { state?: unknown; replace?: boolean }) => void
    ___loader?: any
  }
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
  getProps?: (props: {
    isCurrent: boolean
    isPartiallyCurrent: boolean
    href: string
    location: any
  }) => Record<string, unknown> | undefined | null
  innerRef?: Ref<HTMLAnchorElement>
  /**
   * little-gatsby: when the linked page is prefetched (default: gatsby-config `prefetch`)
   * - `"viewport"` / `true`: once the link is visible, and on intent (hover, focus, touch)
   * - `"intent"`: only on intent
   * - `false`: never
   */
  prefetch?: boolean | "viewport" | "intent"
  children?: ReactNode
}

function GatsbyLinkImpl(props: GatsbyLinkProps & { forwardedRef?: Ref<HTMLAnchorElement> }) {
  const { location } = useContext(LocationContext)
  const {
    to,
    getProps,
    onClick,
    onMouseEnter,
    onMouseLeave,
    onFocus,
    onPointerDown,
    prefetch,
    activeClassName,
    activeStyle,
    innerRef,
    forwardedRef,
    partiallyActive,
    state,
    replace,
    ...rest
  } = props
  const elRef = useRef<HTMLAnchorElement | null>(null)
  const prefixedTo = rewriteLinkPath(to, location.pathname) as string

  const prefetchMode = prefetch === true ? "viewport" : (prefetch ?? getGlobalPrefetch())
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  // prefetch when the link becomes visible
  useEffect(() => {
    const el = elRef.current
    if (
      prefetchMode !== "viewport" ||
      !el ||
      typeof window === "undefined" ||
      !("IntersectionObserver" in window) ||
      !isLocalLink(prefixedTo)
    )
      return
    let queued: { abort(): void } | undefined
    const unobserve = observeVisibility(el, (visible) => {
      if (visible) {
        if (queued) return
        const current = window.location.pathname + window.location.search
        const { pathname, search } = parsePath(prefixedTo)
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
  }, [prefixedTo, prefetchMode])

  useEffect(() => () => clearTimeout(hoverTimer.current), [])

  if (process.env.NODE_ENV !== "production" && !isLocalLink(to)) {
    console.warn(
      `External link ${to} was detected in a Link component. Use the Link component only for internal links. See: https://gatsby.dev/internal-links`,
    )
  }
  if (!isLocalLink(prefixedTo))
    return (
      <a
        href={prefixedTo}
        onMouseLeave={onMouseLeave}
        onFocus={onFocus}
        onPointerDown={onPointerDown}
        {...(rest as any)}
      />
    )

  const defaultGetProps = ({
    isPartiallyCurrent,
    isCurrent,
  }: {
    isPartiallyCurrent: boolean
    isCurrent: boolean
  }) =>
    (partiallyActive ? isPartiallyCurrent : isCurrent)
      ? {
          className: [rest.className, activeClassName].filter(Boolean).join(" ") || undefined,
          // (no empty style object: Redact writes it as style="")
          style: rest.style || activeStyle ? { ...rest.style, ...activeStyle } : undefined,
        }
      : null

  /** hover, focus or touch: the user is likely to follow the link, so the page is loaded */
  const loadOnIntent = () => {
    clearTimeout(hoverTimer.current)
    if (prefetchMode === false) return
    const { pathname, search } = parsePath(prefixedTo)
    window.___loader?.hovering(pathname + search)
  }

  const setRef = (el: HTMLAnchorElement | null) => {
    elRef.current = el
    for (const r of [innerRef, forwardedRef]) {
      if (!r) continue
      if (typeof r === "function") r(el)
      else (r as any).current = el
    }
  }

  return (
    <ReachLink
      to={prefixedTo}
      state={state}
      getProps={(getProps ?? defaultGetProps) as any}
      innerRef={setRef}
      onMouseEnter={(e: any) => {
        onMouseEnter?.(e)
        if (prefetchMode === false) return
        clearTimeout(hoverTimer.current)
        hoverTimer.current = setTimeout(loadOnIntent, HOVER_DELAY_MS)
      }}
      onMouseLeave={(e: any) => {
        onMouseLeave?.(e)
        clearTimeout(hoverTimer.current)
      }}
      onFocus={(e: any) => {
        onFocus?.(e)
        loadOnIntent()
      }}
      onPointerDown={(e: any) => {
        onPointerDown?.(e)
        // (touch screens have no hover: the page loads while the finger is down)
        loadOnIntent()
      }}
      onClick={(e: any) => {
        onClick?.(e)
        if (
          e.button === 0 &&
          !rest.target &&
          !e.defaultPrevented &&
          !e.metaKey &&
          !e.altKey &&
          !e.ctrlKey &&
          !e.shiftKey
        ) {
          e.preventDefault()
          let shouldReplace = replace
          const isCurrent = encodeURI(prefixedTo) === location.pathname
          if (typeof replace !== "boolean" && isCurrent) shouldReplace = true
          window.___navigate?.(prefixedTo, { state, replace: shouldReplace })
        }
        return true
      }}
      {...rest}
    />
  )
}

export const Link = forwardRef<HTMLAnchorElement, GatsbyLinkProps>(function Link(props, ref) {
  return <GatsbyLinkImpl {...props} forwardedRef={ref} />
})

export function navigate(to: string | number, options?: { state?: unknown; replace?: boolean }) {
  window.___navigate?.(rewriteLinkPath(to, window.location.pathname), options)
}
