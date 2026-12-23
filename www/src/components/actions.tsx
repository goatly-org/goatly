import type { CSSProperties } from "react"
import { Link } from "goatly"
import { link } from "./layout"

/** the two links of the page: get started, and the docs */
export function Actions({ className = "", style }: { className?: string; style?: CSSProperties }) {
  return (
    <p className={`flex flex-wrap items-center gap-6 ${className}`} style={style}>
      <Link to="/docs/installation/" className="button">
        Get started
      </Link>
      <Link to="/docs/" className={link}>
        Read the docs
      </Link>
    </p>
  )
}
