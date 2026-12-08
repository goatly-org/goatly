import type { FunctionComponent } from "react"
import { Picture } from "./picture"
import type { PlaceholderProps } from "./types"

export const Placeholder: FunctionComponent<PlaceholderProps> = function Placeholder({
  fallback,
  ...props
}) {
  if (fallback) return <Picture {...props} fallback={{ src: fallback }} aria-hidden alt="" />
  return <div {...(props as object)}></div>
}

Placeholder.displayName = `Placeholder`
