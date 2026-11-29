/**
 * Astro middleware (added by the integration, before the site's own): the URL of the request being
 * rendered, for components that ask for the location while Astro renders them on the server –
 * `useLocation()`, the active state of `<Link>` (see `location.ts`).
 */
import { AsyncLocalStorage } from "node:async_hooks"

const SERVER_LOCATION = Symbol.for("@goatly/astro/location")

const storage: AsyncLocalStorage<URL> = ((globalThis as any)[SERVER_LOCATION] ??=
  new AsyncLocalStorage<URL>())

export function onRequest(context: { url: URL }, next: () => Promise<Response>): Promise<Response> {
  return storage.run(context.url, next)
}
