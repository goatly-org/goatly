import { useEffect, useLayoutEffect, useRef } from "react"
import { useLocation } from "./router"

const STATE_KEY_PREFIX = "@@scroll|"
const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect

function storageKey(pathname: string, key: string | null | undefined, identifier?: string) {
  return `${STATE_KEY_PREFIX}${pathname}|${key || "initial"}${identifier ? `|${identifier}` : ""}`
}

export const sessionStorageScroll = {
  read(
    pathname: string,
    key?: string | null,
    identifier?: string,
  ): number | [number, number] | undefined {
    try {
      const value = window.sessionStorage.getItem(storageKey(pathname, key, identifier))
      return value ? JSON.parse(value) : undefined
    } catch {
      return undefined
    }
  },
  save(
    pathname: string,
    key: string | null | undefined,
    value: number | [number, number],
    identifier?: string,
  ) {
    try {
      window.sessionStorage.setItem(storageKey(pathname, key, identifier), JSON.stringify(value))
    } catch {}
  },
}

/** Gatsby's `useScrollRestoration(identifier)` for scroll containers. */
export function useScrollRestoration(identifier: string) {
  const location = useLocation()
  const ref = useRef<HTMLElement | undefined>(undefined)
  useIsoLayoutEffect(() => {
    if (!ref.current) return
    const position = sessionStorageScroll.read(location.pathname, location.key, identifier)
    ref.current.scrollTo(0, typeof position === "number" ? position : 0)
  }, [location.key])
  return {
    ref,
    onScroll() {
      if (ref.current)
        sessionStorageScroll.save(
          location.pathname,
          location.key,
          ref.current.scrollTop,
          identifier,
        )
    },
  }
}
