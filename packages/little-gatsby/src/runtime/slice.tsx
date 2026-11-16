import type { ReactNode } from "react"

export interface SlicePlaceholderProps {
  alias: string
  allowEmpty?: boolean
  children?: ReactNode
  [key: string]: unknown
}

/**
 * Gatsby's `<Slice>` – Slices are not supported by little-gatsby. With `allowEmpty` it renders
 * nothing (as Gatsby does when no slice exists for the alias); otherwise rendering it fails (the
 * build reports the page), so a missing part of a page never goes unnoticed.
 */
export function Slice({ alias, allowEmpty }: SlicePlaceholderProps): null {
  if (allowEmpty) return null
  throw new Error(
    `<Slice alias="${alias}"> – Gatsby Slices are not supported by little-gatsby. Render the slice component directly instead: pass its sliceContext as props, and turn its \`export const query\` into useStaticQuery or part of the page query.`,
  )
}
