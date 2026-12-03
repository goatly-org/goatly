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
  getLocation,
  setAmbientLocation,
  setNavigateImplementation,
  type HistoryLocation,
} from "goatly/runtime/router/index"
import { SERVER_LOCATION } from "./server-location"

/** the browser's location, kept while the URL and the history state stay the same */
let browser: { href: string; state: unknown; location: HistoryLocation } | undefined
/** the location of each request Astro renders (the middleware stores one URL per request) */
const server = new WeakMap<URL, HistoryLocation>()

/** the location components render with (the same object while the URL stays the same) */
export function currentLocation(): HistoryLocation | undefined {
  if (typeof window !== "undefined") {
    const { href } = window.location
    const state = window.history.state
    if (browser?.href !== href || browser.state !== state)
      browser = { href, state, location: getLocation(window) }
    return browser.location
  }
  const url: URL | undefined = (globalThis as any)[SERVER_LOCATION]?.getStore?.()
  if (!url) return undefined
  let location = server.get(url)
  if (!location)
    server.set(url, (location = getLocation({ location: url, history: { state: null } })))
  return location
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
