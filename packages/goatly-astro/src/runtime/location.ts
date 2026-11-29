/**
 * The location and navigation of components that render outside of goatly's app: as islands of
 * Astro pages. Imported for its side effects by the modules that stand in for `gatsby` and
 * `@reach/router` there.
 *
 * - Location: on the server the URL of the request Astro renders (see `middleware.ts`), in the
 *   browser the document's. (An island is rendered on its own: there is no provider above it.)
 * - Navigation: Astro's pages are documents. `navigate()` and a click on a `<Link>` load the
 *   target, through Astro's client router where the page uses it (`<ClientRouter />`).
 */
import {
  setAmbientLocation,
  setNavigateImplementation,
  type HistoryLocation,
} from "goatly/runtime/router/index"

/** set by `middleware.ts` (an AsyncLocalStorage: not imported here, this module runs in browsers) */
const SERVER_LOCATION = Symbol.for("@goatly/astro/location")

function toLocation(url: URL, state: unknown = null): HistoryLocation {
  return {
    pathname: url.pathname,
    search: url.search,
    hash: url.hash,
    href: url.href,
    origin: url.origin,
    protocol: url.protocol,
    host: url.host,
    hostname: url.hostname,
    port: url.port,
    state,
    key: "initial",
  }
}

let cached: { href: string; state: unknown; location: HistoryLocation } | undefined

/** the location components render with (the same object while the URL stays the same) */
export function currentLocation(): HistoryLocation | undefined {
  if (typeof window !== "undefined") {
    const { href } = window.location
    const state = window.history.state
    if (cached?.href !== href || cached.state !== state)
      cached = { href, state, location: toLocation(new URL(href), state) }
    return cached.location
  }
  const url: URL | undefined = (globalThis as any)[SERVER_LOCATION]?.getStore?.()
  return url ? toLocation(url) : undefined
}

type NavigateOptions = { state?: unknown; replace?: boolean }

/** Loads the document of `to`: with Astro's client router on pages that use it. */
export async function navigateToDocument(to: string | number, options: NavigateOptions = {}) {
  if (typeof to === "number") {
    window.history.go(to)
    return
  }
  if (document.querySelector('meta[name="astro-view-transitions-enabled"]')) {
    try {
      const { navigate } = await import("astro:transitions/client")
      await navigate(to, { history: options.replace ? "replace" : "push", state: options.state })
      return
    } catch {
      // (no client router after all)
    }
  }
  if (options.replace) window.location.replace(to)
  else window.location.assign(to)
}

setAmbientLocation(currentLocation)
if (typeof window !== "undefined") {
  setNavigateImplementation(navigateToDocument)
  // what `<Link>` and `navigate()` of "gatsby" call (goatly's app sets it on its own pages)
  ;(window as any).___navigate ??= (to: string | number, options?: NavigateOptions) =>
    void navigateToDocument(to, options)
}
