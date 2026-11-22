import { createContext, useContext, useEffect, useRef, useState } from "react"
import type { Call } from "./rpc"

export interface Panel {
  call: Call
  /** bumped to refetch the visible view (a live change or Refresh) */
  tick: number
  /** refetch the visible view now (the Refresh button) */
  refresh: () => void
}

export const PanelContext = createContext<Panel | null>(null)

export function usePanel(): Panel {
  const panel = useContext(PanelContext)
  if (!panel) throw new Error("usePanel outside PanelContext")
  return panel
}

export interface Query<T> {
  data: T | undefined
  error: unknown
  loading: boolean
  /** data is of an earlier key (kept while the new one loads) */
  stale: boolean
}

/**
 * Runs `fetch` when `key` or `tick` changes; a refetch (tick) keeps the data on screen, and with
 * `keep` so does a new key. Late answers of superseded requests are dropped.
 */
export function useQuery<T>(
  key: string,
  fetch: () => Promise<T>,
  tick: number,
  keep = false,
): Query<T> {
  // the key and tick of the last answer
  const [state, setState] = useState<{ key: string; tick: number; data?: T; error?: unknown }>({
    key,
    tick: -1,
  })
  const seq = useRef(0)
  useEffect(() => {
    const id = ++seq.current
    fetch().then(
      (data) => id === seq.current && setState({ key, tick, data }),
      (error: unknown) =>
        id === seq.current &&
        setState((prev) => ({ key, tick, data: prev.key === key ? prev.data : undefined, error })),
    )
  }, [key, tick])
  const current = state.key === key
  return {
    data: current || keep ? state.data : undefined,
    error: current ? state.error : undefined,
    loading: !current || state.tick !== tick,
    stale: !current && state.data !== undefined,
  }
}

export function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => document.visibilityState !== "hidden")
  useEffect(() => {
    const onChange = () => setVisible(document.visibilityState !== "hidden")
    document.addEventListener("visibilitychange", onChange)
    return () => document.removeEventListener("visibilitychange", onChange)
  }, [])
  return visible
}
