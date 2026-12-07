import type { CSSProperties, ReactNode } from "react"

export const container = "mx-auto max-w-5xl px-6"

/** the place of an element in a staggered entrance (`.rise`, global.css) */
export const nth = (i: number) => ({ "--i": i }) as CSSProperties

export function SectionHead({
  eyebrow,
  title,
  children,
}: {
  eyebrow?: string
  title: ReactNode
  children?: ReactNode
}) {
  return (
    <header data-reveal="" className="mx-auto mb-14 max-w-3xl text-center md:mb-20">
      {eyebrow && <p className="eyebrow rise">{eyebrow}</p>}
      <h2
        className="rise font-display text-[clamp(2.25rem,7vw,4.5rem)] leading-none font-extrabold tracking-tight text-balance"
        style={nth(1)}
      >
        {title}
      </h2>
      {children && (
        <p className="rise mx-auto mt-6 max-w-xl text-lg text-pretty opacity-70" style={nth(2)}>
          {children}
        </p>
      )}
    </header>
  )
}

/** the yellow marker stroke of the hero headline */
export function Mark({ children }: { children: ReactNode }) {
  return <span className="mark">{children}</span>
}
