import { createElement, type ReactElement } from "react"
import { mount } from "virtual:little-gatsby/renderer-client"
import browserPlugins from "virtual:little-gatsby/browser-plugins"
import redirects from "virtual:little-gatsby/redirects"
import runtimeConfig from "virtual:little-gatsby/runtime-config"
import { createApiRunner } from "./api-runner"
import { Root, type RootState } from "./app"
import {
  findPath,
  hasNotFoundSections,
  isNotFoundPageForUrl,
  isNotFoundPageOwnUrl,
  isNotFoundPagePath,
  loader,
  normalizePagePath,
  onNotFoundPagesChange,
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
import { rootErrorHandlers } from "./root-error-handlers"
import {
  ANY_BROWSER_API,
  API_disableCorePrefetching,
  API_onCaughtError,
  API_onClientEntry,
  API_onInitialClientRender,
  API_onPostPrefetchPathname,
  API_onPrefetchPathname,
  API_onPreRouteUpdate,
  API_onRouteUpdate,
  API_onRouteUpdateDelayed,
  API_onUncaughtError,
  API_registerServiceWorker,
  API_replaceHydrateFunction,
  API_shouldUpdateScroll,
  BROWSER_REDIRECTS,
  MATCH_PATHS,
  NOT_FOUND_SECTIONS,
} from "./build-flags"

declare global {
  interface Window {
    pagePath?: string
    ___renderedPath?: string
    ___pageData?: PageData
    ___buildHash?: string
    ___emitter?: {
      on: (e: string, cb: (d: any) => void) => void
      off: (e: string, cb: (d: any) => void) => void
      emit: (e: string, d?: any) => void
    }
    ___push?: (to: string) => void
    ___replace?: (to: string) => void
    ___swUpdated?: boolean
  }
}

/**
 * The runner of the gatsby-browser APIs. Each call is behind its API's flag (build-flags.ts), so
 * without any API in use the browser bundle leaves the runner out (and `PageRenderer` gets none).
 */
const runner = (
  ANY_BROWSER_API
    ? createApiRunner(browserPlugins, () => ({
        getResourceURLsForPathname: (p: string) => loader.getResourceURLsForPathname(p),
        loadPage: (p: string) => loader.loadPage(p),
        loadPageSync: (p: string) => loader.loadPageSync(p),
      }))
    : null
) as ReturnType<typeof createApiRunner>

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
if (BROWSER_REDIRECTS) {
  for (const r of redirects) {
    if (!r.redirectInBrowser) continue
    if (r.ignoreCase) redirectIgnoreCaseMap.set(r.fromPath.toLowerCase(), r)
    else redirectMap.set(r.fromPath, r)
  }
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
let prevLocation: HistoryLocation | null = null
let pendingAction = "PUSH"
let initialRenderDone = false
let lastCommittedLocation = ""
let lastScrolledLocation = ""

function saveScroll(location: HistoryLocation | undefined) {
  if (location)
    sessionStorageScroll.save(location.pathname, location.key, [window.scrollX, window.scrollY])
}

function findHashTarget(hash: string): HTMLElement | undefined {
  if (!hash) return undefined
  let id = hash.slice(1)
  try {
    id = decodeURIComponent(id)
  } catch {}
  return document.getElementById(id) ?? document.getElementsByName(id)[0]
}

function scrollToHash(hash: string): boolean {
  const el = findHashTarget(hash)
  el?.scrollIntoView()
  return !!el
}

/**
 * Runs `shouldUpdateScroll` and applies a position or element id it returned. Returns whether the
 * caller should go on with the default scroll behaviour (no plugin answered, or one returned `true`).
 */
function askShouldUpdateScroll(location: HistoryLocation, prev: HistoryLocation | null): boolean {
  if (!API_shouldUpdateScroll) return true
  const results = runner.apiRunner("shouldUpdateScroll", {
    prevRouterProps: prev ? { location: prev } : undefined,
    routerProps: { location },
    pathname: location.pathname,
    getSavedScrollPosition: (loc: HistoryLocation, key?: string) =>
      sessionStorageScroll.read(loc.pathname, key ?? loc.key),
  })
  const decision = results.length ? results[results.length - 1] : true
  if (decision === false) return false
  if (Array.isArray(decision)) {
    window.scrollTo(decision[0], decision[1])
    return false
  }
  if (typeof decision === "string") {
    document.getElementById(decision)?.scrollIntoView()
    return false
  }
  return true
}

/**
 * The first render (e.g. after a reload): scrolls to the hash target or restores the saved position,
 * if `shouldUpdateScroll` agrees. Like Gatsby's ScrollHandler on mount, plugins are only asked when
 * there is something to scroll to, without `prevRouterProps`.
 */
function initialScroll(location: HistoryLocation) {
  const target = findHashTarget(location.hash)
  const saved = location.hash
    ? undefined
    : sessionStorageScroll.read(location.pathname, location.key)
  if (!target && !Array.isArray(saved)) return
  if (!askShouldUpdateScroll(location, null)) return
  if (target) target.scrollIntoView()
  else if (Array.isArray(saved)) window.scrollTo(saved[0], saved[1])
}

function updateScroll(location: HistoryLocation) {
  if (!initialRenderDone) return
  const id = `${location.key}|${location.pathname}|${location.hash}`
  if (id === lastScrolledLocation) return
  lastScrolledLocation = id
  if (!askShouldUpdateScroll(location, prevLocation)) return
  if (pendingAction === "POP") {
    const saved = sessionStorageScroll.read(location.pathname, location.key)
    if (Array.isArray(saved)) {
      window.scrollTo(saved[0], saved[1])
      return
    }
  }
  if (!scrollToHash(location.hash)) window.scrollTo(0, 0)
}

async function resolveResources(location: HistoryLocation): Promise<PageResources | null> {
  const path = location.pathname + location.search
  return loader.loadPageSync(path) ?? (await loader.loadPage(path))
}

async function onLocationChange(location: HistoryLocation, action: string) {
  pendingAction = action
  const resources = await resolveResources(location)
  if (!resources) {
    window.location.reload()
    return
  }
  prevLocation = currentState?.location ?? null
  currentState = { location, pageResources: resources }
  setRootState?.(currentState)
}

async function navigateImpl(to: string | number, options: NavigateOptions = {}) {
  if (typeof to === "number") {
    globalHistory.navigate(to)
    return
  }
  let { pathname, search, hash } = parsePath(to)
  if (BROWSER_REDIRECTS) {
    const redirect = findRedirect(pathname)
    if (redirect) {
      to = redirect.toPath
      ;({ pathname, search, hash } = parsePath(to))
      if (/^[a-z]+:/i.test(to)) {
        window.location.assign(to)
        return
      }
    }
  }
  // (not behind API_registerServiceWorker: sites also set it to make navigation a full page load)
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
    await globalHistory.navigate(to, options)
    return
  }
  // the location for the route update APIs
  const target =
    API_onPreRouteUpdate || API_onRouteUpdateDelayed
      ? { ...(current ?? globalHistory.location), pathname, search, hash }
      : undefined
  if (API_onPreRouteUpdate)
    runner.apiRunner("onPreRouteUpdate", { location: target, prevLocation: current ?? null })
  const delayTimer = setTimeout(() => {
    window.___emitter?.emit("onDelayedLoadPageResources", { pathname })
    if (API_onRouteUpdateDelayed) runner.apiRunner("onRouteUpdateDelayed", { location: target })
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
  await globalHistory.navigate(to, options)
}

function registerServiceWorker() {
  if (
    !API_registerServiceWorker ||
    process.env.NODE_ENV !== "production" ||
    !("serviceWorker" in navigator)
  )
    return
  if (!runner.apiRunner("registerServiceWorker", {}).some(Boolean)) return
  if (window.location.protocol !== "https:" && window.location.hostname !== "localhost") return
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

function defaultRenderer(element: ReactElement, container: Element) {
  mount(element, container, {
    onRecoverableError(error: any, info?: any) {
      if (process.env.NODE_ENV !== "production") {
        console.error("[little-gatsby] hydration error", error)
        reportRecoverableError?.(error, info)
      }
    },
    ...(API_onCaughtError || API_onUncaughtError ? rootErrorHandlers(runner) : undefined),
  })
}

/** Starts the Gatsby compatible client runtime. */
export async function startClient() {
  // (for the prefetch APIs, see loader.enqueue)
  if (API_onPrefetchPathname || API_onPostPrefetchPathname || API_disableCorePrefetching)
    (globalThis as any).___lgBrowserApiRunner = runner
  window.___emitter = createEmitter()
  window.___loader = loader
  window.___navigate = (to, options) => void navigateImpl(to, options)
  window.___push = (to) => void navigateImpl(to, { replace: false })
  window.___replace = (to) => void navigateImpl(to, { replace: true })
  setNavigateImplementation((to, options) => navigateImpl(to, options))
  loader.setBuildHash(window.___buildHash ?? runtimeConfig.buildHash)
  if ("scrollRestoration" in window.history) window.history.scrollRestoration = "manual"

  if (API_onClientEntry) runner.apiRunner("onClientEntry")

  if (BROWSER_REDIRECTS) {
    const redirect = findRedirect(window.location.pathname)
    if (redirect) {
      window.location.replace(redirect.toPath)
      return
    }
  }

  const browserLoc = globalHistory.location
  const here = browserLoc.pathname + browserLoc.search
  const pagePath = window.pagePath
  // the page of the URL: a client-only route's (production), else the URL's path
  const urlPage = normalizePagePath(findPath(browserLoc.pathname))
  // the server answered the URL with a 404 page (not a visit of one of the 404 page's own URLs)
  const servedNotFound = isNotFoundPagePath(pagePath) && !isNotFoundPageOwnUrl(pagePath!, urlPage)
  // what the URL shows instead: a client-only route the server didn't know (a 404.html served for
  // a matchPath), or its section's 404 page (a host that serves another one, e.g. only /404.html)
  const toRoute =
    MATCH_PATHS &&
    servedNotFound &&
    urlPage !== normalizePagePath(notFoundLookupPath(browserLoc.pathname, __BASE_PATH__))
  const toSection =
    NOT_FOUND_SECTIONS && servedNotFound && !toRoute && !isNotFoundPageForUrl(pagePath!, here)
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
  if (!resources) {
    console.error(`[little-gatsby] page resources for ${browserLoc.pathname} not found`)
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

  globalHistory.listen(({ location: loc, action }) => {
    void onLocationChange(loc, action)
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
      trySwitch()
      return () => {
        setRootState = undefined
      }
    },
    onBeforePaint: (loc) => updateScroll(loc),
    onCommit(loc) {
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
        lastScrolledLocation = `${loc.key}|${loc.pathname}|${loc.hash}`
        if (API_onInitialClientRender) runner.apiRunner("onInitialClientRender")
        initialScroll(loc)
        return
      }
      if (API_onRouteUpdate) runner.apiRunner("onRouteUpdate", { location: loc, prevLocation })
      const wrapper = document.getElementById("gatsby-focus-wrapper")
      wrapper?.focus({ preventScroll: true })
    },
  })

  const container = document.getElementById("___gatsby")!
  const hot = (import.meta as any).hot
  if (hot && process.env.NODE_ENV !== "production" && container.hasChildNodes())
    reportRecoverableError = installHydrationReporter(hot)
  const replaced = API_replaceHydrateFunction
    ? (runner
        .apiRunner("replaceHydrateFunction", {}, undefined)
        .find((r) => typeof r === "function") as typeof defaultRenderer | undefined)
    : undefined
  const renderer = replaced ?? defaultRenderer
  renderer(element, container)
  registerServiceWorker()

  if (hot) {
    const refresh = async () => {
      loader.invalidate()
      const loc = currentState!.location
      const fresh = await loader.loadPage(loc.pathname + loc.search)
      if (fresh) {
        currentState = { location: loc, pageResources: fresh }
        setRootState?.(currentState)
      }
    }
    hot.on("little-gatsby:data-update", refresh)
    // a 404 page on screen: unknown URLs may get another one now
    onNotFoundPagesChange(() => {
      const shown = currentState?.pageResources
      if (shown && (shown.notFound || isNotFoundPagePath(shown.page.path))) void refresh()
    })
  }
}
