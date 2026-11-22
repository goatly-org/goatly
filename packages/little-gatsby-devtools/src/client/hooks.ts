import { useCallback, useEffect, useRef, useState } from "react"

export interface Query<T> {
  data: T | undefined
  error: unknown
  loading: boolean
  /** data is of an earlier key (kept while the new one loads) */
  stale: boolean
}

interface QueryState<T> {
  /** the key and tick of the last answer */
  key: string
  tick: number
  data?: T
  error?: unknown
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
  const [state, setState] = useState<QueryState<T>>({ key, tick: -1 })
  const seq = useRef(0)
  useEffect(() => {
    const id = ++seq.current
    fetch().then(
      (data) => {
        if (id === seq.current) setState({ key, tick, data })
      },
      (error: unknown) => {
        if (id !== seq.current) return
        setState((prev) => ({ key, tick, data: prev.key === key ? prev.data : undefined, error }))
      },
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

/** a per-viewer setting (storage can be unavailable: then it lasts for the page) */
export function useStoredBoolean(
  key: string,
  initial: boolean,
): [boolean, (value: boolean) => void] {
  const [value, setValue] = useState(() => {
    try {
      const stored = localStorage.getItem(key)
      return stored === null ? initial : stored === "1"
    } catch {
      return initial
    }
  })
  const set = useCallback(
    (next: boolean) => {
      setValue(next)
      try {
        localStorage.setItem(key, next ? "1" : "0")
      } catch {}
    },
    [key],
  )
  return [value, set]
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
