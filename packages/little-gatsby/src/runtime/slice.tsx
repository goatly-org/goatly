import { createContext, createElement, useContext, type ReactNode } from "react"
import type { LoadedSlice } from "./loader"

export const SlicesMapContext = createContext<Record<string, string>>({})
SlicesMapContext.displayName = "SlicesMapContext"
export const SlicesResultsContext = createContext<Map<string, LoadedSlice>>(new Map())
SlicesResultsContext.displayName = "SlicesResultsContext"

export interface SlicePlaceholderProps {
  alias: string
  allowEmpty?: boolean
  children?: ReactNode
  [key: string]: unknown
}

/** `<Slice alias="header" />` – renders the slice component mapped to the alias for the current page. */
export function Slice({ alias, allowEmpty, children, ...props }: SlicePlaceholderProps) {
  const slicesMap = useContext(SlicesMapContext)
  const results = useContext(SlicesResultsContext)
  const sliceName = slicesMap[alias] ?? alias
  const slice = results.get(sliceName)
  if (!slice) {
    if (allowEmpty) return null
    throw new Error(`Slice "${sliceName}" for "${alias}" slot not found`)
  }
  return createElement(
    slice.component,
    { ...props, sliceContext: slice.sliceContext, data: slice.data },
    children,
  )
}
