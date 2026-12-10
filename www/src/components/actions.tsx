import type { CSSProperties } from "react"
import { GITHUB, link } from "./layout"

/** the two links of the page: get started, and the docs */
export function Actions({ className = "", style }: { className?: string; style?: CSSProperties }) {
  return (
    <p className={`flex flex-wrap items-center gap-6 ${className}`} style={style}>
      <a href={GITHUB} className="button">
        Get started on GitHub
      </a>
      <a href={`${GITHUB}#readme`} className={link}>
        Read the docs
      </a>
    </p>
  )
}
