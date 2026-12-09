import type { CSSProperties } from "react"
import { GITHUB, link } from "./layout"

/** the two links of the page: get started, and the docs */
export function Actions({ className = "", style }: { className?: string; style?: CSSProperties }) {
  return (
    <p
      className={`actions flex flex-wrap items-center justify-center gap-6 ${className}`}
      style={style}
    >
      <a href={GITHUB} className="button">
        Get started on GitHub
      </a>
      <a href={`${GITHUB}#readme`} className={link}>
        Read the docs
      </a>
    </p>
  )
}
