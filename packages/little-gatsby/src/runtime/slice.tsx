import type { ReactNode } from "react"

export interface SlicePlaceholderProps {
  alias: string
  allowEmpty?: boolean
  children?: ReactNode
  [key: string]: unknown
}

/**
 * Gatsby's `<Slice>` – Slices are not supported by little-gatsby: rendering one fails (the build
 * reports the page), so a missing part of a page never goes unnoticed.
 */
export function Slice({ alias }: SlicePlaceholderProps): never {
  throw new Error(
    `<Slice alias="${alias}"> – Gatsby Slices are not supported by little-gatsby. Render the slice component directly instead.`,
  )
}
