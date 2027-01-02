// A small history implementation compatible with @reach/router's `globalHistory`
import type { ViewTransitionOption } from "../view-transitions"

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
  state: any
  key: string
}

export interface NavigateOptions<TState = any> {
  state?: TState
  replace?: boolean
  /**
   * goatly: run the navigation in a view transition (the site's history only, see
   * view-transitions.ts); the history itself ignores it
   */
  viewTransition?: ViewTransitionOption
}

export interface HistorySource {
  location: {
    pathname: string
    search: string
    hash: string
    href?: string
    origin?: string
    protocol?: string
    host?: string
    hostname?: string
    port?: string
  }
  history: {
    state: any
    entries?: any[]
    index?: number
    pushState(state: any, title: string | null, uri: string): void
    replaceState(state: any, title: string | null, uri: string): void
    go(n: number): void
  }
  addEventListener(name: string, fn: () => void): void
  removeEventListener(name: string, fn: () => void): void
}

function getLocation(source: HistorySource): HistoryLocation {
  const {
    search,
    hash,
    href = "",
    origin = "",
    protocol = "",
    host = "",
    hostname = "",
    port = "",
  } = source.location
  let { pathname } = source.location
  if (!pathname && href && canUseDOM) pathname = new URL(href).pathname
  return {
    pathname: encodeURI(decodeURI(pathname)),
    search,
    hash,
    href,
    origin,
    protocol,
    host,
    hostname,
    port,
    state: source.history.state,
    key: (source.history.state && source.history.state.key) || "initial",
  }
}

const canUseDOM =
  typeof window !== "undefined" && !!window.document && !!window.document.createElement

export function createHistory(source: HistorySource, _options?: unknown) {
  let listeners: Array<(arg: { location: HistoryLocation; action: string }) => void> = []
  let location = getLocation(source)
  let transitioning = false
  let resolveTransition = () => {}
  return {
    get location() {
      return location
    },
    get transitioning() {
      return transitioning
    },
    _onTransitionComplete() {
      transitioning = false
      resolveTransition()
    },
    listen(listener: (arg: { location: HistoryLocation; action: string }) => void) {
      listeners.push(listener)
      const popstateListener = () => {
        location = getLocation(source)
        listener({ location, action: "POP" })
      }
      source.addEventListener("popstate", popstateListener)
      return () => {
        source.removeEventListener("popstate", popstateListener)
        listeners = listeners.filter((fn) => fn !== listener)
      }
    },
    navigate(to: string | number, { state, replace = false }: NavigateOptions = {}) {
      if (typeof to === "number") {
        source.history.go(to)
        return Promise.resolve()
      }
      const nextState = { ...state, key: `${Date.now()}` }
      try {
        if (transitioning || replace) source.history.replaceState(nextState, null, to)
        else source.history.pushState(nextState, null, to)
      } catch {
        ;(source.location as any)[replace ? "replace" : "assign"](to)
      }
      location = getLocation(source)
      transitioning = true
      const transition = new Promise<void>((res) => (resolveTransition = res))
      for (const listener of listeners) listener({ location, action: "PUSH" })
      return transition
    },
  }
}

export function createMemorySource(initialPath = "/"): HistorySource {
  const searchIndex = initialPath.indexOf("?")
  const initialLocation = {
    pathname: searchIndex > -1 ? initialPath.slice(0, searchIndex) : initialPath,
    search: searchIndex > -1 ? initialPath.slice(searchIndex) : "",
    hash: "",
  }
  let index = 0
  const stack = [initialLocation]
  const states: any[] = [null]
  return {
    get location() {
      return stack[index]!
    },
    addEventListener() {},
    removeEventListener() {},
    history: {
      get entries() {
        return stack
      },
      get index() {
        return index
      },
      get state() {
        return states[index]
      },
      pushState(state: any, _: string | null, uri: string) {
        const [pathname, search = ""] = uri.split("?")
        index++
        stack.push({ pathname: pathname!, search: search.length ? `?${search}` : search, hash: "" })
        states.push(state)
      },
      replaceState(state: any, _: string | null, uri: string) {
        const [pathname, search = ""] = uri.split("?")
        stack[index] = { pathname: pathname!, search, hash: "" }
        states[index] = state
      },
      go(to: number) {
        const newIndex = index + to
        if (newIndex < 0 || newIndex > states.length - 1) return
        index = newIndex
      },
    },
  }
}

const globalSource: HistorySource = canUseDOM
  ? (window as unknown as HistorySource)
  : createMemorySource()
export const globalHistory = createHistory(globalSource)
