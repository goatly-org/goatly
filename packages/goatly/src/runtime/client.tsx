import { createElement, type ReactElement } from "react"
import { mount } from "virtual:goatly/renderer-client"
import browserPlugins from "virtual:goatly/browser-plugins"
import redirects from "virtual:goatly/redirects"
import runtimeConfig from "virtual:goatly/runtime-config"
import { createApiRunner } from "./api-runner"
import { pagePath as pagePathProp, Root, type RootState } from "./app"
import {
  findPath,
  hasNotFoundSections,
  isNotFoundPageForUrl,
  isNotFoundPageOwnUrl,
  isNotFoundPagePath,
  loader,
  normalizePagePath,
  onNotFoundPagesChange,
  resolvePath,
  setKnownPath,
  type PageData,
  type PageResources,
} from "./loader"
import { notFoundLookupPath } from "./not-found"
import {
  globalHistory,
  setNavigateImplementation,
  type HistoryLocation,
  type NavigateOptions,
} from "./router"
import { parsePath } from "./link"
import { sessionStorageScroll } from "./scroll"
import { installHydrationReporter } from "./hydration-report"
import { onDataUpdate } from "./data-update"
import { rootErrorHandlers } from "./root-error-handlers"
import { installDevErrorReporter } from "./dev-errors"
import {
  createDirectionTracker,
  startViewTransition,
  transitionTypes,
  type ViewTransitionDirection,
  type ViewTransitionOption,
} from "./view-transitions"

declare global {
  interface Window {
    pagePath?: string
    ___renderedPath?: string
    ___pageData?: PageData
    /** develop: the version of the site's data that the document has (see onDataUpdate) */
    ___dataVersion?: number
    ___buildHash?: string
    ___emitter?: {
      on: (e: string, cb: (d: any) => void) => void
      off: (e: string, cb: (d: any) => void) => void
      emit: (e: string, d?: any) => void
    }
    ___push?: (to: string) => void
    ___replace?: (to: string) => void
    ___swUpdated?: boolean
    /** develop's own 404 page: the URL has no page, and the site no 404 page */
    ___devNotFound?: boolean
  }
}

const runner = createApiRunner(browserPlugins, () => ({
  getResourceURLsForPathname: (p: string) => loader.getResourceURLsForPathname(p),
  loadPage: (p: string) => loader.loadPage(p),
  loadPageSync: (p: string) => loader.loadPageSync(p),
}))

function createEmitter() {
  const listeners = new Map<string, Set<(d: any) => void>>()
  return {
    on(e: string, cb: (d: any) => void) {
      if (!listeners.has(e)) listeners.set(e, new Set())
      listeners.get(e)!.add(cb)
    },
    off(e: string, cb: (d: any) => void) {
      listeners.get(e)?.delete(cb)
    },
    emit(e: string, d?: any) {
      listeners.get(e)?.forEach((cb) => cb(d))
    },
  }
}

const redirectMap = new Map<string, (typeof redirects)[number]>()
const redirectIgnoreCaseMap = new Map<string, (typeof redirects)[number]>()
for (const r of redirects) {
  if (!r.redirectInBrowser) continue
  if (r.ignoreCase) redirectIgnoreCaseMap.set(r.fromPath.toLowerCase(), r)
  else redirectMap.set(r.fromPath, r)
}

function findRedirect(pathname: string) {
  const alt = pathname.endsWith("/") ? pathname.slice(0, -1) : `${pathname}/`
  return (
    redirectMap.get(pathname) ??
    redirectMap.get(alt) ??
    redirectIgnoreCaseMap.get(pathname.toLowerCase()) ??
    redirectIgnoreCaseMap.get(alt.toLowerCase())
  )
}

let currentState: RootState | undefined
let setRootState: ((s: RootState) => void) | undefined
/**
 * A state change (a navigation, a data refresh) happened before `Root` subscribed: `Root`
 * subscribes in an effect, after hydration has committed, and plugins can navigate earlier
 * (gatsby-plugin-catch-links' click handler from onClientEntry, `navigate` in an effect). The
 * subscription then renders `currentState`, otherwise the URL changes and the page doesn't.
 */
let missedRootState = false

function renderRootState(state: RootState) {
  if (setRootState) setRootState(state)
  else missedRootState = true
}
let prevLocation: HistoryLocation | null = null
let pendingAction = "PUSH"
let initialRenderDone = false
let lastRenderedLocation = ""
let lastCommittedLocation = ""
let lastScrolledLocation = ""
/** the first commit had no page yet: its first render scrolls (see `onRouteRendered`) */
let initialScrollPending = false

/**
 * The key a location's scroll position is saved under. An entry the browser created for a link to
 * a fragment of the page has no state, so its key is "initial" like the first entry's: the hash
 * tells them apart, and each keeps its own position for back and forward.
 */
function scrollKey(location: { key?: string; hash?: string }) {
  return !location.key || location.key === "initial"
    ? `initial${location.hash ?? ""}`
    : location.key
}

function saveScroll(location: HistoryLocation | undefined) {
  if (location)
    sessionStorageScroll.save(location.pathname, scrollKey(location), [
      window.scrollX,
      window.scrollY,
    ])
}

function findHashTarget(hash: string): HTMLElement | undefined {
  if (!hash) return undefined
  let id = hash.slice(1)
  try {
    id = decodeURIComponent(id)
  } catch {}
  return document.getElementById(id) ?? document.getElementsByName(id)[0]
}

/**
 * In a view transition, the scroll must be done before the browser captures the new page: with
 * `scroll-behavior: smooth` (CSS) it would still be under way then, so it is "instant" there.
 * Otherwise the page's `scroll-behavior` applies, as in Gatsby.
 */
type ScrollMode = "instant" | undefined

function scrollWindow(x: number, y: number, mode: ScrollMode) {
  if (mode) window.scrollTo({ left: x, top: y, behavior: mode })
  else window.scrollTo(x, y)
}

function scrollToElement(el: HTMLElement, mode: ScrollMode) {
  if (mode) el.scrollIntoView({ behavior: mode })
  else el.scrollIntoView()
}

function scrollToHash(hash: string, mode: ScrollMode): boolean {
  const el = findHashTarget(hash)
  if (el) scrollToElement(el, mode)
  return !!el
}

/**
 * Runs `shouldUpdateScroll` and applies a position or element id it returned. Returns whether the
 * caller should go on with the default scroll behaviour (no plugin answered, or one returned `true`).
 */
function askShouldUpdateScroll(
  location: HistoryLocation,
  prev: HistoryLocation | null,
  mode: ScrollMode = undefined,
): boolean {
  const results = runner.apiRunner("shouldUpdateScroll", {
    prevRouterProps: prev ? { location: prev } : undefined,
    routerProps: { location },
    pathname: location.pathname,
    getSavedScrollPosition: (loc: HistoryLocation, key?: string) =>
      sessionStorageScroll.read(loc.pathname, key ?? scrollKey(loc)),
  })
  const decision = results.length ? results[results.length - 1] : true
  if (decision === false) return false
  if (Array.isArray(decision)) {
    scrollWindow(decision[0], decision[1], mode)
    return false
  }
  if (typeof decision === "string") {
    const el = document.getElementById(decision)
    if (el) scrollToElement(el, mode)
    return false
  }
  return true
}

/**
 * The first render (e.g. after a reload): scrolls to the hash target or restores the saved position,
 * if `shouldUpdateScroll` agrees. Like Gatsby's ScrollHandler on mount, plugins are only asked when
 * there is something to scroll to, without `prevRouterProps`.
 *
 * When the browser restored the position of this load itself (see `setUpScrollRestoration`) and
 * the page is no longer at the top, it is left where it is: scrolling to the saved position again
 * would undo any scrolling during the load.
 */
function initialScroll(location: HistoryLocation, restoredByBrowser: boolean) {
  if (restoredByBrowser && (window.scrollX !== 0 || window.scrollY !== 0)) return
  const target = findHashTarget(location.hash)
  const saved = location.hash
    ? undefined
    : sessionStorageScroll.read(location.pathname, scrollKey(location))
  if (!target && !Array.isArray(saved)) return
  if (!askShouldUpdateScroll(location, null)) return
  if (target) target.scrollIntoView()
  else if (Array.isArray(saved)) window.scrollTo(saved[0], saved[1])
}

function updateScroll(location: HistoryLocation, mode: ScrollMode) {
  if (!initialRenderDone) return
  const id = `${location.key}|${location.pathname}|${location.hash}`
  if (id === lastScrolledLocation) return
  lastScrolledLocation = id
  if (!askShouldUpdateScroll(location, prevLocation, mode)) return
  if (pendingAction === "POP") {
    const saved = sessionStorageScroll.read(location.pathname, scrollKey(location))
    if (Array.isArray(saved)) {
      scrollWindow(saved[0], saved[1], mode)
      return
    }
  }
  if (!scrollToHash(location.hash, mode)) scrollWindow(0, 0, mode)
}

/**
 * Client-side navigation scrolls itself, so `history.scrollRestoration` is "manual" while the page is
 * open (like Gatsby). The browser keeps that setting with the history entry, though: after a reload
 * or a back/forward navigation to another document it would not restore the position, the page
 * would be painted at the top and only jump to the saved position after hydration. So when the page
 * is left, the setting goes back to "auto" and the browser restores the position natively while the
 * document loads, before the first paint.
 *
 * Not with a `shouldUpdateScroll` plugin: it decides about the initial scroll position after
 * hydration (and may keep the page at the top), so the runtime restores it as before.
 *
 * Returns whether the browser restored the position of this load (the setting was still "auto").
 */
function setUpScrollRestoration(): boolean {
  if (!("scrollRestoration" in window.history)) return false
  const native = !runner.hasApi("shouldUpdateScroll")
  // ("auto" is also the default of a new history entry: with a shouldUpdateScroll plugin, the
  // browser may have scrolled to a hash target, but the plugin is asked all the same)
  const restoredByBrowser = native && window.history.scrollRestoration === "auto"
  window.history.scrollRestoration = "manual"
  if (native) {
    window.addEventListener("pagehide", () => {
      window.history.scrollRestoration = "auto"
    })
    // back from the back/forward cache: the page runs on, its navigation scrolls itself again
    window.addEventListener("pageshow", (event) => {
      if (event.persisted) window.history.scrollRestoration = "manual"
    })
  }
  return restoredByBrowser
}

async function resolveResources(location: HistoryLocation): Promise<PageResources | null> {
  const path = location.pathname + location.search
  return loader.loadPageSync(path) ?? (await loader.loadPage(path))
}

/** counts location changes: only the latest one renders (see `onLocationChange`) */
let locationChanges = 0

/** How a location change is animated (see `onLocationChange`). */
interface TransitionRequest {
  /** the navigation's own `viewTransition` option (for back/forward: that of `navigate(-1)`) */
  option: ViewTransitionOption | undefined
  direction: ViewTransitionDirection
  /** back/forward that the browser animated itself (e.g. a swipe): no view transition on top */
  animatedByBrowser: boolean
}

/** the `viewTransition` option of the navigation that `navigateImpl` is starting */
let navigationViewTransition: ViewTransitionOption | undefined
/**
 * the `viewTransition` option of `navigate(-1)` and other numbers: `history.go()` is asynchronous,
 * so it is kept for the back/forward navigation that follows (the next popstate event)
 */
let traversalViewTransition: ViewTransitionOption | undefined
/** the browser animated the last back/forward navigation itself (`hasUAVisualTransition`) */
let lastPopAnimatedByBrowser = false
/** resolved once the page of `currentState` is in the document (see `pageRendered`) */
const renderWaiters: Array<() => void> = []

/**
 * A commit with `location`: a view transition's update is done once the latest location is in the
 * document. (Waiters for earlier locations are done too: a later navigation replaced them.)
 */
function pageRendered(location: HistoryLocation): boolean {
  if (location !== currentState?.location || !renderWaiters.length) return false
  for (const resolve of renderWaiters.splice(0)) resolve()
  return true
}

/**
 * Whether a navigation runs in a view transition. A navigation to another page – a URL that would
 * load another document without client-side navigation – follows its own option, otherwise
 * gatsby-config's `viewTransitions`. Another fragment of the same page runs in one only with
 * `viewTransition: true`: not with `{ types }`, which a `LinkProvider` may set for all its links.
 */
function wantsViewTransition(
  location: HistoryLocation,
  request: TransitionRequest,
): ViewTransitionOption {
  if (request.animatedByBrowser) return false
  const prev = currentState?.location
  if (!prev) return false
  if (prev.pathname === location.pathname && prev.search === location.search)
    return request.option === true
  return request.option ?? __VIEW_TRANSITIONS__
}

async function onLocationChange(
  location: HistoryLocation,
  action: string,
  request: TransitionRequest,
) {
  const change = ++locationChanges
  const resources = await resolveResources(location)
  // the location changed again while this one's page loaded (e.g. back, then forward to a page
  // already loaded): the later change renders, not this one
  if (change !== locationChanges) return
  if (!resources) {
    window.location.reload()
    return
  }
  const render = () => {
    // (in a view transition: a later location change may have started while it waited)
    if (change !== locationChanges) return false
    pendingAction = action
    prevLocation = currentState?.location ?? null
    currentState = { location, pageResources: resources }
    renderRootState(currentState)
    return true
  }
  const option = wantsViewTransition(location, request)
  if (!option) {
    render()
    return
  }
  // the old page stays on screen until the new one has rendered, scrolled and run onRouteUpdate
  // (`onRouteRendered`): the browser animates to what the document shows then
  startViewTransition(
    () => {
      const rendered = new Promise<void>((resolve) => renderWaiters.push(resolve))
      if (render()) return rendered
    },
    transitionTypes(option, request.direction),
  )
}

async function navigateImpl(to: string | number, options: NavigateOptions = {}) {
  if (typeof to === "number") {
    traversalViewTransition = options.viewTransition
    globalHistory.navigate(to)
    return
  }
  let { pathname, search, hash } = parsePath(to)
  const redirect = findRedirect(pathname)
  if (redirect) {
    to = redirect.toPath
    ;({ pathname, search, hash } = parsePath(to))
    if (/^[a-z]+:/i.test(to)) {
      window.location.assign(to)
      return
    }
  }
  if (process.env.NODE_ENV !== "production" && window.___devNotFound) {
    // develop's own 404 page renders no router (see startClient): navigation loads the document
    window.location[options.replace ? "replace" : "assign"](to)
    return
  }
  if (window.___swUpdated) {
    window.location.href = pathname + search + hash
    return
  }
  const current = currentState?.location
  saveScroll(current)
  // hash change on the same page
  if (
    current &&
    current.pathname === pathname &&
    current.search === search &&
    hash &&
    !options.replace
  ) {
    await historyNavigate(to, options)
    return
  }
  const target = { ...(current ?? globalHistory.location), pathname, search, hash }
  runner.apiRunner("onPreRouteUpdate", { location: target, prevLocation: current ?? null })
  const delayTimer = setTimeout(() => {
    window.___emitter?.emit("onDelayedLoadPageResources", { pathname })
    runner.apiRunner("onRouteUpdateDelayed", { location: target })
  }, 1000)
  let resources: PageResources | null = null
  try {
    resources = await loader.loadPage(pathname + search)
  } catch {
    resources = null
  }
  clearTimeout(delayTimer)
  if (!resources) {
    // fall back to a full page load (e.g. after a deploy removed old chunks)
    window.location.href = to
    return
  }
  await historyNavigate(to, options)
}

/** `globalHistory.navigate`, with the navigation's `viewTransition` option for its listener */
function historyNavigate(to: string, options: NavigateOptions) {
  // (the history calls its listeners synchronously, see the listener in startClient)
  navigationViewTransition = options.viewTransition
  try {
    return globalHistory.navigate(to, options)
  } finally {
    navigationViewTransition = undefined
  }
}

async function registerServiceWorker() {
  if (process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator)) return
  if (!runner.apiRunner("registerServiceWorker", {}).some(Boolean)) return
  if (window.location.protocol !== "https:" && window.location.hostname !== "localhost") return
  // (once chunk-map.json is loaded: getResourceURLsForPathname lists the pages' files from it, for
  // the service worker to cache, e.g. in gatsby-plugin-offline's onServiceWorkerActive)
  await loader.loadChunkMap()
  navigator.serviceWorker.register(`${__BASE_PATH__}/sw.js`).then((reg) => {
    reg.addEventListener("updatefound", () => {
      runner.apiRunner("onServiceWorkerUpdateFound", { serviceWorker: reg })
      const installing = reg.installing
      installing?.addEventListener("statechange", () => {
        switch (installing.state) {
          case "installed":
            if (navigator.serviceWorker.controller) {
              window.___swUpdated = true
              runner.apiRunner("onServiceWorkerUpdateReady", { serviceWorker: reg })
            } else runner.apiRunner("onServiceWorkerInstalled", { serviceWorker: reg })
            break
          case "redundant":
            runner.apiRunner("onServiceWorkerRedundant", { serviceWorker: reg })
            break
          case "activated":
            runner.apiRunner("onServiceWorkerActive", { serviceWorker: reg })
            break
        }
      })
    })
  })
}

/** develop: forwards hydration mismatches to the dev server's terminal (set before rendering) */
let reportRecoverableError: ((error: unknown, info?: any) => void) | undefined
/** develop: shows errors in Vite's overlay (set before rendering, see dev-errors.ts) */
let devErrors: ReturnType<typeof installDevErrorReporter> | undefined

function defaultRenderer(element: ReactElement, container: Element) {
  mount(element, container, {
    onRecoverableError(error: any, info?: any) {
      if (process.env.NODE_ENV !== "production") {
        console.error("[goatly] hydration error", error)
        reportRecoverableError?.(error, info)
      }
    },
    ...rootErrorHandlers(runner, (error) => devErrors?.reportError(error)),
  })
}

/** Starts the Gatsby compatible client runtime. */
export async function startClient() {
  ;(globalThis as any).___goatlyBrowserApiRunner = runner
  window.___emitter = createEmitter()
  window.___loader = loader
  window.___navigate = (to, options) => void navigateImpl(to, options)
  window.___push = (to) => void navigateImpl(to, { replace: false })
  window.___replace = (to) => void navigateImpl(to, { replace: true })
  setNavigateImplementation((to, options) => navigateImpl(to, options))
  loader.setBuildHash(window.___buildHash ?? runtimeConfig.buildHash)
  const restoredByBrowser = setUpScrollRestoration()

  runner.apiRunner("onClientEntry")

  const redirect = findRedirect(window.location.pathname)
  if (redirect) {
    window.location.replace(redirect.toPath)
    return
  }
  if (process.env.NODE_ENV !== "production" && window.___devNotFound) {
    // develop's own 404 page: the site's onClientEntry has run, and the URL has no redirect.
    // There is no page to render, and no router: navigate() loads the document (navigateImpl).
    // Data may create a page for the URL (createPages): the dev server is asked after every
    // update, also one that ended while this page was loading (onDataUpdate), and the URL is
    // loaded again when it has a document. (Not by a request for the page's data: "/index" would
    // get the home page's, and a missing one is an error in the console.)
    const hot = (import.meta as any).hot
    if (hot) {
      hot.on("goatly:dev-found", () => window.location.reload())
      onDataUpdate(hot, window.___dataVersion ?? 0, () =>
        hot.send("goatly:dev-not-found", { pathname: window.location.pathname }),
      )
    }
    return
  }

  const browserLoc = globalHistory.location
  const here = browserLoc.pathname + browserLoc.search
  // gatsby-plugin-offline's service worker answers navigations with the HTML of its app shell page
  // offline: like Gatsby, the page is the URL's, and the URL stays
  const pagePath = /^\/offline-plugin-app-shell-fallback\/?$/.test(window.pagePath ?? "")
    ? undefined
    : window.pagePath
  // (only for a 404 page, the page of the URL can take a request: see below. The server has no page
  // for the URL then, so if the request fails, it is the client-only route's)
  if (isNotFoundPagePath(pagePath)) await resolvePath(browserLoc.pathname, true)
  // the page of the URL: a client-only route's (production), else the URL's path
  const urlPage = normalizePagePath(findPath(browserLoc.pathname))
  const urlPath = normalizePagePath(notFoundLookupPath(browserLoc.pathname, __BASE_PATH__))
  // the server answered the URL with a 404 page (not a visit of one of the 404 page's own URLs)
  const servedNotFound = isNotFoundPagePath(pagePath) && !isNotFoundPageOwnUrl(pagePath!, urlPage)
  // what the URL shows instead: a client-only route the server didn't know (a 404.html served for
  // a matchPath), or its section's 404 page (a host that serves another one, e.g. only /404.html)
  const toRoute = servedNotFound && urlPage !== urlPath
  const toSection = servedNotFound && !toRoute && !isNotFoundPageForUrl(pagePath!, here)
  if (pagePath) setKnownPath(pagePath)
  const loadServed = async () => {
    const served = window.___pageData
      ? await loader.resourcesFromPageData(window.___pageData, servedNotFound)
      : pagePath
        ? await loader.loadPage(pagePath)
        : null
    // (a copy: the loader keeps the page's own resources under its path)
    return served && servedNotFound && !served.notFound ? { ...served, notFound: true } : served
  }
  // with notFoundPages, the server's markup is hydrated with the page it shows, then replaced
  let served: PageResources | null = null
  let resources: PageResources | null
  if (toRoute || toSection) {
    const [shown, resolved] = await Promise.all([
      hasNotFoundSections() ? loadServed().catch(() => null) : null,
      toRoute ? loader.loadPage(here) : loader.loadNotFoundPage(here),
    ])
    served = shown
    resources = resolved ?? shown
  } else resources = await loadServed()
  if (!resources) resources = await loader.loadPage(here)
  // (offline, the list of pages that tells a client-only route's URLs from pages may be missing)
  if (!resources && (await resolvePath(here, true))) resources = await loader.loadPage(here)
  if (!resources) {
    console.error(`[goatly] page resources for ${browserLoc.pathname} not found`)
    return
  }
  // normalize trailing slashes in the URL (e.g. /about -> /about/) like Gatsby does
  const isSpecial =
    !!resources.page.matchPath ||
    !!resources.notFound ||
    isNotFoundPagePath(resources.page.path) ||
    /^\/(404|500)(\/?|\.html)$/.test(resources.page.path)
  if (pagePath && !isSpecial && __BASE_PATH__ + pagePath !== browserLoc.pathname) {
    window.history.replaceState(
      window.history.state,
      "",
      __BASE_PATH__ + pagePath + browserLoc.search + browserLoc.hash,
    )
  }
  const location = globalHistory.location
  loader.setPageResources(location.pathname + location.search, resources)
  currentState = { location, pageResources: resources }
  // The HTML of e.g. 404.html was rendered for another location (or page): hydrate with that
  // location (and page) first – matching markup, no hydration errors –, then switch to the real ones.
  const renderedPath = window.___renderedPath
  const renderedElsewhere = !!renderedPath && renderedPath !== location.pathname
  const hydrateState =
    (renderedElsewhere || served) && document.getElementById("___gatsby")?.hasChildNodes()
      ? {
          location: renderedElsewhere
            ? { ...location, pathname: renderedPath!, search: "", hash: "" }
            : location,
          pageResources: served ?? resources,
          // the key the page gets with the real location: the same page stays mounted when the
          // render switches to it (the key is not part of the markup)
          pageKey: pagePathProp(currentState.location, currentState.pageResources),
        }
      : currentState
  let hydratingWithRenderedPath = hydrateState !== currentState
  let pendingSwitch = false
  const trySwitch = () => {
    if (pendingSwitch && setRootState) {
      pendingSwitch = false
      setRootState(currentState!)
    }
  }

  // (before the history's own popstate listener, which globalHistory.listen adds)
  window.addEventListener("popstate", (event) => {
    lastPopAnimatedByBrowser = event.hasUAVisualTransition === true
  })
  const directionOf = createDirectionTracker(location)
  globalHistory.listen(({ location: loc, action }) => {
    const pop = action === "POP"
    const option = pop ? traversalViewTransition : navigationViewTransition
    traversalViewTransition = undefined
    void onLocationChange(loc, action, {
      option,
      direction: directionOf(loc, action),
      animatedByBrowser: pop && lastPopAnimatedByBrowser,
    })
  })
  let scrollTicking = false
  window.addEventListener(
    "scroll",
    () => {
      if (scrollTicking) return
      scrollTicking = true
      requestAnimationFrame(() => {
        scrollTicking = false
        saveScroll(currentState?.location)
      })
    },
    { passive: true },
  )

  const element = createElement(Root, {
    initial: hydrateState,
    runner,
    subscribe(set) {
      setRootState = set
      // (while the switch from the hydration with the rendered path is due, it renders currentState)
      if (missedRootState && !hydratingWithRenderedPath && !pendingSwitch) set(currentState!)
      missedRootState = false
      trySwitch()
      return () => {
        setRootState = undefined
      }
    },
    // in the commit of the new page, before its effects: like Gatsby, which scrolls (ScrollHandler)
    // and then calls onRouteUpdate (RouteUpdates) in componentDidUpdate, inside wrapRootElement
    onRouteRendered(loc) {
      // (a view transition's update ends with this commit: the scroll and onRouteUpdate below run
      // first, synchronously, before the browser captures the new page)
      const inViewTransition = pageRendered(loc)
      if (hydratingWithRenderedPath) return // (the real location follows)
      const id = `${loc.key}|${loc.pathname}|${loc.search}|${loc.hash}`
      if (id === lastRenderedLocation) return // data refresh, not a navigation
      // like Gatsby (RouteUpdates on mount): the first page counts as a route update too, without
      // a previous location, before its effects and onInitialClientRender
      const first = !lastRenderedLocation
      lastRenderedLocation = id
      if (initialScrollPending) {
        // the first page, rendered after the first commit by a wrapRootElement that renders its
        // children later (like Gatsby's ScrollHandler, which scrolls when it mounts)
        initialScrollPending = false
        lastScrolledLocation = `${loc.key}|${loc.pathname}|${loc.hash}`
        initialScroll(loc, restoredByBrowser)
      } else updateScroll(loc, inViewTransition ? "instant" : undefined)
      runner.apiRunner("onRouteUpdate", {
        location: loc,
        prevLocation: first ? null : prevLocation,
      })
    },
    // after the effects of the new page, like Gatsby's onInitialClientRender (in an effect of its
    // root) and the focus and the end of the transition (effects of @gatsbyjs/reach-router)
    onCommit(loc) {
      // (also here: a wrapRootElement that renders the page later reports no rendered route)
      pageRendered(loc)
      globalHistory._onTransitionComplete()
      if (hydratingWithRenderedPath) {
        // hydrated with the server-rendered location – now render the real location
        hydratingWithRenderedPath = false
        pendingSwitch = true
        trySwitch()
        return
      }
      const id = `${loc.key}|${loc.pathname}|${loc.search}|${loc.hash}`
      if (id === lastCommittedLocation) return // data refresh, not a navigation
      lastCommittedLocation = id
      if (!initialRenderDone) {
        initialRenderDone = true
        runner.apiRunner("onInitialClientRender")
        // a wrapRootElement that renders its children later (such as a PersistGate) has not
        // rendered the page yet: nothing to scroll to, the page's first render scrolls
        if (!lastRenderedLocation) {
          initialScrollPending = true
          return
        }
        lastScrolledLocation = `${loc.key}|${loc.pathname}|${loc.hash}`
        initialScroll(loc, restoredByBrowser)
        return
      }
      devErrors?.pageChanged()
      // like Gatsby's router: the focus moves to a new page, not on the same page (a link to a
      // fragment of it, such as a skip link, leaves it to the browser)
      if (prevLocation?.pathname === loc.pathname) return
      const wrapper = document.getElementById("gatsby-focus-wrapper")
      wrapper?.focus({ preventScroll: true })
    },
  })

  const container = document.getElementById("___gatsby")!
  const hot = (import.meta as any).hot
  if (hot && process.env.NODE_ENV !== "production" && container.hasChildNodes())
    reportRecoverableError = installHydrationReporter(hot)
  if (hot && process.env.NODE_ENV !== "production")
    devErrors = installDevErrorReporter(hot, container)
  // like Gatsby (RouteUpdates, on its first render): the first page's onPreRouteUpdate, with the
  // real location and without a previous one (its onRouteUpdate follows on the first commit)
  runner.apiRunner("onPreRouteUpdate", { location: currentState.location, prevLocation: null })
  const replaced = runner.apiRunner("replaceHydrateFunction", {}, undefined)
  const renderer =
    (replaced.find((r) => typeof r === "function") as typeof defaultRenderer | undefined) ??
    defaultRenderer
  renderer(element, container)
  void registerServiceWorker()

  if (hot) {
    const refresh = async () => {
      loader.invalidate()
      const loc = currentState!.location
      const fresh = await loader.loadPage(loc.pathname + loc.search)
      // (not after a navigation meanwhile: it loaded the new data of its own page)
      if (fresh && currentState?.location === loc) {
        currentState = { location: loc, pageResources: fresh }
        renderRootState(currentState)
        devErrors?.pageChanged()
      }
    }
    // (the page started from the data inlined in its document: also an update announced while it
    // was loading)
    onDataUpdate(hot, window.___dataVersion ?? 0, () => void refresh())
    // a 404 page on screen: unknown URLs may get another one now
    onNotFoundPagesChange(() => {
      const shown = currentState?.pageResources
      if (shown && (shown.notFound || isNotFoundPagePath(shown.page.path))) void refresh()
    })
  }
}
