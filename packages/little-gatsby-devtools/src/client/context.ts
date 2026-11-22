import { createContext, useContext } from "react"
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
