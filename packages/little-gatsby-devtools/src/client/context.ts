import { createContext, useContext } from "react"
import type { Call } from "./rpc"

export interface Panel {
  call: Call
  /** bumped to refetch the visible view (a live change or Refresh) */
  tick: number
}

export const PanelContext = createContext<Panel | null>(null)

export function usePanel(): Panel {
  const panel = useContext(PanelContext)
  if (!panel) throw new Error("usePanel outside PanelContext")
  return panel
}
