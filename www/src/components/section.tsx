import type { CSSProperties, ReactNode } from "react"

export const container = "mx-auto max-w-5xl px-6"

/** the place of an element in a staggered entrance (`.rise`, global.css) */
export const nth = (i: number) => ({ "--i": i }) as CSSProperties

/** the head of a section: a ruled line, a numbered label and the title (styles/sections.css) */
export function SectionHead({
  index,
  eyebrow,
  title,
  children,
}: {
  /** the place of the section on the page: 1, 2 … */
  index: number
  /** what the section is about, in a word or two, above its title */
  eyebrow: string
  title: ReactNode
  children?: ReactNode
}) {
  return (
    <header data-reveal="" className="section-head mb-14 md:mb-20">
      <p className="eyebrow rise">
        <span className="eyebrow-index">{String(index).padStart(2, "0")}</span>
        {eyebrow}
      </p>
      <h2 className="signage section-title rise text-balance" style={nth(1)}>
        {title}
      </h2>
      {children && (
        <p className="section-lede rise mt-6 max-w-xl text-lg text-pretty" style={nth(2)}>
          {children}
        </p>
      )}
    </header>
  )
}

/** the highlighted words of the hero headline: a strip of barrier tape */
export function Mark({ children }: { children: ReactNode }) {
  return <span className="mark">{children}</span>
}
