/**
 * Switches for optional parts of the runtime, which the production browser bundle leaves out when
 * the site does not use them: the call sites of gatsby-browser APIs no plugin implements,
 * client-only routes (`matchPath`), browser redirects and the 404 pages of site sections. Builds
 * define them (Vite `define`, see node/vite/build-flags.ts; the SSR bundle keeps every part). In
 * develop, where plugins and pages change while it runs, and outside Vite they are undefined, and
 * every part is on.
 *
 * Every constant is computed from its define alone: Rolldown then inlines it into the modules that
 * import it and drops the code behind a `false`. (The renderer's head mode, which both bundles of a
 * build get as a constant, is in renderer-shared.ts.)
 */

declare const __LG_ANY_BROWSER_API__: boolean
declare const __LG_API_onClientEntry__: boolean
declare const __LG_API_onInitialClientRender__: boolean
declare const __LG_API_onPreRouteUpdate__: boolean
declare const __LG_API_onRouteUpdate__: boolean
declare const __LG_API_onRouteUpdateDelayed__: boolean
declare const __LG_API_shouldUpdateScroll__: boolean
declare const __LG_API_wrapRootElement__: boolean
declare const __LG_API_wrapPageElement__: boolean
declare const __LG_API_replaceHydrateFunction__: boolean
declare const __LG_API_onPrefetchPathname__: boolean
declare const __LG_API_onPostPrefetchPathname__: boolean
declare const __LG_API_disableCorePrefetching__: boolean
declare const __LG_API_registerServiceWorker__: boolean
declare const __LG_API_onCaughtError__: boolean
declare const __LG_API_onUncaughtError__: boolean
declare const __LG_MATCH_PATHS__: boolean
declare const __LG_BROWSER_REDIRECTS__: boolean
declare const __LG_NOT_FOUND_SECTIONS__: boolean
declare const __LG_BROWSER__: boolean

/** a plugin or the site may implement a gatsby-browser API (any of the `API_<name>` below) */
export const ANY_BROWSER_API: boolean =
  typeof __LG_ANY_BROWSER_API__ === "undefined" || __LG_ANY_BROWSER_API__

// `API_<name>`: a plugin or the site may implement the gatsby-browser API <name>
export const API_onClientEntry: boolean =
  typeof __LG_API_onClientEntry__ === "undefined" || __LG_API_onClientEntry__
export const API_onInitialClientRender: boolean =
  typeof __LG_API_onInitialClientRender__ === "undefined" || __LG_API_onInitialClientRender__
export const API_onPreRouteUpdate: boolean =
  typeof __LG_API_onPreRouteUpdate__ === "undefined" || __LG_API_onPreRouteUpdate__
export const API_onRouteUpdate: boolean =
  typeof __LG_API_onRouteUpdate__ === "undefined" || __LG_API_onRouteUpdate__
export const API_onRouteUpdateDelayed: boolean =
  typeof __LG_API_onRouteUpdateDelayed__ === "undefined" || __LG_API_onRouteUpdateDelayed__
export const API_shouldUpdateScroll: boolean =
  typeof __LG_API_shouldUpdateScroll__ === "undefined" || __LG_API_shouldUpdateScroll__
export const API_wrapRootElement: boolean =
  typeof __LG_API_wrapRootElement__ === "undefined" || __LG_API_wrapRootElement__
export const API_wrapPageElement: boolean =
  typeof __LG_API_wrapPageElement__ === "undefined" || __LG_API_wrapPageElement__
export const API_replaceHydrateFunction: boolean =
  typeof __LG_API_replaceHydrateFunction__ === "undefined" || __LG_API_replaceHydrateFunction__
export const API_onPrefetchPathname: boolean =
  typeof __LG_API_onPrefetchPathname__ === "undefined" || __LG_API_onPrefetchPathname__
export const API_onPostPrefetchPathname: boolean =
  typeof __LG_API_onPostPrefetchPathname__ === "undefined" || __LG_API_onPostPrefetchPathname__
export const API_disableCorePrefetching: boolean =
  typeof __LG_API_disableCorePrefetching__ === "undefined" || __LG_API_disableCorePrefetching__
/** (the `onServiceWorker*` APIs only run for a service worker that `registerServiceWorker` registered) */
export const API_registerServiceWorker: boolean =
  typeof __LG_API_registerServiceWorker__ === "undefined" || __LG_API_registerServiceWorker__
export const API_onCaughtError: boolean =
  typeof __LG_API_onCaughtError__ === "undefined" || __LG_API_onCaughtError__
export const API_onUncaughtError: boolean =
  typeof __LG_API_onUncaughtError__ === "undefined" || __LG_API_onUncaughtError__

/** some page has a `matchPath` (client-only routes, also those of 404 pages) */
export const MATCH_PATHS: boolean = typeof __LG_MATCH_PATHS__ === "undefined" || __LG_MATCH_PATHS__

/** some redirect has `redirectInBrowser` */
export const BROWSER_REDIRECTS: boolean =
  typeof __LG_BROWSER_REDIRECTS__ === "undefined" || __LG_BROWSER_REDIRECTS__

/** site sections have 404 pages of their own (gatsby-config `notFoundPages`) */
export const NOT_FOUND_SECTIONS: boolean =
  typeof __LG_NOT_FOUND_SECTIONS__ === "undefined" || __LG_NOT_FOUND_SECTIONS__

/** this is the browser bundle of a build (otherwise: maybe, check at runtime) */
export const BROWSER_BUNDLE: boolean = typeof __LG_BROWSER__ !== "undefined" && __LG_BROWSER__
