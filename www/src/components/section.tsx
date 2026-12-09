import type { CSSProperties, ReactNode } from "react"

export const container = "mx-auto max-w-5xl px-6"

/** the place of an element in a staggered entrance (`.rise`, global.css) */
export const nth = (i: number) => ({ "--i": i }) as CSSProperties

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
    <header data-reveal="" className="section-head mx-auto mb-14 max-w-3xl text-center md:mb-20">
      <p className="eyebrow rise">
        <span className="eyebrow-index">{String(index).padStart(2, "0")}</span>
        {eyebrow}
      </p>
      <h2
        className="section-title rise font-display text-[clamp(2.25rem,7vw,4.5rem)] leading-none font-extrabold tracking-tight text-balance"
        style={nth(1)}
      >
        {title}
      </h2>
      {children && (
        <p className="section-lede rise mx-auto mt-6 max-w-xl text-lg text-pretty" style={nth(2)}>
          {children}
        </p>
      )}
    </header>
  )
}

/** the yellow highlight of the hero headline */
export function Mark({ children }: { children: ReactNode }) {
  return <span className="mark">{children}</span>
}
